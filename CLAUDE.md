# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project overview

CarsTrack — a multi-tenant fleet management SaaS (Next.js App Router + Supabase). UI copy, code comments, and commit messages are in Turkish; keep new user-facing text and comments in Turkish to match the existing codebase.

## Verification policy

Kod değişikliklerinden sonra tarayıcıda doğrulama yapma. Ben açıkça istemedikçe claude-in-chrome araçlarını veya yerleşik tarayıcıyı kullanma. Doğrulama gerekiyorsa bunu terminal komutlarıyla (test, build, lint) yap.

## Commands

```bash
npm run dev      # start dev server (localhost:3000)
npm run build    # production build
npm run start    # run production build
npm run lint     # eslint
npx tsc --noEmit # type-check (no separate typecheck script)
```

There is no test suite/framework configured in this repo.

## Sürümleme (her değişiklikte uygulanır)

Proje semver ile sürüm sürüm ilerler; "hangi sürümde ne değişti" sorusunun tek cevabı **`src/data/changelog.json`** (en yeni üstte). `CHANGELOG.md` bu JSON'dan üretilir, elle düzenlenmez. Uygulama içinde Ayarlar > Hakkında / Sürüm Notları aynı JSON'u gösterir; sürüm numarası ve commit build anında `next.config.ts` → `NEXT_PUBLIC_APP_VERSION` / `NEXT_PUBLIC_COMMIT_SHA` ile gömülür (`src/lib/app-version.ts`).

- **Kullanıcıya dokunan her değişiklik (özellik, düzeltme, migration) bir sürüme yazılır.** Branch'te çalışırken: `npm run release -- <patch|minor|major> "Başlık"` → sürümü yükseltir ve changelog.json'a boş kayıt açar; `changes` dizisini Türkçe, kullanıcının anlayacağı dille doldur (`yeni` | `iyilestirme` | `duzeltme` | `guvenlik`), sonra `npm run changelog`. Aynı branch'teki sonraki değişiklikler yeni sürüm açmaz, mevcut kayda eklenir.
- `patch`: yalnızca düzeltme · `minor`: yeni özellik/iyileştirme (geriye uyumlu) · `major`: kırıcı değişiklik veya büyük yeniden kurgu.
- `npm run build` önce `npm run version:check` çalıştırır: package.json sürümü changelog'un ilk kaydıyla aynı değilse, son kaydın `changes`'ı boşsa ya da CHANGELOG.md güncel değilse **build durur**.
- Main'e merge sonrası sürüm etiketlenir: `git tag v<sürüm>` (geçmiş sürümler v0.1.0–v1.0.0 olarak etiketli).
- Sürüm notlarında iç detay değil kullanıcı etkisi yazılır; geliştirici notları commit mesajına.

## Architecture

### Data access has two paths — know which one you're in

- **`src/lib/db.ts`** (~3000 lines) is the primary data layer, called directly from client components. It queries Supabase from the browser using the anon key, relying on RLS policies for tenant isolation. It also has a 5-minute in-memory TTL cache (`dataCache`) keyed by string prefixes, busted via `bustCache(prefix)` after writes — when adding a new read/write pair here, remember to bust the right cache prefix.
- **`src/app/api/**/route.ts`** are used where server-side logic is required: notification dispatch (push/email/in-app), cron jobs, admin-privileged operations, and file/document processing. These use `src/lib/supabase/server.ts` (cookie-based, RLS-respecting) or `src/lib/supabase/admin.ts` (service-role key, bypasses RLS — use only for cross-tenant/system operations like cron jobs).

All three Supabase client constructors live under `src/lib/supabase/`: `client.ts` (browser), `server.ts` (server components/route handlers, cookie-based), `admin.ts` (service role, no RLS). Don't create ad-hoc Supabase clients elsewhere.

`src/lib/store.ts` is not a state store: it holds pure fleet domain logic (`getFleetAlerts`, `calculateHealthScore`, `applyPeriodicService`, maintenance templates) shared by client pages and crons.

