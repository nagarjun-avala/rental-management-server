# HomeLedger server

The REST API behind the tenant, owner and admin apps. Express 5 (TypeScript), PostgreSQL through Prisma 7, photos in S3-compatible storage (or local disk in development), rent payments through Razorpay (or a mock gateway in development), and a BullMQ worker on Redis for daily billing. Part of the [HomeLedger repo](../README.md).

## Run it

Needs Node 20+ and Docker (for a local PostgreSQL 16). Redis 7 is only needed by the worker.

```bash
cp .env.example .env          # DATABASE_URL already points at the local Docker Postgres
npm install                   # also runs prisma generate
npm run db:setup              # start Postgres in Docker, db push + safeguards, demo data
npm run dev                   # http://localhost:4000, reloads on change
```

For the worker, start Redis too: `docker compose up -d redis`, then `npm run worker` in a second terminal.

### Local database (Docker)

`docker-compose.yml` runs `postgres:16-alpine` (the same major version as CI) on `127.0.0.1:5432`, user, password and database all `homeledger`. On first start it also creates `homeledger_test` for `npm test`. Data is kept in a Docker volume between restarts. Compose is for development only: Render and CI don't use it.

| Command | What it does |
| --- | --- |
| `npm run db:up` | Start Postgres and wait until it is ready |
| `npm run db:setup` | `db:up`, then `db:push` (schema + safeguards), then `db:seed`. Safe to run again |
| `npm run db:reset` | Delete the local database volume and run `db:setup` from scratch |
| `npm run db:down` | Stop the containers (data is kept) |

If port 5432 is taken on your machine, start it with another port, e.g. `POSTGRES_PORT=5433 npm run db:setup`, and use `localhost:5433` in `DATABASE_URL`. If you created the volume before this file added the test database, run `npm run db:reset` (or `docker compose exec postgres createdb -U homeledger homeledger_test`).

Using a remote database instead (staging, Render, a hosted Postgres)? Put its URL in `DATABASE_URL` with `?sslmode=verify-full` so the connection is encrypted and the server certificate is checked. Expect it to be slow if it is far away: every query pays the round trip, so a page that runs 10 queries against a database 300 ms away takes 3 s or more. Keep the API and the database in the same region.

Check it: `curl localhost:4000/health` returns `{"ok":true}`.

The schema is synced with `prisma db push` (there is no `prisma/migrations`). `db push` can't create partial unique indexes, CHECK constraints or triggers, so those live in `prisma/safeguards.sql` and must be applied after every push. See [Database safeguards](#database-safeguards).

Seeded logins (password `password123`): `owner@homeledger.dev`, `tenant@homeledger.dev` and `asha@homeledger.dev` (tenants with five and two months of rent history), `manoj@homeledger.dev` (tenant), `kavya@homeledger.dev` (one email with both a tenant account and an owner account: sign in to each app separately), and admins `admin@`, `trust@`, `support@`, `finance@homeledger.dev` (two-factor off). The seed never sends email, whatever `EMAIL_DRIVER` is set to.

### Docker image

`Dockerfile` builds the API image (multi-stage, runs as the `node` user). On start, `docker/entrypoint.sh` does what the Render start command does: pre-push SQL, `prisma db push`, safeguards, then `node dist/server.js`. Set `SKIP_DB_SYNC=1` to skip the schema sync (worker, extra API containers).

```bash
docker build -t homeledger-server .
docker run --env-file .env -p 4000:4000 homeledger-server          # API
docker run --env-file .env -e SKIP_DB_SYNC=1 homeledger-server node dist/worker.js   # worker
```

