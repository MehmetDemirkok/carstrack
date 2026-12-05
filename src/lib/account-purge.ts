import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Bir şirketi ve ona bağlı HER ŞEYİ (veritabanı + Storage dosyaları) siler.
 * Yalnızca service-role istemcisiyle çağrılır (inactive-accounts cron'u).
 *
 * Sıra admin panelindeki şirket silmeyle aynıdır (bkz. api/admin/companies/[id]):
 *  1. Üyelerin auth kayıtları silinir → profiles ve bağlı kayıtlar cascade ile gider.
 *     Biri bile silinemezse şirkete DOKUNULMAZ (yarım silme yetim kayıt bırakır).
 *  2. Şirket satırı silinir → company_id FK'li tüm tablolar cascade ile gider.
 *  3. Storage'daki `<companyId>/...` dosyaları silinir. Veritabanı satırları
 *     gittikten sonra bu dosyalara hiçbir yerden ulaşılamaz; silinmezlerse
 *     depolama sonsuza dek şişer. En iyi çaba ilkesiyle yapılır.
 */

/** Şirket verisi tutan bucket'lar — hepsinde yol `<companyId>/` ile başlar. */
export const COMPANY_BUCKETS = [
  "vehicle-documents",
  "report-photos",
  "traffic-fine-photos",
  "fuel-receipts",
  "avatars",
  "kilometer-photos",
] as const;

const LIST_LIMIT = 1000;
/** Sonsuz döngüye karşı: bir şirket için en fazla bu kadar klasör gezilir. */
const MAX_FOLDERS = 5000;

/** Bir prefix altındaki tüm dosya yollarını özyinelemeli toplar. */
async function listAllFiles(admin: SupabaseClient, bucket: string, prefix: string): Promise<string[]> {
  const files: string[] = [];
  const queue = [prefix];
  let visited = 0;

  while (queue.length > 0 && visited < MAX_FOLDERS) {
    const folder = queue.shift()!;
    visited += 1;
    for (let offset = 0; ; offset += LIST_LIMIT) {
      const { data, error } = await admin.storage.from(bucket).list(folder, { limit: LIST_LIMIT, offset });
      if (error) {
        // Bucket yoksa (ör. kaldırılmış özellik) sessizce geç.
        if (/not found/i.test(error.message)) return files;
        throw new Error(`${bucket}/${folder}: ${error.message}`);
      }
      for (const item of data ?? []) {
        const path = `${folder}/${item.name}`;
        // Supabase list(): klasörlerin id'si null'dır.
        if (item.id === null) queue.push(path);
        else files.push(path);
      }
      if (!data || data.length < LIST_LIMIT) break;
    }
  }
  return files;
}

/** Şirketin tüm Storage dosyalarını siler; silinen dosya sayısını döndürür. */
export async function purgeCompanyStorage(
  admin: SupabaseClient,
  companyId: string,
): Promise<{ removed: number; errors: string[] }> {
  let removed = 0;
  const errors: string[] = [];

  for (const bucket of COMPANY_BUCKETS) {
    try {
      const paths = await listAllFiles(admin, bucket, companyId);
      for (let i = 0; i < paths.length; i += 100) {
        const chunk = paths.slice(i, i + 100);
        const { error } = await admin.storage.from(bucket).remove(chunk);
        if (error) errors.push(`${bucket}: ${error.message}`);
        else removed += chunk.length;
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  return { removed, errors };
}

export type PurgeResult =
  | { ok: true; deletedUsers: number; removedFiles: number; storageErrors: string[] }
  | { ok: false; error: string; deletedUsers: number };

export async function purgeCompany(
  admin: SupabaseClient,
  companyId: string,
  memberIds: string[],
): Promise<PurgeResult> {
  const failures: string[] = [];
  for (const id of memberIds) {
    const { error } = await admin.auth.admin.deleteUser(id);
    // Zaten silinmiş kullanıcı (auth'ta yok) başarı sayılır.
    if (error && !/not found/i.test(error.message)) failures.push(`${id}: ${error.message}`);
  }
  if (failures.length > 0) {
    return {
      ok: false,
      error: `${failures.length} üye silinemedi, şirket silinmedi: ${failures.join("; ")}`,
      deletedUsers: memberIds.length - failures.length,
    };
  }

  const { error } = await admin.from("companies").delete().eq("id", companyId);
  if (error) return { ok: false, error: `şirket silinemedi: ${error.message}`, deletedUsers: memberIds.length };

  const storage = await purgeCompanyStorage(admin, companyId);
  return { ok: true, deletedUsers: memberIds.length, removedFiles: storage.removed, storageErrors: storage.errors };
}
