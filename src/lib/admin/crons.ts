/** `vercel.json` ile birebir aynı olmalı — oradan okunmaz, çünkü build çıktısına dahil değil. */
export const CRON_JOBS = [
  {
    path: "/api/cron/fleet-alerts",
    schedule: "0 6 * * *",
    label: "Filo uyarıları",
    description: "Sigorta/muayene/bakım yaklaşan araçları yöneticilere bildirir. Her gün 09:00 (TR).",
  },
  {
    path: "/api/cron/license-alerts",
    schedule: "0 5 * * *",
    label: "Ehliyet uyarıları",
    description: "Süresi dolan sürücü ehliyetlerini hatırlatır. Her gün 08:00 (TR).",
  },
  {
    path: "/api/cron/activation-nudge",
    schedule: "0 8 * * 2,5",
    label: "Aktivasyon dürtmesi",
    description: "Hiç araç eklememiş hesaplara e-posta atar. Salı/Cuma 11:00 (TR).",
  },
  {
    path: "/api/cron/feedback-reminder",
    schedule: "0 9 * * 1",
    label: "Geri bildirim isteği",
    description:
      "Kullanıcılardan ürünü geliştirmek için geri bildirim ister (zil + push). Pazartesi 12:00 (TR).",
  },
  {
    path: "/api/cron/mileage-reminder",
    schedule: "0 7 * * *",
    label: "Eski km hatırlatması",
    description:
      "Km'si 7 günden eski araçlar için atanmış sürücüye (3 günde bir, ayda en çok 4) ve yöneticilere haftalık özet gönderir. Her gün 10:00 (TR).",
  },
  {
    path: "/api/cron/profile-reminder",
    schedule: "30 7 * * *",
    label: "Profil tamamlama",
    description:
      "Profili eksik (ad, departman, sürücüde ehliyet) kullanıcılara hatırlatma gönderir; kişi başı en fazla 4 kez, 7 gün arayla. Her gün 10:30 (TR).",
  },
  {
    path: "/api/cron/inactive-accounts",
    schedule: "30 8 * * *",
    label: "İnaktif hesap temizliği",
    description:
      "90 gündür hiçbir üyesi kullanmayan şirketleri 30/15/7/1 gün kala uyarır, 90. günde tüm verisiyle siler. Her gün 11:30 (TR). Önizleme: ?dry=1.",
  },
  {
    path: "/api/cron/db-backup",
    schedule: "0 3 * * 1",
    label: "Veritabanı yedeği",
    description: "Tüm tabloları gzip'leyip Storage'a yazar. Pazartesi 06:00 (TR).",
  },
  {
    path: "/api/cron/email-queue-drain",
    schedule: "15 6 * * *",
    label: "Duyuru kuyruğu",
    description:
      "Toplu duyuru kuyruğunu gönderir. Gönderim kendini zincirler; bu çalışma emniyet ağıdır (09:15 TR).",
  },
  {
    path: "/api/cron/keepalive",
    schedule: "0 4 */2 * *",
    label: "Supabase canlı tutma",
    description: "Ücretsiz katmanın projeyi duraklatmasını engeller. 2 günde bir.",
  },
] as const;