Database rows are `snake_case`; app-level types (`src/lib/types.ts`) are `camelCase`. Mapper functions (e.g. `toVehicle` in `db.ts`) convert between the two — API routes that return data to the frontend do their own inline row→camelCase mapping, so schema changes typically need updates in both `db.ts` mappers and any API route touching that table.

### Multi-tenancy and auth

- Every table is scoped by `company_id`; tenant isolation is enforced by Postgres RLS policies (see `supabase/migrations/`, especially the `2026061*` and `2026070*` "security_hardening"/"rls_*" migrations).
- `requireCompanyId()` in `db.ts` resolves the current user's company id client-side, in order: cached value → `user_metadata.company_id` (fast path) → `/api/auth/profile` fallback, which then back-fills metadata for future calls. Any new client-side data function should call this rather than re-deriving company id.
- `src/context/auth-context.tsx` owns `user`/`profile`/`company` state app-wide via `onAuthStateChange`, and unblocks the UI using `user_metadata.company_id` before the full profile row has loaded — the full `Profile`/`Company` load happens in the background and patches in.
- Roles (`UserRole` in `types.ts`): `manager`, `operator`, `user` and `sofor` (both drivers with identical permissions, differing only in their team-list label — check with `isDriverRole()`, not `role === "user"`). There is no plan/billing tier: the plan system was removed on 2026-09-19 (app gates) and schema-cleaned on 2026-09-25 (`20260925_remove_plans_billing.sql` drops `companies.plan*` / Stripe columns and the unused `subscriptions` billing table). Product is free for all tenants; marketing copy says "ücretsiz", not "ücretsiz plan".
- Removing a member is a reversible **deactivation**, never a delete (`20261115b_member_deactivation.sql`, `PATCH /api/members/[id]`): `profiles.deactivated_at` makes `private.get_auth_role()` return NULL (role-gated RLS closes), the Auth account is banned, and assignments/push subscriptions are cleared. `deactivation_ban` records whether *we* set the ban, so reactivating never lifts an admin-panel or account-deletion ban. Server-side recipient queries filter with `activeRows()` from `src/lib/member-status.ts` on `select("*")` rows rather than naming the column, so they keep working if the migration isn't applied; `getDrivers()` excludes inactive members, `getMembers()` returns them with `deactivatedAt` (history filters need their names).
- `src/proxy.ts` drives routing only: it redirects authenticated users away from `/`, `/login`, `/register` to `/dashboard`, but `/?tanitim=1` is an explicit escape hatch so a logged-in user can still view the marketing site. Logged-out deep links bounce to `/login?next=<path>`; `safeNextPath()` in `src/lib/safe-redirect.ts` validates that value (internal paths only) before `login-client` navigates to it. Sign-out lands on `/?tanitim=1`.

### Notifications

`src/lib/notify.ts` is the single home for notification fan-out (`dispatchToManagers` with `NotifyEvent`, plus `dispatchToUser` and `dispatchAnnouncement` for a single user or an explicit recipient list), sending to three channels: in-app (`notifications` table, always sent), Web Push (`src/lib/push.ts`), and email (`src/lib/notify-email.ts`, via Resend). Event types map to a category (`operational` | `reminders`) in `EVENT_CATEGORY`, which per-user `notification_prefs` can opt out of for push/email only — the in-app bell always fires. `EVENT_COOLDOWN_MINUTES` suppresses repeat push/email for noisy event types within a short window. When adding a new notification-worthy event, add its type to `EVENT_CATEGORY` (and `EVENT_COOLDOWN_MINUTES` if it can fire in bursts) rather than inventing a parallel dispatch path.

### Super-admin console (`/admin`)

A cross-tenant console for the app owner only, living beside the tenant app but sharing none of its plumbing — see `docs/ADMIN_PANEL.md` for the full map.

