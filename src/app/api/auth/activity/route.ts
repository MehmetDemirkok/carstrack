import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Oturum açık kullanıcının "son aktiflik" zamanını işaretler
 * (profiles.last_active_at — bkz. 20261205_profile_last_active_at.sql).
 *
 * auth-context uygulama açıldığında ve token yenilendiğinde çağırır; istemci
 * tarafında 6 saatte bir ile sınırlıdır. inactive-accounts cron'u bu değeri
 * okuyarak 90 gün boyunca kimsenin kullanmadığı şirketleri uyarır ve siler.
 *
 * Yalnızca kullanıcının KENDİ satırı güncellenir. Sütun henüz yoksa (migration
 * uygulanmamış) hata sessizce yutulur — uygulama akışı asla bozulmaz.
 */
export async function POST() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const admin = createAdminClient();
  const { error } = await admin
    .from("profiles")
    .update({ last_active_at: new Date().toISOString() })
    .eq("id", user.id);
  if (error) console.warn("[auth/activity] last_active_at yazılamadı:", error.message);

  return NextResponse.json({ ok: true });
}
