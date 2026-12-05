/**
 * İNAKTİF HESAP TEMİZLİĞİ — kurallar (saf mantık, veritabanına dokunmaz)
 * ============================================================================
 * Birim ŞİRKETTİR, tek tek kullanıcı değil: aktif bir şirkette hiç giriş
 * yapmayan sürücüler normaldir (yönetici onların yerine veri girer); onları
 * silmek şirketin görev/servis geçmişini bozardı. Bu yüzden bir şirket ancak
 * HİÇBİR aktif üyesi 90 gündür uygulamayı kullanmadıysa inaktif sayılır.
 *
 * Takvim (son aktiflikten itibaren):
 *   60. gün → "30 gün kaldı"   (ilk uyarı)
 *   75. gün → "15 gün kaldı"
 *   83. gün → "7 gün kaldı"
 *   89. gün → "yarın siliniyor" (son uyarı)
 *   90. gün → şirket ve tüm verileri silinir, "hesabınız silindi" e-postası
 *
 * Güvenceler:
 *  - Silme tarihi hiçbir zaman ilk uyarıdan 30 günden erken olamaz:
 *      silinme = max(sonAktiflik + 90g, ilkUyarı + 30g)
 *    Cron birkaç gün çalışmasa ya da özellik yeni açıldığında 90 günü çoktan
 *    geçmiş hesaplar olsa bile herkes tam 30 günlük önceden haber alır.
 *  - Silme için en az bir uyarının gerçekten gönderilmiş olması şarttır.
 *  - Kullanıcı herhangi bir anda giriş yaparsa sayaç sıfırlanır; önceki
 *    döngünün uyarıları (son aktiflikten ESKİ kayıtlar) dikkate alınmaz.
 *  - Aynı çalışmada birden fazla aşama birikmişse yalnızca en acil olanı
 *    gönderilir — kullanıcıya üç e-posta birden gitmez.
 */

export const DAY_MS = 86_400_000;

/** Son aktiflikten bu kadar gün sonra şirket silinir. */
export const INACTIVITY_DELETE_DAYS = 90;

/** Silinmeden kaç gün önce uyarı gönderilir (büyükten küçüğe). */
export const WARNING_STAGES = [30, 15, 7, 1] as const;
export type WarningStage = (typeof WARNING_STAGES)[number];

/** İlk uyarı ile silme arasında bırakılan en kısa süre. */
export const MIN_NOTICE_DAYS = WARNING_STAGES[0];

/** Son uyarıdan sonra silmeden önce en az bu kadar beklenir. */
export const MIN_HOURS_AFTER_LAST_WARNING = 20;

/** email_notification_log.alert_id ön eki — "inactivity:30" gibi. */
export const ALERT_PREFIX = "inactivity:";
/** Silme bildirimi de aynı tabloya bu id ile yazılır (kullanıcı silindikten sonra cascade ile gider). */
export function stageAlertId(stage: WarningStage): string {
  return `${ALERT_PREFIX}${stage}`;
}
export function parseStage(alertId: string): WarningStage | null {
  if (!alertId.startsWith(ALERT_PREFIX)) return null;
  const n = Number(alertId.slice(ALERT_PREFIX.length));
  return (WARNING_STAGES as readonly number[]).includes(n) ? (n as WarningStage) : null;
}

export interface WarningLog {
  stage: WarningStage;
  sentAt: Date;
}

export type InactivityDecision =
  | { action: "none"; inactiveDays: number }
  | { action: "warn"; stage: WarningStage; deletionDate: Date; daysLeft: number; inactiveDays: number }
  | { action: "wait"; deletionDate: Date; daysLeft: number; inactiveDays: number }
  | { action: "delete"; deletionDate: Date; inactiveDays: number };

/**
 * Bir şirket için bugün ne yapılacağını hesaplar.
 *
 * @param lastActive  Şirketin son aktiflik zamanı (üyelerin en yenisi)
 * @param logs        Bu şirkete gönderilmiş uyarılar (tüm döngüler; burada süzülür)
 */
export function decideInactivity(lastActive: Date, logs: WarningLog[], now: Date): InactivityDecision {
  const inactiveDays = Math.floor((now.getTime() - lastActive.getTime()) / DAY_MS);

  // Yalnızca son aktiflikten SONRA gönderilmiş uyarılar bu döngüye aittir.
  const cycle = logs.filter((l) => l.sentAt.getTime() > lastActive.getTime());

  const firstWarningDue = new Date(lastActive.getTime() + (INACTIVITY_DELETE_DAYS - MIN_NOTICE_DAYS) * DAY_MS);
  if (cycle.length === 0 && now < firstWarningDue) return { action: "none", inactiveDays };

  const firstWarning = cycle.reduce<Date | null>(
    (min, l) => (min === null || l.sentAt < min ? l.sentAt : min),
    null,
  );
  const lastWarning = cycle.reduce<Date | null>(
    (max, l) => (max === null || l.sentAt > max ? l.sentAt : max),
    null,
  );

  const byInactivity = lastActive.getTime() + INACTIVITY_DELETE_DAYS * DAY_MS;
  const byNotice = (firstWarning ?? now).getTime() + MIN_NOTICE_DAYS * DAY_MS;
  const deletionDate = new Date(Math.max(byInactivity, byNotice));
  const msLeft = deletionDate.getTime() - now.getTime();
  const daysLeft = Math.ceil(msLeft / DAY_MS);

  if (msLeft <= 0) {
    // Uyarı hiç gönderilmemişse ya da son uyarı çok yeniyse henüz silme.
    if (!lastWarning) return { action: "warn", stage: 1, deletionDate, daysLeft: 0, inactiveDays };
    const hoursSinceLast = (now.getTime() - lastWarning.getTime()) / 3_600_000;
    if (hoursSinceLast < MIN_HOURS_AFTER_LAST_WARNING) {
      return { action: "wait", deletionDate, daysLeft: 0, inactiveDays };
    }
    return { action: "delete", deletionDate, inactiveDays };
  }

  // Kalan güne göre vadesi gelmiş en acil aşama (ör. 7 gün kaldıysa "7").
  const sent = new Set(cycle.map((l) => l.stage));
  const due = [...WARNING_STAGES].reverse().find((s) => daysLeft <= s);
  if (due !== undefined && !sent.has(due)) {
    return { action: "warn", stage: due, deletionDate, daysLeft, inactiveDays };
  }
  return { action: "wait", deletionDate, daysLeft, inactiveDays };
}

/** "5 Ocak 2027" biçiminde Türkçe tarih. */
export function formatTrDate(d: Date): string {
  return d.toLocaleDateString("tr-TR", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Istanbul" });
}