- **Authorization is env-based, never in the database**: `ADMIN_EMAILS` (comma-separated; falls back to `FEEDBACK_INBOX_EMAIL`). Three independent gates enforce it: `src/proxy.ts` decodes the JWT `email` claim for a fast redirect (unsigned — *not* a security boundary), `src/app/admin/layout.tsx` verifies via `getUser()` and `notFound()`s non-admins, and every `/api/admin/*` route wraps itself in `withAdmin()` from `src/lib/admin/api.ts`. The service-role client is only ever constructed inside that wrapper.
- `/admin` is listed in `AUTH_PATHS` in `shell-wrapper.tsx` so the tenant shell doesn't render underneath the console's own shell.
- **Every mutating action writes to `admin_audit_log`** via `logAdminAction()`; broadcast emails also write `admin_email_log`. Both tables are service-role-only (RLS on, no policies) and both writes fail silently if the migration hasn't been applied — the panel still works without them.
- Broadcast email goes through `sendAdminBroadcastEmail` in `sendEmail.ts` (one call per recipient, rate-limit chunked), with segments resolved by `src/lib/admin/recipients.ts`. It honours `profiles.notify_by_email` unless the caller explicitly sets `ignoreOptOut`.
- `src/lib/admin/crons.ts` mirrors `vercel.json` by hand and doubles as the allow-list for manually triggering cron jobs from `/admin/system` — add a new cron to both files.
- Every cron's `GET` is wrapped in `withCronLogging()` from `src/lib/cron/record.ts`, which records the run in `cron_runs` without touching the handler body; `/admin/system` reads it back as per-job health. Wrap new crons the same way.
- The second migration (`20260919_admin_panel_v2.sql`) adds `cron_runs`, `admin_notes`, `admin_email_queue`, `app_settings` and the two storage-weight views. Every consumer degrades gracefully if it hasn't been applied — keep it that way.
- User/company list filtering and sorting happen **in memory** because email and `last_sign_in_at` live in `auth.users` while everything else lives in `profiles`/`companies`, and PostgREST can't join them. Revisit with a SQL view if the user count reaches five figures.

### Cron jobs

Defined in `vercel.json`, implemented under `src/app/api/cron/*/route.ts`, protected by `CRON_SECRET` bearer auth: `fleet-alerts`, `license-alerts`, `keepalive`, `db-backup`, `activation-nudge`, `email-queue-drain`, `feedback-reminder`, `profile-reminder`, `mileage-reminder`, `inactive-accounts`. The Vercel Hobby plan limits crons to once a day (a more frequent expression fails the deploy), so `email-queue-drain` re-triggers itself in a chain until the queue is empty and its daily run is only a safety net. (`kilometer-reminder` kaldırıldı — haftalık km maili artık yok.) `db-backup` runs weekly (Monday 03:00 UTC / 06:00 Turkey time) and is the project's only backup mechanism (Supabase free tier has none) — see `docs/DATABASE_BACKUP.md` for how it works and how to restore. When adding a table, add it to `BACKUP_TABLES` in `src/app/api/cron/db-backup/route.ts` or it silently won't be backed up. `activation-nudge` (Tue/Fri) is the only cron that fires on the *absence* of data: it emails account managers whose company has no vehicles, or has vehicles but no insurance/inspection dates — those accounts never trigger any other cron, so without it they receive nothing at all. It reuses `email_notification_log` for dedup (capped at 3 sends, 14 days apart) and supports `?dry=1` to preview recipients without sending. `profile-reminder` (daily) nudges active users with incomplete profiles (name; phone — `profiles.phone`, format-checked only, never verified by SMS, helpers in `src/lib/phone.ts`; department for non-managers; licence no/class/expiry for drivers) via `dispatchToUser` as the `profile_incomplete` reminders event — the rule lives in `src/lib/profile-completeness.ts`, shared with the settings checklist and the dashboard/tasks banner; dedup reuses `email_notification_log` (`alert_id = profile:incomplete`, max 4, 7 days apart) and `?dry=1` previews. `mileage-reminder` (daily) only fires for vehicles whose km hasn't been confirmed for 7 days — the rule is `mileageReminderDays()` in `src/lib/mileage.ts` (freshness = newer of `mileage_updated_at`, set by trigger only when km changes, and `mileage_confirmed_at`, the "km değişmedi" stamp written only by `POST /api/vehicles/[id]/mileage`). It nudges the vehicle's assigned drivers (every 3 days, max 4 per 30 days) plus a weekly manager digest, all pointing to `/km-guncelle`; vehicles on an active task are skipped; dedup via `email_notification_log` (`mileage:stale`, `mileage:team`); `?dry=1` previews. `inactive-accounts` (daily) is the only cron that **deletes data**: the unit is the *company*, never a single user (drivers who never log in are normal in active fleets). A company is inactive when none of its active members has been active for 90 days — activity = max(`profiles.last_active_at`, `auth.users.last_sign_in_at`, `created_at`); `last_active_at` is stamped by `POST /api/auth/activity`, pinged from `auth-context` at most every 6 h, because `last_sign_in_at` doesn't move for users with long-lived sessions. Rules live in `src/lib/inactivity.ts`: warnings at 30/15/7/1 days before deletion (`email_notification_log`, `alert_id = inactivity:<days>`, only logs newer than the last activity count, so any login resets the cycle), deletion date = max(lastActive + 90d, firstWarning + 30d) so everyone gets a full 30-day notice, and nothing is deleted without a warning having been sent (except member-less/all-deactivated companies nobody can log into). Deletion is `purgeCompany()` in `src/lib/account-purge.ts` (auth users → company row cascade → `<companyId>/` Storage files in `COMPANY_BUCKETS` — add new buckets there). Safety locks: does nothing if `last_active_at` is missing or `listUsers` can't be read fully, never touches a company containing an `ADMIN_EMAILS` account, max 20 deletions per run, and skips deletion entirely (and emails the owner) if >30% of companies would be deleted at once. Deletions are written to `admin_audit_log` as `system:inactive-accounts`; `?dry=1` previews. (`weekly-admin-report` was removed on 2026-09-19 — the `/admin` console shows the same digest on demand.)

