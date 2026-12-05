export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

import { NextResponse } from "next/server";
import type { User } from "@supabase/supabase-js";
import { createAdminClient } from "@/lib/supabase/admin";
import { sendNotificationEmail } from "@/lib/email/sendEmail";
import { withCronLogging } from "@/lib/cron/record";
import { activeRows } from "@/lib/member-status";
import { isAdminEmail } from "@/lib/admin/auth";
import { purgeCompany } from "@/lib/account-purge";
import {
  ALERT_PREFIX,
  DAY_MS,
  INACTIVITY_DELETE_DAYS,
  decideInactivity,
  formatTrDate,
  parseStage,
  stageAlertId,
  type WarningLog,
  type WarningStage,
} from "@/lib/inactivity";

/**
 * İNAKTİF HESAP TEMİZLİĞİ
 * ============================================================================
 * 90 gün boyunca hiçbir üyesi uygulamayı kullanmamış şirketleri önce
 * e-postayla uyarır (30 / 15 / 7 / 1 gün kala), sonra şirketi ve tüm verisini
 * (Storage dosyaları dahil) kalıcı olarak siler. Kurallar: src/lib/inactivity.ts.
 *
 * Aktiflik = üyenin max(profiles.last_active_at, auth.last_sign_in_at,
 * profiles.created_at); şirketin aktifliği aktif üyelerinin en yenisidir.
 *
 * Emniyet kilitleri — herhangi biri tutmazsa hiçbir şey silinmez:
 *  - `last_active_at` sütunu yoksa (migration uygulanmamış) cron hiçbir şey yapmaz.
 *  - Auth kullanıcı listesi eksiksiz okunamazsa hiçbir şey yapmaz.
 *  - Süper admin hesabı içeren şirkete asla dokunulmaz.
 *  - Bir çalışmada en fazla MAX_DELETIONS_PER_RUN şirket silinir; silinecek
 *    şirket oranı anormal yüksekse silme adımı tamamen atlanır ve sahibe
 *    bildirilir (veri/hesaplama hatasına karşı).
 *
 * `?dry=1` yalnızca ne yapılacağını döndürür, e-posta göndermez, silmez.
 * Silinen şirketler admin_audit_log'a "system:inactive-accounts" aktörüyle
 * yazılır; son haftalık db-backup bu verinin tek kurtarma kaynağıdır.
 */

const MAX_DELETIONS_PER_RUN = 20;
/** Şirketlerin bu oranından fazlası aynı anda silinecek görünüyorsa dur. */
const MAX_DELETION_RATIO = 0.3;
/** Oran kilidi bu sayının altındaki silmelerde devreye girmez (küçük veritabanı). */
const RATIO_GUARD_MIN = 5;

const AUTH_PAGE_SIZE = 1000;
const AUTH_MAX_PAGES = 50;
const AUDIT_ACTOR = "system:inactive-accounts";

function getAppUrl(req: Request): string {
  if (process.env.NEXT_PUBLIC_APP_URL) return process.env.NEXT_PUBLIC_APP_URL;
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return new URL(req.url).origin;
}

/** Tüm auth kullanıcıları; liste eksik kalırsa null (silme kararı eksik veriyle verilmez). */
async function loadAllAuthUsers(admin: ReturnType<typeof createAdminClient>): Promise<User[] | null> {
  const all: User[] = [];
  for (let page = 1; page <= AUTH_MAX_PAGES; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: AUTH_PAGE_SIZE });
    if (error) {
      console.error("[cron/inactive-accounts] listUsers hatası:", error.message);
      return null;
    }
    const users = data?.users ?? [];
    all.push(...users);
    if (users.length < AUTH_PAGE_SIZE) return all;
  }
  return null;
}

function maxDate(...values: (string | null | undefined)[]): Date | null {
  let best: number | null = null;
  for (const v of values) {
    if (!v) continue;
    const t = new Date(v).getTime();
    if (Number.isFinite(t) && (best === null || t > best)) best = t;
  }
  return best === null ? null : new Date(best);
}

type ProfileRow = {
  id: string;
  company_id: string | null;
  role: string;
  full_name: string | null;
  created_at: string | null;
  last_active_at?: string | null;
  deactivated_at?: string | null;
};

