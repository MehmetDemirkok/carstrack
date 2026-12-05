-- ============================================================================
-- Kullanıcı son aktiflik zamanı (inaktif hesap temizliği için)
--
-- auth.users.last_sign_in_at yalnızca şifreyle / bağlantıyla GİRİŞ yapıldığında
-- güncellenir; oturumu açık kalan ve uygulamayı her gün kullanan biri için
-- aylarca eski kalabilir. Bu yüzden uygulama, oturum açık bir kullanıcı
-- uygulamayı açtığında POST /api/auth/activity ile bu sütunu günceller
-- (istemcide 6 saatte bir ile sınırlı).
--
-- inactive-accounts cron'u bir şirketin son aktifliğini, aktif üyelerinin
-- max(last_active_at, last_sign_in_at, created_at) değeri olarak hesaplar.
--
-- Geri doldurma: mevcut tüm profiller now() ile işaretlenir. Daha önce kimin
-- ne zaman aktif olduğunu bilmediğimiz için saati herkes için bugünden
-- başlatmak, aktif bir kullanıcıya yanlışlıkla "hesabınız silinecek" e-postası
-- göndermekten çok daha güvenlidir (en kötü ihtimalle ölü hesaplar 90 gün geç
-- silinir).
-- ============================================================================

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS last_active_at timestamptz;

UPDATE public.profiles
   SET last_active_at = now()
 WHERE last_active_at IS NULL;

ALTER TABLE public.profiles
  ALTER COLUMN last_active_at SET DEFAULT now();

COMMENT ON COLUMN public.profiles.last_active_at IS
  'Kullanıcının uygulamayı en son kullandığı zaman (POST /api/auth/activity). inactive-accounts cron''u okur.';