### Database migrations

Plain numbered SQL files in `supabase/migrations/` (`YYYYMMDD[a-z]_description.sql`; a few use a 14-digit timestamp), applied via Supabase directly — there's no local migration-generation CLI workflow captured in this repo. Read recent migrations before writing a new one to match the existing RLS/security patterns (`SECURITY DEFINER` functions live in a `private` schema; see the `2026061*` migrations).

### i18n

`src/lib/i18n.ts` + `src/context/language-context.tsx` provide translations, but the product is Turkish-first — most UI strings are written directly in Turkish rather than routed through the i18n layer.

## Environment

Required env vars (see `.env.local`, not committed): `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `FEEDBACK_INBOX_EMAIL`, `ADMIN_EMAILS` (super-admin console access), `CRON_SECRET`, `VAPID_PRIVATE_KEY`/`NEXT_PUBLIC_VAPID_PUBLIC_KEY`/`VAPID_SUBJECT` (web push), `GOOGLE_AI_API_KEY` (document extraction via Gemini), `NEXT_PUBLIC_APP_URL`. Optional: `NEXT_PUBLIC_SENTRY_DSN` (error monitoring; off when unset, and `console.error` is reported too) with `SENTRY_ORG`/`SENTRY_PROJECT`/`SENTRY_AUTH_TOKEN` (source maps), `BACKUP_S3_ENDPOINT`/`BACKUP_S3_BUCKET`/`BACKUP_S3_ACCESS_KEY_ID`/`BACKUP_S3_SECRET_ACCESS_KEY`/`BACKUP_S3_REGION` (off-site backup copy, see `docs/DATABASE_BACKUP.md`), `BACKUP_NOTIFY_EMAIL`, `EMAIL_SUPPORT_ADDRESS`, `RESEND_REPLY_TO`, `NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION`.

## Demo account

**The demo tenant is currently removed** (deleted 2026-09-17: its 6 auth users had already been deleted at some point, which cascade-wiped the profiles/tasks/assignments and left an orphaned husk nobody could log into). Nothing in the app references it.

`scripts/seed-demo-account.mjs` recreates it from scratch ("Demo Filo A.Ş.", ~50 vehicles, service history, documents) against the live Supabase project, isolated from real company data. It refuses to run if a company with that name already exists, so it is safe to re-run now. See `DEMO_HESAPLAR.md` (gitignored, contains credentials) for login details and content summary.

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