The image sets `NODE_ENV=production`, so it needs the production settings (S3 storage, real secrets). For a local run pass `-e NODE_ENV=development -e LOG_PRETTY=false` (pino-pretty is a dev dependency). Inside a container, `DATABASE_URL` and `REDIS_URL` must use the database's host name, not `localhost`. Demo data needs dev tools: build `--target build` and run `npx tsx prisma/seed.ts` in it.

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | Start with `tsx watch` and `.env` |
| `npm run build` | `prisma generate` + compile to `dist/` |
| `npm start` | Run the compiled server (`dist/server.js`) |
| `npm run typecheck` | Type-check without emitting |
| `npm test` | Vitest integration tests against a real Postgres (`homeledger_test`) |
| `npm run db:push` | `db:prepush`, `prisma db push`, then `db:safeguards` |
| `npm run db:prepush` | Apply `prisma/pre-push.sql` (idempotent steps `db push` needs first, e.g. a unique index it would otherwise refuse to add) |
| `npm run db:prepush:start` | Same, from the compiled build, for Render's start command |
| `npm run db:safeguards` | Apply `prisma/safeguards.sql` (reads `.env` if present). Safe to run again |
| `npm run db:safeguards:start` | Same, from the compiled build (`dist/scripts/db-safeguards.js`), for Render's start command |
| `npm run db:seed` | Load demo data (known passwords, including a demo super admin). Refuses `NODE_ENV=production` and any non-local `DATABASE_URL`; set `ALLOW_DEMO_SEED=yes` to seed a throwaway remote database on purpose |
| `npm run db:seed:history` | Two years of history for trying every feature locally: 5 owners, 18 tenants, one admin per role, leases from enquiry to deposit refund, rent and proofs, late fees, tickets, repair bills, disputes, reviews, KYC, HomeTrust appeals, messages, admin actions. Built by replaying each day through the real API on a moved clock (about 3 minutes). Empty database only; `-- --reset` wipes every table first. Same refusals as `db:seed`. Logins are printed at the end (password `password123`) |
| `npm run worker` | BullMQ worker: runs billing daily on `BILLING_CRON` (India time) |
| `POST /cron/:task` | Runs one worker task over HTTP when there is no worker (Render free plan). Off unless `CRON_SECRET` is set; called by `.github/workflows/scheduled-jobs.yml`. See "Scheduled jobs without a worker" |
| `npm run worker:start` | Compiled worker (`dist/worker.js`) |
| `npm run billing:run [YYYY-MM-DD]` | One billing run now, without Redis |
| `npm run admin:2fa:reset -- <email>` | Break-glass: switch off an admin's two-factor sign-in from the shell (`admin:2fa:reset:start` from the build, e.g. Render shell). Audited and emailed |
| `npm run storage:copy-photos` | One-off: copy property photos from `S3_BUCKET` to `S3_PUBLIC_BUCKET` (`storage:copy-photos:start` from the build). See [Storage buckets](#storage-buckets) |

## Environment

All variables are validated at start-up (`src/config.ts`); the server exits with a clear message if one is wrong.

| Variable | Default | Notes |
|---|---|---|
| `NODE_ENV` | `development` | `development`, `test` or `production` |
| `PORT` | `4000` | |
| `DATABASE_URL` | (required) | e.g. `postgresql://homeledger:homeledger@localhost:5432/homeledger` |
| `CORS_ORIGINS` | the three local app URLs (none in production) | Comma separated browser origins. The web apps call the API through their own `/api` rewrite, so they don't need an entry. In production only `https://host` origins are kept; `localhost`, plain `http` and `*` entries are ignored with a warning |
| `JWT_ACCESS_SECRET` | (required) | At least 32 random characters (`openssl rand -base64 48`). In production the server refuses to start with the `.env.example` placeholder or another obviously weak value; the same applies to `ADMIN_2FA_ENCRYPTION_KEY`, `PAN_HASH_KEY` and `LINK_SIGNING_KEY` |
| `ACCESS_TOKEN_TTL_SECONDS` | `900` | Access token life (15 min) |
| `REFRESH_TOKEN_TTL_DAYS` | `30` | Refresh token life |
| `PUBLIC_API_URL` | `http://localhost:4000` | Used for local upload/download links |
| `COOKIE_PATH_PREFIX` | `/api` | The path the browser apps reach this API under (their Next.js rewrite). Refresh cookies are scoped to `<prefix>/auth` and `<prefix>/admin/auth`. Set it to empty if a browser calls the API directly |
| `STORAGE_DRIVER` | `local` | `local` (development only, refused in production) or `s3` |
| `LOCAL_UPLOAD_DIR` | `.uploads` | Where the local driver writes |
| `S3_BUCKET`, `S3_REGION` | `homeledger`, `ap-south-1` | |
| `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE` | empty, `false` | Set for MinIO or R2 |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | empty | |
| `S3_PUBLIC_BASE_URL` | empty | Public URL of `S3_PUBLIC_BUCKET` (r2.dev or a custom domain). Only property photos get these links; every other file gets a short presigned link. Empty: photos get presigned links too |
| `S3_PUBLIC_BUCKET` | empty | Bucket for property photos only (`properties/...`). Set it whenever `S3_PUBLIC_BASE_URL` is set, and keep `S3_BUCKET` private. See [Storage buckets](#storage-buckets) |
| `PAYMENT_GATEWAY` | `mock` | `none` (no online checkout: tenants pay the owner's UPI ID or directly, attach a receipt, owner confirms), `mock` (development only, refused in production) or `razorpay` (needs Route) |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | empty | Test or live keys from the Razorpay Dashboard. Required with `razorpay` |
| `RAZORPAY_WEBHOOK_SECRET` | empty | Secret set on the webhook in the Razorpay Dashboard. Required with `razorpay` |
| `INVOICE_LEAD_DAYS` | `7` | Rent invoices are issued this many days before they're due |
| `CHECKOUT_TTL_MINUTES` | `30` | An unfinished checkout is abandoned after this |
| `REDIS_URL` | `redis://localhost:6379` | BullMQ (worker), and the read cache when set (see [Caching](#caching)) |
| `BILLING_CRON` | `30 0 * * *` | Daily billing time, cron syntax, Asia/Kolkata |
| `CRON_SECRET` | (empty) | Bearer secret for `POST /cron/:task`, 32+ characters (`openssl rand -hex 32`). Empty turns the endpoint off |
| `ADMIN_2FA_ENCRYPTION_KEY` | derived from `JWT_ACCESS_SECRET` | Encrypts admins' two-factor secrets (32+ characters). Set it so rotating `JWT_ACCESS_SECRET` doesn't switch off everyone's 2FA. Changing it later switches off 2FA for every admin |
| `PAN_HASH_KEY` | derived from `JWT_ACCESS_SECRET` | Keys the tenant PAN hash that spots one PAN on two accounts (32+ characters). Only hashes are stored, so set it once to the **current** `JWT_ACCESS_SECRET` value; after that `JWT_ACCESS_SECRET` can be rotated without losing matches |
| `LINK_SIGNING_KEY` | derived from `JWT_ACCESS_SECRET` | Signs password-reset, email-change and unsubscribe links (32+ random characters). Changing it only expires links already sent |
| `TENANT_APP_URL`, `OWNER_APP_URL`, `ADMIN_APP_URL` | `http://localhost:3000`, `http://localhost:3001`, `http://localhost:3002` | App addresses used for links in emails (admins only get account emails, e.g. email change) |
| `EMAIL_DRIVER` | picked from the variables below | `smtp`, `resend`, `log` (prints emails, development) or `none`. Empty: `smtp` if `SMTP_HOST` is set, `resend` if `RESEND_API_KEY` is set, else `none` (no emails, in-app only) |
| `EMAIL_FROM` | `HomeLedger <no-reply@localhost>` | Sender on a domain verified with your provider. Required in production when email is on |
| `EMAIL_REPLY_TO` | empty | Where replies go, e.g. a support inbox |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE` | empty, `587`, `false` | Any SMTP service (Brevo, Amazon SES, Zoho, Mailgun). `SMTP_SECURE=true` for port 465 |
| `SMTP_USER`, `SMTP_PASS` | empty | SMTP login |
| `RESEND_API_KEY` | empty | Resend API key (instead of SMTP) |
| `EMAIL_SWEEP_SECONDS` | `30` | How often the API sends queued emails and retries. `0` leaves sending to the worker |
| `LOG_LEVEL` | `info` (`silent` in tests) | `trace`, `debug`, `info`, `warn`, `error`, `fatal` or `silent` |
| `CACHE_DRIVER` | `auto` | `auto` (Redis when `REDIS_URL` is set, else in-process memory; off in tests), `redis`, `memory` or `none` |
| `CACHE_SETTINGS_TTL_SECONDS` | `60` | Platform settings (in-process memory). `0` turns this cache off |
| `CACHE_SEARCH_TTL_SECONDS` | `30` | Public listing search pages. `0` turns this cache off |
| `CACHE_LISTING_TTL_SECONDS` | `60` | Public listing pages. `0` turns this cache off |
| `CACHE_SCORE_TTL_SECONDS` | `60` | HomeTrust score reads. `0` turns this cache off |
| `LOG_PRETTY` | on in development | Colored, readable lines in development (needs the `pino-pretty` devDependency). Set `false` to get raw JSON lines in development too. `NO_COLOR=1` keeps the readable format without colors |
| `LOG_SERVICE` | `homeledger-api` / `homeledger-worker` | The `service` field on every log line |


## Storage buckets

Use two buckets in production:

- `S3_BUCKET` (private): KYC documents, payment proofs, repair bills, inspection and ticket photos, rental agreements and admin report CSVs. Turn **off** public access (in R2: the bucket, Settings, Public access: no r2.dev URL and no custom domain). The API hands out 5 to 60 minute presigned links.
- `S3_PUBLIC_BUCKET` (public): property photos only, served at `S3_PUBLIC_BASE_URL`.

Moving an existing single-bucket setup:

1. Create the public bucket, turn on its public URL, and give it the same CORS rules as `S3_BUCKET` (browsers upload photos straight to it).
2. Set `S3_PUBLIC_BUCKET` and point `S3_PUBLIC_BASE_URL` at the new bucket's URL. Update the frontends' allowed image hosts if the host changes.
3. Deploy, then run `npm run storage:copy-photos:start` in the Render shell. It copies `properties/` objects into the public bucket (safe to repeat).
4. Check a listing page shows its photos, then turn off public access on `S3_BUCKET`. An unsigned GET of any object there should now return 403.

Agreements used to be stored at `agreements/<leaseId>.pdf`. They are now stored under a random key and the old file is replaced the next time someone downloads the agreement.

## Email notifications

Every in-app notification (the bell) can also go out by email. `lib/notify.ts` saves the notification and, when email is on and the user hasn't turned that category off, an `email_deliveries` row in the same transaction. `lib/email-outbox.ts` sends queued rows a second later, and every `EMAIL_SWEEP_SECONDS` in the API (every minute in the worker) for retries (backoff 1, 2, 4 ... 60 minutes, 6 tries). Postgres is the queue, so email works without Redis or a worker, and several processes can send at once without duplicates (`FOR UPDATE SKIP LOCKED`).

- Categories (`contracts/notifications.ts`): Payments and receipts, Leases, Disputes and Account always email. Rent reminders, Maintenance, and Ratings and HomeTrust can be turned off in the apps (Settings, Email notifications: `GET/PUT /notifications/preferences`) or with the one-click unsubscribe link in those emails (`/email/unsubscribe`, also sent as `List-Unsubscribe` headers).
- Rent reminders come from the daily billing run: rent due in 3 days and rent overdue (tenant and owner), once per invoice (`rent_invoices.dueSoonSentAt` / `overdueSentAt`). New invoices, payments received, payments waiting for the owner, confirmed and rejected payments, lease sent/accepted/declined/notice/ended, listing takedowns and account disable/enable also notify.
- Disabled accounts only get `account.*` emails.
- With no provider set (`EMAIL_DRIVER` empty, no `SMTP_HOST` / `RESEND_API_KEY`), nothing is queued, so turning email on later doesn't send a backlog.

## Consent log

- Sign-up needs three separate ticked boxes, sent as `acceptTerms`, `acceptPrivacy` and `acceptHomeTrust` (each must be `true`). The account and one `consent_records` row per purpose are created together, with the text version (`contracts/legal.ts` `CONSENT_VERSIONS`), time, app, IP and browser.
- `GET /auth/consents` returns the log and `missing`: purposes with no live consent to the current version (accounts made before the log or by a seed script, or after a text changed). The apps show a blocking "Before you continue" dialog until `POST /auth/consents { purposes }` is sent.
- To ask everyone again after the Terms, Privacy notice or HomeTrust text changes, bump that purpose's version in `contracts/legal.ts` and sync the contracts. The texts are drafts pending lawyer review (`LEGAL_TEXTS_ARE_DRAFT`).
- `consent_records` is append-only in the database (`consent_records_guard` in `prisma/safeguards.sql`): a consent can only be withdrawn once, and IP/browser blanked; rows can't be deleted.
- Score sharing on an enquiry stores the version of the sharing text on `score_shares.consentVersion`; the box always starts unticked.

## Your data: download and close account (Settings → Privacy)

- `GET /auth/me/export`: everything about the account as a JSON attachment (secrets and storage keys stripped, other people's enquiries left out). 10 per hour per IP.
- `GET /auth/me/close`: `{ canClose, blockers }`. Open leases, unpaid invoices, payments waiting for confirmation, open disputes, unsettled deposits and pending repair bills block closing.
- `POST /auth/me/close { password, confirm: "DELETE" }`: withdraws every consent and erases personal data (`modules/privacy/service.ts`). The user row is kept and anonymized ("Deleted user", `deleted-<id>@deleted.invalid`, `closedAt` set, can't be re-enabled by admins) because leases, invoices, payments, the ledger, score events and the audit log point at it and are append-only. KYC files are deleted from storage; PAN, income, references, UPI ID, saved searches, notifications and enquiry messages are erased; live listings are archived. Logged as `user.account.close` in the admin audit log. The same email can sign up again.

## Passwords

- **Forgot / reset** (`modules/auth/password.ts`): `POST /auth/password/forgot {email}` always answers `202` with the same message, and does the work after responding, so it can't be used to find out which emails have accounts. For an active owner or tenant it saves a `password_reset_tokens` row and queues the email in the email outbox (no in-app notification). The link is `<OWNER_APP_URL or TENANT_APP_URL>/reset-password#token=...`, picked by the account's role; the token is in the `#fragment` so it never reaches the app host's logs. It is an HMAC of the row id with a key derived from `JWT_ACCESS_SECRET`, and only its SHA-256 is stored. Links last 30 minutes, work once, are only accepted from their own app, and a newer link voids older ones. Limits: 5 requests per IP per 15 minutes, and per account one link a minute and 5 an hour (extra requests are dropped silently).
- `POST /auth/password/reset {token, password}` sets the password, revokes every refresh session, voids other links, and sends an `account.password_changed` notice (in-app + email). The apps then send the user to sign in.
- **Change** `POST /auth/password/change {currentPassword, newPassword}` (signed in): keeps the session of the refresh cookie sent with it, revokes the rest, voids reset links, sends the same notice.
- **Admins** `POST /admin/auth/password {currentPassword, newPassword}` (12+ characters): keeps this session, revokes the admin's others, writes `admin.password.change` to the audit log. Also how an admin replaces a temporary password. No admin reset by email: a super admin sets a temporary password instead (below).
- **Temporary password (super admins)** `POST /admin/team/:id/temporary-password {note?, currentPassword, code?}`: the server makes up a password (`XXXX-XXXX-XXXX-XXXX`), returns it once (`Cache-Control: no-store`), signs the admin out everywhere and emails them a notice without the password. It works for 72 hours (`TEMPORARY_PASSWORD_TTL_HOURS`; then login answers `TEMPORARY_PASSWORD_EXPIRED`). Until they choose a new password (`POST /admin/auth/password`), every admin route except `GET /admin/auth/me` answers `403 PASSWORD_CHANGE_REQUIRED`. Audited as `admin.password.temporary`. Not on yourself. Two-factor sign-in stays on.

## Admin two-factor sign-in

Optional per admin (the console nudges admins without it). TOTP authenticator apps (SHA-1, 6 digits, 30 s; `lib/totp.ts`), logic in `modules/admin/two-factor.ts`.
- **Setup** (My account): `POST /admin/auth/2fa/setup` returns `{secret, otpauthUrl, qrSvg}` and keeps the secret pending for 15 minutes; `POST /admin/auth/2fa/enable {code}` turns it on, returns 10 one-time recovery codes (only SHA-256 hashes stored, table `admin_recovery_codes`) and signs out the admin's other sessions. `GET /admin/auth/2fa` is the status, `POST /2fa/recovery-codes {code}` makes new codes, `POST /2fa/disable {currentPassword, code}` (code or recovery code) turns it off. Secrets are AES-256-GCM encrypted in `admins.totpSecret`.
- **Sign-in**: with 2FA on, `POST /admin/auth/login` answers `{twoFactorRequired, challengeToken, expiresAt}` (5 minutes, tied to the current password) instead of a session; `POST /admin/auth/login/2fa {challengeToken, code | recoveryCode}` returns the session. Each code works once (`totpLastStep`); 5 wrong codes in a row pause the step for 15 minutes.
- **Reset**: a super admin uses `POST /admin/team/:id/2fa/reset {note?, currentPassword, code?}` (signs them out). If no super admin can sign in, `npm run admin:2fa:reset -- <email>` from the server shell.
- **Re-confirm for team actions**: `POST /admin/team`, `PATCH /admin/team/:id`, `/temporary-password` and `/2fa/reset` also need `currentPassword` (the acting super admin's own), plus `code` (authenticator or recovery code) when their 2FA is on; without it they answer `400 STEP_UP_CODE_REQUIRED`. 10 wrong tries per 15 minutes per admin.
- Audit actions: `admin.2fa.enable`, `.disable`, `.recovery_codes.regenerate`, `.recovery_code.use`, `.reset`. Each emails the admin it's about: `email_deliveries.auditLogId` points at the audit entry (one-source CHECK in `safeguards.sql`).
- Already-issued access tokens stay valid until they expire (`ACCESS_TOKEN_TTL_SECONDS`, 15 minutes by default).
- Needs email set up (`EMAIL_DRIVER`); without it, forgot-password requests are logged as a warning and nothing is sent. With `EMAIL_DRIVER=log` the link appears in the server log (development only).

## Profile and email changes

- **Name and phone** `PATCH /auth/me {name?, phone?}` (phone `null` or `""` removes it). An owner's new name clears the listing cache, since listing pages and search cards show it. Admins: `PATCH /admin/auth/me {name}`, audited as `admin.name.change`.
- **Email** (`modules/auth/email-change.ts`), for owners/tenants under `/auth/email/*` and admins under `/admin/auth/email/*`:
  - `POST .../email/change {newEmail, currentPassword}` checks the password and that no other account in the same table (users, or admins) uses the address, saves an `email_change_requests` row and queues a confirmation email **to the new address**. Nothing changes yet; the account keeps signing in with the old email. `GET .../email/change` shows the waiting change (and whether email is set up); `DELETE` cancels it.
  - The link is `<app URL>/confirm-email#token=...` for the account's app (tenant, owner or admin). Tokens work like reset links: HMAC of the row id, only the SHA-256 stored, 30 minutes, single use, newest only, accepted only from their own app. Limits: one request a minute and 5 an hour per account (`429`).
  - `POST .../email/confirm {token}` (no session needed) applies it if the address is still free (`409` otherwise), emails a notice **to the old address**, voids password reset links, writes `user.email.change` (no admin: self-service) or `admin.email.change` to the audit log with `old → new`, and adds an in-app notice for owners/tenants. Sessions stay signed in.
  - Needs email set up: without a provider the request answers `503` and the apps turn the form off.

## Caching

`lib/cache.ts` keeps short-lived copies of hot reads so they skip the database. The database stays the source of truth.

| What | Where | TTL | Cleared when |
|---|---|---|---|
| Platform settings (repair credit cap default) | memory of each process | 60s | an admin saves settings (`PUT /admin/settings`) |
| Public search (`GET /listings`) and map pins (`GET /listings/map`), keyed by the filters and, for "homes I qualify for", the score used | Redis or memory | 30s | a listing is created, edited or changes status; a property is edited, deleted or its photos or credit cap change; an admin takes a listing down or restores it; a lease lets or ends; home ratings are revealed; platform settings change |
| Listing page (`GET /listings/:id`) as anyone but its owner sees it | Redis or memory | 60s | same as search |
| HomeTrust score (`GET /scores/me`, the owner's view of a tenant, admin view) | Redis or memory | 60s | the user's score is recomputed (every new or voided score event goes through it) |

- **Optional:** if Redis is down or unreachable, requests read the database (a warning is logged once per outage); a cache problem never fails a request. With no `REDIS_URL` it uses memory, which is per process (fine for one Render instance; the worker's changes then reach the API within the TTL).
- **Never cached:** money, ledger, invoices, payments, anything private or viewer-specific. The owner of a listing always gets a fresh read, and consent checks (tenant score sharing, review visibility) run on every request before any cached data is used.
- **Debugging:** `GET /listings` and `GET /listings/:id` return `X-Cache: HIT` or `MISS`. `LOG_LEVEL=debug` logs every hit, miss and invalidation.
- **Adding a cache:** wrap the read in `cached(key, ttl, load, namespace)` and call `invalidateNamespace(namespace)` (or a helper like `invalidateListings()`) after every write that changes it.

## Rate limits

`lib/rate-limit.ts`. Counters are kept in Redis when `REDIS_URL` is set, so they are shared by every instance and survive the free plan's sleep. Without Redis they are kept in memory. If Redis is down, requests pass.

| Limit | Key | Allowed |
|---|---|---|
| Every request (not `/health`, `/webhooks`) | IP | 600 a minute |
| Sign-in, sign-up, password and email routes | IP | 30 in 15 min (admins: 10) |
| Failed sign-ins | account (app + email) | 10 in 15 min |
| New accounts | IP | 10 an hour |
| Session refresh | IP | 300 in 15 min |
| Upload links | user | 200 an hour |
| New draft leases | owner | 30 an hour |

Limits are by IP, so `trust proxy` (`app.ts`) must match the proxies in front of the server, or every user would share one IP.

## Logging

The API, the worker and scripts log structured JSON with [pino](https://getpino.io) (`lib/logger.ts`), one object per line on stdout, which Render shows in its Logs tab and log platforms (Grafana Loki, Better Stack, Datadog) can ingest as is.

- **One line per request** (`middleware/request-logger.ts`, pino-http): method, path (query string dropped), status, duration, client IP and user agent. 4xx logs as `warn`, 5xx as `error` with the stack. `/health` is not logged.
- **Request IDs:** every request gets a `reqId`. An incoming `X-Request-Id` header is reused if it looks safe (letters, digits, `._:-`, up to 128 chars), otherwise a UUID is generated. It is returned in the `X-Request-Id` response header (readable by the frontends through CORS), so a user-reported error can be found in the logs.
- **In handlers,** log with `req.log.info({ ... }, "message")` so the line carries the `reqId`. Elsewhere import `logger` from `lib/logger`. Pass errors as `{ err }` to get the type, message and stack.
- **Redaction:** auth and cookie headers, `Set-Cookie`, the Razorpay signature header, and any field named like a password, token, secret, signature, PAN, Aadhaar, phone, OTP, bank account number or UPI ID (up to three levels deep), plus secret env var names, are written as `[redacted]`. Add new sensitive field names to `SENSITIVE_KEYS` in `lib/logger.ts`.
- **Development** output is pretty-printed by `pino-pretty` (a devDependency). Production never loads it.

## API at a glance

Every request from a frontend carries `X-HomeLedger-App: tenant | owner | admin`. It decides which kind of account may sign in and which refresh cookie is used, and it forces a CORS preflight, which protects the cookie routes from CSRF.

| Prefix | What |
|---|---|
| `/auth` | Register, login, refresh, logout, `me` for owners and tenants. Short-lived JWT access token plus a rotating, hashed refresh token in an httpOnly cookie; reuse of an old refresh token revokes the session family. Passwords: `POST /auth/password/forgot` (always 202, same answer for any email), `/password/reset` (one-time emailed link, 30 minutes, signs out everywhere) and `/password/change` (signed in, needs the current password, signs out other sessions). See [Passwords](#passwords). |
| `/properties` | Owner's properties; photo upload URLs, confirm, reorder, delete |
| `/listings` | Public search, map pins (`/map`, filter by `north`/`south`/`east`/`west`) and listing pages; owner's own listings (`/mine`), create, edit, status changes; tenant enquiries and reports on a listing |
| `/enquiries` | Tenant's sent enquiries, owner's received enquiries, status updates |
| `/saved-searches` | Tenant's saved searches |
| `/leases` | Draft, edit, send, withdraw, cancel (owner); accept, decline (tenant); notice and end |
| `/invoices` | Phase 2. Tenant's and owner's invoices (filters: open, overdue, paid, void), owner summary, online checkout (tenant), record a payment made outside the app (tenant reports, owner records), void (owner) |
| `/payments` | Phase 2. Verify a Razorpay Checkout signature (tenant), mock checkout (mock gateway only), confirm or reject a tenant-reported payment (owner) |
| `/payout-account` | Phase 2. Owner's bank account for online rent (Razorpay Route linked account) |
| `/leases/:id/statement` | Phase 2. Line-by-line what the tenant owes on a lease, with running balance |
| `/webhooks/razorpay` | Phase 2. Signed Razorpay webhooks: `payment.captured`, `payment.failed`, `transfer.processed`, `transfer.failed`. Raw body, deduplicated by event id |
| `/admin` | Admin console API: its own auth (`/admin/auth/*`, cookie `hl_rt_admin`), stats, users, listings and reports (takedown, restore, dismiss), admin team, audit log, and (stage 2) payments, ledger, payout accounts, refunds, billing runs. Every action is checked against the admin's role. |
| `/reviews`, `/users/:id/reviews`, `/users/:id/trust` | Phase 5. Two-way, double-blind ratings after a tenancy or a repair; reporting a review; public rating summary and verification badges |
| `/kyc`, `/references/:token` | Phase 5. Upload ID, income and ownership documents to private storage (manual admin review); tenant references confirm through a public link |
| `/leases/:id/agreement`, `/receipts`, `/reports/income` | Phase 5. Rental agreement PDF, monthly rent receipts and the annual HRA statement (tenant), owner income statement for a financial year as JSON, CSV or PDF |
| `/uploads` | Local storage driver only: stands in for presigned S3 URLs |
| `/health` | Liveness check |

All money is integer **paise**. Sale prices use BigInt.

## Structure

```
prisma/
  schema.prisma        models: User, RefreshToken, Property, PropertyPhoto, Listing, Enquiry, SavedSearch,
                       Lease, ListingReport, Admin, AdminSession, AdminAuditLog,
                       RentInvoice, Payment, PayoutAccount, LedgerTransaction, LedgerEntry, GatewayEvent
  safeguards.sql       rules db push can't create: partial unique indexes, CHECKs, append-only/last-super-admin
                       triggers, and the ledger's append-only and must-balance triggers (npm run db:safeguards)
  seed.ts              demo data
src/
  server.ts            starts the HTTP server
  worker.ts            BullMQ worker: daily billing
  app.ts               Express app: helmet, CORS, JSON, cookies, routers, error handler
  config.ts            environment validation
  contracts/           Zod schemas, enums, DTO types, money helpers (source of truth for the frontends)
  lib/                 prisma client, tokens, storage drivers, serialisation, HTTP errors
  middleware/          auth (requireRole) and error handling
  jobs/                BullMQ queue and Redis connection
  modules/             one folder per area: auth, properties, listings, enquiries, saved-searches, leases, admin, uploads,
                       billing (schedule, service, gateway drivers, routes, webhooks)
test/                  Vitest tests (auth, listings, leases, admin, rent schedule, billing and payments)
```

## Database safeguards

`prisma/safeguards.sql` holds the rules the database enforces itself, so they hold even if app code is bypassed or two requests race:

- **Append-only:** `ledger_transactions`, `ledger_entries`, `admin_audit_log`, `ticket_events`, `dispute_events`; `score_events` can only be voided, once.
- **Ledger balance:** every ledger transaction's entries sum to zero (deferred trigger, checked at commit).
- **Admins:** there is always at least one active super admin.
- **One at a time (partial unique indexes):** one open lease per property, one live listing per property and kind, one unfinished checkout per invoice, one claim per repair bill, one open dispute per subject, one open appeal per score event, one rating per rater per lease or ticket, one live KYC document per type and per file.
- **Ranges (CHECKs):** repair credits and approved amounts within the bill, repair credit caps and late fee caps 0-100%, HomeTrust score 300-900, score event weights, ratings 1-5, KYC last-4 and PAN format.

`prisma db push` doesn't create these, but it leaves them alone once they exist. Apply them after every `db push`, on every database (local, test, staging, production). The script runs the whole file in one transaction and is safe to run again; if a rule can't be applied (say existing rows break a CHECK), it changes nothing and prints the error.

```bash
npm run db:push                         # local: db push + safeguards
npm run db:safeguards                   # safeguards only
```

Both scripts read `DATABASE_URL` from the environment, or from `.env` when there is one (real environment variables win, so Render's settings are used there).

**On Render (free plan, no pre-deploy command):** set the web service's **Start Command** (Settings, Build & Deploy) to

```bash
npm run db:prepush:start && npx prisma db push && npm run db:safeguards:start && npm start
```

so every deploy and restart runs `prisma/pre-push.sql` (steps `db push` needs first, such as creating a unique index on data already known to fit, so it doesn't stop on a data-loss warning), syncs the schema, applies the safeguards, then starts the API. Both steps are quick and change nothing when the database is already up to date. If `db push` would lose data, or a safeguard can't be applied, the command stops before `npm start`: the deploy fails and the previous version keeps running, and the reason is in the Logs tab.

**On a paid plan:** put `npm run db:prepush:start && npx prisma db push && npm run db:safeguards:start` in the **Pre-Deploy Command** instead and keep the Start Command as `npm start`.

Either way it runs after the build, so `dist/scripts/db-safeguards.js` exists, and the script only needs `pg` (a regular dependency). To run it by hand from your machine against Render's database, use its **External Database URL**:

```bash
DATABASE_URL="postgresql://...render.com/homeledger" npx prisma db push
DATABASE_URL="postgresql://...render.com/homeledger" npm run db:safeguards
```

Check it worked: `psql "$DATABASE_URL" -c "select tgname from pg_trigger where not tgisinternal"` lists 8 triggers.

## Contracts

`src/contracts/` is shared with the frontends. After changing it, run `../scripts/sync-contracts.sh` from the repo root to copy it into `tenant/`, `owner/` and `admin/`.

## Tests

```bash
createdb homeledger_test      # once
npm test
```

Tests run `prisma db push` and then apply `prisma/safeguards.sql` against `homeledger_test` and truncate tables between runs (they never reset the database). They use the mock gateway and don't need Redis. Caching is off in tests except in `test/cache.test.ts`, which also runs against a real Redis when `TEST_REDIS_URL` is set (e.g. `TEST_REDIS_URL=redis://localhost:6379 npm test`).

## Payments (Phase 2)

How the money works, the ledger accounts and the Razorpay setup are in [docs/phase2.md](../docs/phase2.md).

## Phase 5: reviews, KYC, documents, reports

- Schema: run `npm run db:push` (the review and KYC partial indexes and checks are in `prisma/safeguards.sql`).
- Reviews open when a lease ends (30 days) or a repair is confirmed (14 days). Each side's review stays sealed until both have rated or the window closes. Stars are public; comments are shown only to the person rated and to people in an active enquiry or lease with them. Admins can hide a comment (`/admin/reviews`); the stars still count.
- KYC is a manual admin queue (`/admin/kyc`, permissions `kyc.read` / `kyc.manage`). Files live under `kyc/<userId>/` in private storage and open through 5-minute signed links. Aadhaar is stored as the last 4 digits only. `modules/kyc/provider.ts` is the hook for a future DigiLocker or Aadhaar e-KYC provider (`KYC_PROVIDER`); it uses the same decision path as admins.
- PDFs are made with pdfkit (agreement on lease acceptance, receipts and statements on request). Admin reports write CSVs under `reports/`; schedules run from the worker (`REPORT_CRON`). Email delivery of schedules and reference requests is not wired yet.
- Worker adds `trust-daily` (`TRUST_CRON`: expire KYC documents, reveal reviews whose window closed) and `report-schedule` (`REPORT_CRON`).

## Scheduled jobs without a worker

The daily jobs (billing: invoices, late fees, rent reminders, ending leases; trust: review reveal, KYC expiry; HomeTrust refresh; ticket response times; scheduled admin reports) normally run in `npm run worker` on BullMQ schedules. On a host with no worker process (Render's free plan), the GitHub Actions workflow `.github/workflows/scheduled-jobs.yml` calls the API instead:

- `POST /cron/<task>` with `Authorization: Bearer $CRON_SECRET`. Tasks: `daily-billing`, `trust-daily`, `score-nightly`, `ticket-sla`, `report-schedule`, `send-emails` (defined once in `jobs/tasks.ts`, shared with the worker).
- 00:30 IST: billing, trust, HomeTrust, emails; 06:30 IST: the same again as a backstop; hourly at :05: ticket response times and admin reports. Run any task by hand from the Actions tab (Scheduled jobs, Run workflow).
- The workflow first polls `/health` so a sleeping instance can wake up, then runs each task in the request and fails if one fails.
- Every task is idempotent, so a repeated, overlapping (409) or late run does no harm, and a missed day is caught up by the next billing run (it issues every invoice due up to today).

Setup: set `CRON_SECRET` on the server, and repository secrets `CRON_API_URL` (public API URL) and `CRON_SECRET` (same value). Once a real worker runs, unset `CRON_SECRET` and delete the workflow; nothing else changes.