const STAGE_COPY: Record<WarningStage, { subject: string; emoji: string; severity: "warning" | "critical" }> = {
  30: { subject: "CarsTrack hesabınız 30 gün içinde silinecek", emoji: "⏳", severity: "warning" },
  15: { subject: "CarsTrack hesabınızın silinmesine 15 gün kaldı", emoji: "⏳", severity: "warning" },
  7: { subject: "CarsTrack hesabınız 7 gün sonra silinecek", emoji: "⚠️", severity: "critical" },
  1: { subject: "Son uyarı: CarsTrack hesabınız yarın silinecek", emoji: "🚨", severity: "critical" },
};

async function handler(req: Request): Promise<Response> {
  const authHeader = req.headers.get("authorization");
  if (!process.env.CRON_SECRET || authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const admin = createAdminClient();
  const now = new Date();
  const appUrl = getAppUrl(req);
  const dryRun = new URL(req.url).searchParams.get("dry") === "1";

  // ── 1. Veri ──────────────────────────────────────────────────────
  const [{ data: companies, error: compErr }, { data: profileData, error: profErr }] = await Promise.all([
    admin.from("companies").select("id, name, created_at"),
    // select("*"): deactivated_at / last_active_at sütunları yoksa sorgu düşmesin.
    admin.from("profiles").select("*"),
  ]);
  if (compErr || profErr || !companies || !profileData) {
    console.error("[cron/inactive-accounts] temel veri yüklenemedi", compErr ?? profErr);
    return NextResponse.json({ error: "Failed to load data" }, { status: 500 });
  }
  const profiles = profileData as ProfileRow[];

  // Emniyet kilidi: aktiflik sütunu yoksa oturumu açık kullanıcılar inaktif görünür.
  if (profiles.length > 0 && !("last_active_at" in profiles[0])) {
    return NextResponse.json({
      ok: true,
      skipped: true,
      note: "profiles.last_active_at yok — 20261205_profile_last_active_at.sql uygulanmadan çalışmaz",
    });
  }

  const authUsers = await loadAllAuthUsers(admin);
  if (!authUsers) {
    return NextResponse.json({ error: "Auth kullanıcı listesi eksiksiz okunamadı" }, { status: 500 });
  }
  const authById = new Map(authUsers.map((u) => [u.id, u]));

  const membersByCompany = new Map<string, ProfileRow[]>();
  for (const p of profiles) {
    if (!p.company_id) continue;
    const list = membersByCompany.get(p.company_id) ?? [];
    list.push(p);
    membersByCompany.set(p.company_id, list);
  }

  // Bu döngünün uyarı kayıtları (tüm şirketler için tek sorgu).
  const { data: logRows, error: logErr } = await admin
    .from("email_notification_log")
    .select("user_id, alert_id, sent_at")
    .like("alert_id", `${ALERT_PREFIX}%`);
  if (logErr) {
    console.error("[cron/inactive-accounts] uyarı kayıtları okunamadı:", logErr);
    return NextResponse.json({ error: "Failed to load warning log" }, { status: 500 });
  }
  const logsByUser = new Map<string, WarningLog[]>();
  for (const row of logRows ?? []) {
    const stage = parseStage(row.alert_id as string);
    if (!stage) continue;
    const list = logsByUser.get(row.user_id as string) ?? [];
    list.push({ stage, sentAt: new Date(row.sent_at as string) });
    logsByUser.set(row.user_id as string, list);
  }

  // ── 2. Karar ─────────────────────────────────────────────────────
  type Recipient = { userId: string; email: string; name: string };
  type Plan = {
    companyId: string;
    companyName: string;
    memberIds: string[];
    recipients: Recipient[];
    lastActive: Date;
    inactiveDays: number;
    deletionDate: Date;
    stage?: WarningStage;
  };

  const warnings: Plan[] = [];
  const deletions: Plan[] = [];
  let protectedCount = 0;

  for (const company of companies) {
    const companyId = company.id as string;
    const members = membersByCompany.get(companyId) ?? [];

    // Süper admin'in şirketine asla dokunma.
    if (members.some((m) => isAdminEmail(authById.get(m.id)?.email))) {
      protectedCount += 1;
      continue;
    }

    const active = activeRows(members);
    const lastActive =
      maxDate(
        company.created_at as string,
        ...active.flatMap((m) => [m.last_active_at, m.created_at, authById.get(m.id)?.last_sign_in_at]),
      ) ?? now;

    const recipients: Recipient[] = [];
    for (const m of active) {
      const email = authById.get(m.id)?.email;
      if (email) recipients.push({ userId: m.id, email, name: m.full_name || email });
    }

    const base = {
      companyId,
      companyName: (company.name as string) || "Şirketiniz",
      memberIds: members.map((m) => m.id),
      recipients,
      lastActive,
    };

    // Uyarılacak kimse yok (üyesiz ya da tüm üyeleri pasif) → kimse giremez;
    // 90 gün dolunca uyarısız silinir.
    if (recipients.length === 0) {
      const inactiveDays = Math.floor((now.getTime() - lastActive.getTime()) / DAY_MS);
      if (inactiveDays >= INACTIVITY_DELETE_DAYS) {
        deletions.push({ ...base, inactiveDays, deletionDate: now });
      }
      continue;
    }

    const logs = recipients.flatMap((r) => logsByUser.get(r.userId) ?? []);
    const decision = decideInactivity(lastActive, logs, now);
    if (decision.action === "warn") {
      warnings.push({ ...base, inactiveDays: decision.inactiveDays, deletionDate: decision.deletionDate, stage: decision.stage });
    } else if (decision.action === "delete") {
      deletions.push({ ...base, inactiveDays: decision.inactiveDays, deletionDate: decision.deletionDate });
    }
  }

  // En uzun süredir inaktif olanlar önce.
  deletions.sort((a, b) => a.lastActive.getTime() - b.lastActive.getTime());

  const ratioTripped =
    deletions.length >= RATIO_GUARD_MIN && deletions.length / Math.max(companies.length, 1) > MAX_DELETION_RATIO;
  const toDelete = ratioTripped ? [] : deletions.slice(0, MAX_DELETIONS_PER_RUN);

  if (dryRun) {
    return NextResponse.json({
      ok: true,
      dryRun: true,
      checked: companies.length,
      protected: protectedCount,
      ratioGuardTripped: ratioTripped,
      wouldWarn: warnings.map((w) => ({
        company: w.companyName,
        stage: w.stage,
        inactiveDays: w.inactiveDays,
        deletionDate: w.deletionDate.toISOString(),
        recipients: w.recipients.map((r) => r.email),
      })),
      wouldDelete: toDelete.map((d) => ({
        company: d.companyName,
        companyId: d.companyId,
        inactiveDays: d.inactiveDays,
        members: d.memberIds.length,
      })),
    });
  }

  // ── 3. Uyarılar ──────────────────────────────────────────────────
  let warned = 0;
  let failed = 0;
  const newLogs: { user_id: string; alert_id: string; severity: string }[] = [];

  for (const w of warnings) {
    const stage = w.stage!;
    const copy = STAGE_COPY[stage];
    const dateText = formatTrDate(w.deletionDate);
    for (const r of w.recipients) {
      const result = await sendNotificationEmail(r.email, copy.subject, {
        recipientName: r.name,
        title: stage === 1 ? "Hesabınız yarın silinecek" : "Hesabınızı bir süredir kullanmıyorsunuz",
        emoji: copy.emoji,
        intro:
          `${w.companyName} şirketine ait CarsTrack hesabı ${w.inactiveDays} gündür kullanılmıyor. ` +
          `Sistemi gereksiz verilerden arındırmak için ${INACTIVITY_DELETE_DAYS} gün boyunca kullanılmayan hesapları ` +
          `ve tüm verilerini kalıcı olarak siliyoruz.`,
        rows: [
          { label: "Şirket", value: w.companyName },
          { label: "Son kullanım", value: formatTrDate(w.lastActive) },
          { label: "Silinme tarihi", value: dateText },
          { label: "Silinecekler", value: "Araçlar, belgeler, servis geçmişi, görevler ve ekip hesapları" },
        ],
        note:
          "Hesabınızı korumak için tek yapmanız gereken giriş yapmak — ekibinizden herhangi birinin giriş yapması " +
          "silme işlemini otomatik olarak iptal eder. Silinen veriler geri getirilemez.",
        severity: copy.severity,
        ctaUrl: `${appUrl}/login`,
        ctaLabel: "Giriş yap ve hesabımı koru",
        appUrl,
      });
      if (result.success) {
        warned += 1;
        newLogs.push({ user_id: r.userId, alert_id: stageAlertId(stage), severity: copy.severity });
      } else if (!result.skipped) {
        failed += 1;
      }
    }
  }

  if (newLogs.length > 0) {
    const { error } = await admin.from("email_notification_log").insert(newLogs);
    if (error) console.error("[cron/inactive-accounts] uyarı kaydı yazılamadı:", error);
  }

  // ── 4. Silme ─────────────────────────────────────────────────────
  const deleted: { company: string; members: number; files: number }[] = [];
  const deleteErrors: string[] = [];

  for (const d of toDelete) {
    const result = await purgeCompany(admin, d.companyId, d.memberIds);

    await admin
      .from("admin_audit_log")
      .insert({
        actor_email: AUDIT_ACTOR,
        action: "company_deleted",
        target_type: "company",
        target_id: d.companyId,
        target_label: d.companyName,
        meta: {
          reason: "inactive",
          inactiveDays: d.inactiveDays,
          lastActive: d.lastActive.toISOString(),
          memberCount: d.memberIds.length,
          recipients: d.recipients.map((r) => r.email),
          ...(result.ok
            ? { outcome: "deleted", removedFiles: result.removedFiles, storageErrors: result.storageErrors }
            : { outcome: "aborted", error: result.error }),
        },
      })
      .then(({ error }) => {
        if (error) console.warn("[cron/inactive-accounts] denetim kaydı yazılamadı:", error.message);
      });

    if (!result.ok) {
      deleteErrors.push(`${d.companyName}: ${result.error}`);
      continue;
    }
    deleted.push({ company: d.companyName, members: result.deletedUsers, files: result.removedFiles });

    // Kullanıcılar silindi; e-postaları önceden alındığı için son bilgilendirme gönderilebilir.
    for (const r of d.recipients) {
      await sendNotificationEmail(r.email, "CarsTrack hesabınız silindi", {
        recipientName: r.name,
        title: "Hesabınız silindi",
        emoji: "🗑️",
        intro:
          `${d.companyName} şirketine ait CarsTrack hesabı ${d.inactiveDays} gün boyunca kullanılmadığı için, ` +
          "daha önce gönderdiğimiz uyarılarda belirtildiği gibi tüm verileriyle birlikte silindi.",
        note: "CarsTrack'i yeniden kullanmak isterseniz istediğiniz zaman ücretsiz olarak yeni bir hesap açabilirsiniz.",
        severity: "info",
        ctaUrl: `${appUrl}/register`,
        ctaLabel: "Yeni hesap aç",
        appUrl,
      }).catch((err) => console.error("[cron/inactive-accounts] silme bildirimi gönderilemedi:", err));
    }
  }

  // ── 5. Sahibe özet (yalnızca silme olduysa veya kilit devreye girdiyse) ──
  if (deleted.length > 0 || deleteErrors.length > 0 || ratioTripped) {
    const inbox = process.env.FEEDBACK_INBOX_EMAIL || process.env.EMAIL_SUPPORT_ADDRESS;
    if (inbox) {
      await sendNotificationEmail(inbox, `CarsTrack — İnaktif hesap temizliği (${deleted.length} şirket silindi)`, {
        title: "İnaktif hesap temizliği",
        emoji: "🧹",
        intro: ratioTripped
          ? `Silinecek şirket sayısı (${deletions.length}/${companies.length}) emniyet sınırını aştı; bu çalışmada HİÇBİR şirket silinmedi. Lütfen kontrol edin.`
          : `${deleted.length} şirket ${INACTIVITY_DELETE_DAYS} günlük inaktiflik nedeniyle silindi.`,
        rows: [
          ...deleted.map((x) => ({ label: x.company, value: `${x.members} kullanıcı, ${x.files} dosya` })),
          ...deleteErrors.map((e) => ({ label: "Hata", value: e.slice(0, 300) })),
        ],
        severity: ratioTripped || deleteErrors.length > 0 ? "critical" : "info",
        appUrl,
      }).catch((err) => console.error("[cron/inactive-accounts] özet e-postası gönderilemedi:", err));
    }
  }

  console.info(
    `[cron/inactive-accounts] şirket=${companies.length} uyarı=${warned} hata=${failed} silinen=${deleted.length} silme_hatası=${deleteErrors.length}`,
  );
  return NextResponse.json({
    ok: deleteErrors.length === 0,
    checked: companies.length,
    warnedCompanies: warnings.length,
    warned,
    failed,
    deleted: deleted.length,
    deleteErrors: deleteErrors.length,
    pendingDeletions: deletions.length - toDelete.length,
    ratioGuardTripped: ratioTripped,
  });
}

/** Her çalışma `cron_runs`'a yazılır — bkz. lib/cron/record.ts. */
export const GET = withCronLogging("inactive-accounts", handler);
