# Manual Setup

Things only a human can do: keys, accounts, console settings. Code, migrations and tests are kept up to date separately.

Status: `[ ]` to do · `[x]` done.

---

## 1. Push notifications (Firebase Cloud Messaging) — Sprint 5

Until this is set, notifications are still stored in-app, but push rows are marked `skipped` (`PUSH_NOT_CONFIGURED`).

- [ ] Create a **jeetyo** Firebase project (or use the existing one behind `jeetyo/firebase.json`).
- [ ] Firebase Console → Project settings → **Service accounts** → *Generate new private key*.
- [ ] Copy these values from the downloaded JSON into **`apps/api/.env`**, which the API and cron apps both read:
  ```env
  FIREBASE_PROJECT_ID=<project_id>
  FIREBASE_CLIENT_EMAIL=<client_email>
  FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
  ```
  Keep the `\n` escapes and the quotes.
- [ ] Do the same for staging and production secrets (CI, server env).
- [ ] **iOS:** upload an APNs Auth Key (.p8) under Firebase → Cloud Messaging → Apple app configuration.
- [ ] **Android:** nothing extra (FCM is built in).
- [ ] **Web push (optional):** generate a VAPID key pair in Firebase → Cloud Messaging → Web configuration.

Check it works: start the cron app (`npm run build:cron && npm run start:cron`). The log should say `Firebase Admin SDK initialized.`, not `Firebase credentials missing`.

## 2. Mobile app (Flutter) — Sprint 5

- [ ] Add `firebase_core` and `firebase_messaging` to `jeetyo/pubspec.yaml`. Then turn back on `PushNotificationService.initListeners()`, which is commented out in `jeetyo/lib/bootstrap.dart`.
- [ ] After login, and whenever the token refreshes, call `POST /v1/notifications/register` with `{ token, platform, device_id_hash }`.
- [ ] On logout, call `POST /v1/notifications/unregister` with `{ token }`.
- [ ] Onboarding with a referral code: either pass it at signup as user metadata `referred_by_code` (it's then applied automatically), or call `POST /v1/referrals/apply` with `{ code }`.
- [ ] Notification tap: route using `data.type` / `data.screen` (`checkin`, `offers`, `withdrawal_id`, `mission_id`, …).

## 3. Cron app deployment — Sprints 3 and 5

The scheduled jobs run in the NestJS cron app (`apps/cron`), not in pg_cron:

| Job | When (Asia/Kathmandu) |
|---|---|
| Expire missions, reset daily missions | 00:00 |
| Check-in reminder | 18:00 |
| Streak warning | 20:00 |
| Push dispatch | every minute |
| Idempotency key cleanup | hourly |

- [ ] Deploy the cron app as a separate process or container (`node dist/apps/cron/main`) with the same env as the API.
- [ ] Run **one** instance. Push dispatch is safe with more than one, but the daily jobs would run once per instance; their notifications are de-duplicated, though.

## 4. Supabase project

- [ ] Keep the Supabase MCP connection in **write mode** for the dev project (`.mcp.json` without `read_only=true`), so migrations can be applied as each sprint lands.
- [ ] For staging and production, decide who applies migrations (CI with `supabase db push`, or a manual release step). Don't give an AI agent write access to production.
- [ ] Optional: add `SUPABASE_DB_URL` (Dashboard → Project Settings → Database → connection string) to a local `.env` if you'd rather use `supabase db push` / `supabase test db` from the CLI.

- [ ] **Redeploy the `postback` Edge Function**: the live version predates the Sprint 4 click-linking and mission-progress changes. The CLI needs your confirmation:
  ```bash
  npx supabase functions deploy postback --no-verify-jwt
  ```
- [ ] **Enable leaked-password protection** (Supabase advisor warning): Dashboard → Authentication → Providers → Email → *Prevent use of leaked passwords*.
- [ ] Supabase labels this project **production**. If it's really dev-only, consider a separate prod project before launch.

## 4b. Environments: Jeetyo Dev and Jeetyo Prod

| | Jeetyo Dev | Jeetyo Prod |
|---|---|---|
| Project ref | `eaqdfdeeyoqnprjjoksi` | _fill in_ |
| Used for | building and testing each sprint | real users |
| Mock data | yes (`supabase/seed.sql`, local only; already on Dev) | **none** |
| Who applies migrations | Claude, via MCP, as each sprint lands | you, at release time |
| Claude access | read/write | **none** (don't add prod to `.mcp.json`) |

**First-time Prod setup**

- [ ] Note the Prod project ref (Dashboard → Project Settings → General).
- [ ] Apply the schema. The CLI stays linked to Dev, so target Prod explicitly:
  ```bash
  npx supabase link --project-ref <prod-ref>
  npx supabase db push            # creates all tables/functions/config; no mock offers
  npx supabase functions deploy   # all Edge Functions (postback, me, device-register, ...)
  npx supabase link --project-ref eaqdfdeeyoqnprjjoksi   # switch back to Dev
  ```
- [ ] Prod env for the API and cron apps, set in your hosting secrets and never committed: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` (Prod → Project Settings → API), new `JWT_*` secrets, the Prod Firebase service account, and real email provider keys.
- [ ] Flutter: point the prod flavor at the Prod `SUPABASE_URL` and anon key.
- [ ] Prod Auth settings, which aren't copied by migrations: site URL / redirect URLs, Google OAuth client, email templates, **leaked-password protection on**.
- [ ] Prod storage: the `kyc-documents` bucket comes from `config.toml` locally; create it in Prod (private, 10 MiB, jpeg/png/webp/pdf).
- [ ] All providers start **disabled** in Prod. Set each real secret via `PUT /v1/admin/providers/:id`, run test-postback, then enable.

**Each release:** merge → `npx supabase link --project-ref <prod-ref>` → `npx supabase db push` → deploy changed functions → link back to Dev.

## 5. Offer providers — Sprint 4

- [ ] ⚠️ **AdMob (`admob`, `admob_ssv`) is disabled everywhere.** The SSV endpoint only checks that a signature is present, not that it's valid, so rewards could be forged. Claude will implement real Google ECDSA verification; don't enable it before that.

The mock providers (`cpx`, `timewall`, `monlix`, `pubscale`) are seeded **disabled**, with stub secrets.

- [ ] For each real provider: sign the publisher agreement, then set the real `secret_key`, `ip_allowlist` and `config.rev_share_bps` via `PUT /v1/admin/providers/:id`.
- [ ] In the provider dashboard, set the postback URL to the `postback` Edge Function. Make sure the provider echoes back `click_id` (or `cid` / `subid`) so conversions link to clicks.
- [ ] Enable a provider (`is_enabled: true`) only after a successful `POST /v1/admin/providers/:id/test-postback`.

## 5b. Withdrawals, KYC and fraud — Sprint 6

- [ ] **KYC encryption keys** in `apps/api/.env` (and in Prod secrets, with *different* values). Without them, saving a bank account or submitting KYC documents returns an error.
  ```bash
  echo "KYC_ENCRYPTION_KEY=$(openssl rand -base64 32)"
  echo "KYC_HASH_KEY=$(openssl rand -base64 32)"
  ```
  ⚠️ Back these up. Losing `KYC_ENCRYPTION_KEY` makes stored bank and document numbers unreadable, and changing `KYC_HASH_KEY` breaks the shared-payout-account fraud check.
- [ ] **SMS vendor for phone OTP** (Sparrow SMS / Aakash SMS / Twilio): pick one and get API credentials. Until then `SMS_PROVIDER=stub` sends nothing. Outside production the OTP comes back in the response as `debug_code`; in production it never does, so **phone verification is impossible in Prod until a vendor is wired**.
- [ ] **eSewa / Khalti disbursement API**: needs a merchant agreement and credentials. Until then payouts are manual:
  1. Admin: `POST /v1/admin/payout-batches {method}`. This moves approved withdrawals to processing and returns a CSV.
  2. Pay the CSV in the eSewa / Khalti / bank portal.
  3. Admin: `POST /v1/admin/payout-batches/:id/mark-paid {tx_reference}`, or `mark_failed` for each line the portal rejects (this unlocks the coins).
- [ ] **Prod storage bucket** `kyc-documents`: private, 10 MiB, jpeg/png/webp/pdf. It already exists on Dev.
- [ ] Review the **withdrawal tiers and fraud thresholds** (`app_config.withdrawal_config`, `app_config.fraud_config`) before launch. Defaults: 5,000 / 10,000 / 25,000 (+500 bonus) / 50,000 (+1,500 bonus) coins; one open request and one request per day; under review at a fraud score of 70, auto-rejected at 90.
- [ ] Mobile: the withdrawal API changed. Use `GET /v1/withdrawals/options` for tiers and blockers. `POST /v1/withdrawals` takes `{method, coins_amount}` (the payout account comes from KYC). KYC endpoints: `/v1/kyc/phone/send-otp`, `/phone/verify`, `/payout-accounts`, `/documents/presign`, `/submit`. The old `/v1/kyc/wallets` and `/v1/kyc/bank` endpoints are gone.

## 5c. PlayTime, games and video — Sprint 7

- [ ] **Deploy the 4 new Edge Functions to Dev** (the CLI needs your confirmation, so I couldn't do it), and redeploy `postback`, `device-register` and `fraud-score`, which got small type fixes:
  ```bash
  npx supabase functions deploy playtime-sync game-session-start game-session-end video-reward-callback postback device-register fraud-score --project-ref eaqdfdeeyoqnprjjoksi
  ```
  `video-reward-callback` has `verify_jwt = false` (it is a server-to-server postback); the other three require the user's JWT. This is already in `supabase/config.toml`.
- [ ] **Redeploy the cron app**: it has a new hourly job `expire-stale-sessions` (:15 past each hour), and the 00:00 NPT reset now also resets daily PlayTime and game missions.
- [ ] **PlayTime SDKs (GrowDeck / SpawnTap)**: stubbed. The app sends `source: "custom"` from its own `UsageStatsManager` tracker. When a contract is signed, send `source: "growdeck"|"spawntap"`; no server change is needed.
- [ ] **Gamezop**: stubbed. Add games with `POST /v1/admin/games` (Gamezop `external_game_id` + `game_url`); the app opens `game_url` in a WebView.
- [ ] **Video providers (Hideout.tv / PixelPoint)**: seeded **disabled** with stub secrets. To go live, set `providers.secret_key`, optionally `ip_allowlist`, set `is_enabled = true`, and give the provider this callback URL:
  `https://<project>.supabase.co/functions/v1/video-reward-callback?provider=hideout&session_id={SESSION}&user_id={USER}&reward={COINS}&videos={COUNT}&signature={HMAC}`
  The signature is `HMAC-SHA256(secret, "session_id:user_id:reward")` (stub format). Replace it with the vendor's real formula in `supabase/functions/_shared/providers.ts` once you have their docs.
- [ ] **Review the seeded PlayTime apps** (`com.supercell.clashofclans`, `com.king.candycrushsaga`, `com.dts.freefireth`, 1 coin/min). They are placeholders: replace them with your partner apps through `/v1/admin/playtime-config`.
- [ ] **Mobile (Android only for PlayTime)**:
  - Ask for `PACKAGE_USAGE_STATS` (Settings → Usage access).
  - `POST /functions/v1/playtime-sync` with `{source, device: {device_id_hash, platform, is_emulator, is_rooted}, sessions: [{package_name, minutes, started_at, ended_at, interaction_count, idle_minutes}]}`. Send at most 50 sessions per call, 30 calls per hour.
  - Show the reasons from `sessions_rejected` to the user.
  - **iOS**: hide PlayTime and show games and video only; the server rejects iOS PlayTime with `platform_not_supported`.
  - Games: `GET /v1/games` → `POST /functions/v1/game-session-start {game_id}` → `POST /functions/v1/game-session-end {session_id, duration_seconds, ad_impressions}`.
  - History: `GET /v1/playtime/summary`, `/v1/playtime/sessions`, `/v1/games/sessions`, `/v1/videos/sessions`.

## 5d. Store, leaderboards and quests — Sprint 8

- [ ] **Deploy the 3 new Edge Functions** (and the Sprint 7 ones from 5c if you haven't yet):
  ```bash
  npx supabase functions deploy store-order store-admin quest-claim --project-ref eaqdfdeeyoqnprjjoksi
  ```
- [ ] **Redeploy the cron app.** Two new jobs: `leaderboard-hourly` at :05 recalculates scores, and `leaderboard-rollover` at 00:00 NPT closes the daily board (Mondays: weekly too; the 1st: monthly too), pays prizes and opens the next boards.
- [ ] **Top-up fulfilment is manual.** No vendor API is wired. The admin works the queue:
  1. `GET /v1/admin/store/orders` lists pending orders, oldest first.
  2. Buy the top-up at the vendor.
  3. `POST /v1/admin/store/orders/:id/action`:
     - `{action:"fulfill", fulfillment_ref}`: the vendor tx id, or the voucher code. The user sees it.
     - `{action:"fail"|"refund", reason}`: the coins go back to the user automatically.

  `POST /functions/v1/store-admin` does the same thing. Vendors to evaluate: **Codashop, UniPin, SEAGM**, or direct publisher APIs (Garena, Tencent/Level Infinite, Moonton). Once one is chosen, an adapter can call it from the `process` step.
- [ ] **Review the seeded store items and prices.** Free Fire, PUBG, MLBB, NTC/Ncell Rs 100 and Daraz Rs 500 are seeded at 100 coins = NPR 1, the same rate as withdrawals. Make sure the store margin is what you want.
- [ ] **Review the leaderboard prize budget** in `app_config.leaderboard_templates`. Defaults:
  - daily: 500 / 250 / 100 coins (ranks 1 / 2–3 / 4–10)
  - weekly: 3,000 / 1,500 / 500
  - monthly referrals: 10,000 / 3,000 (ranks 1 / 2–5)

  That is up to ~1,450 coins a day, ~7,500 a week and ~22,000 a month. Users with a fraud score of 70 or more still get a score but are never ranked or paid.
- [ ] **Mobile:**
  - Store: `GET /v1/store/items` (render the form from `required_fields`, with the `label_en`/`label_ne` labels and `pattern`), then `POST /functions/v1/store-order {item_id, quantity, fields}` with an `Idempotency-Key` header, then `GET /v1/store/orders`.
  - Leaderboards: `GET /v1/leaderboards`, then `GET /v1/leaderboards/:id` (top players by first name, plus `me`).
  - Quests: `GET /v1/quests` (per-step progress), then `POST /functions/v1/quest-claim {quest_id}`.

## 5e. Hardening & launch — Sprint 9 (launch gate)

**Must do before launch:**
- [ ] **Apply the pending migration.** The agent may not run `DELETE` statements, so you apply this one:
  ```bash
  npx supabase link --project-ref eaqdfdeeyoqnprjjoksi   # if not linked
  npx supabase db push --remote                           # applies 20261130160000_sprint9_data_retention_and_account_deletion.sql
  ```
  Until it's applied, the `data-retention` and `account-deletions` jobs and `POST /v1/account-delete-confirm` return errors.
- [ ] **Put the real Dev service-role key in `apps/api/.env`.** The current value is a placeholder, so neither the API nor the stress test can reach Dev. Then run:
  ```bash
  node scripts/security/idempotency-stress.mjs   # must print ALL PASSED
  ```
- [ ] **Redeploy every Edge Function.** Provider secrets now come from **Vault**, and the old deployed `postback` / `ad-reward-callback` read the column that is now empty, so they reject everything until redeployed (no live impact: all providers are disabled):
  ```bash
  npx supabase functions deploy --project-ref eaqdfdeeyoqnprjjoksi   # deploys all functions
  ```
- [ ] **Redeploy the API and cron app.** New: compliance and legal endpoints, deep `/health`, the app_config cache, and the cron jobs (DLQ replay, alerts, retention, scheduled deletions). Optional env var: `ALERT_WEBHOOK_URL` (a Slack, Discord or BetterStack incoming webhook).
- [ ] **Backups & PITR (Prod).**
  1. Supabase **Pro plan** (daily backups) plus the **Point-in-Time Recovery** add-on: Dashboard → Database → Backups.
  2. GitHub secrets for `.github/workflows/db-backup.yml`: `PROD_DATABASE_URL` (Dashboard → Connect → Session pooler), `PROD_SUPABASE_URL`, `PROD_SUPABASE_SERVICE_ROLE_KEY`, and `BACKUP_ENCRYPTION_KEY` (`openssl rand -base64 48`; keep a copy in a password manager, because restores need it).
  3. Do one **restore drill** (RUNBOOK §8).
- [ ] **Load test on staging (launch gate: p95 < 500 ms, unexpected errors < 1 %).**
  1. `brew install k6`.
  2. Deploy the API to a staging host pointed at a **staging** Supabase project, not Prod.
  3. `node loadtest/seed-loadtest-users.mjs`.
  4. `k6 run -e BASE_URL=… loadtest/k6-launch.js`.
  5. `node loadtest/seed-loadtest-users.mjs --restore`.
  If it fails, the usual fixes are a bigger Supabase compute size or more API instances.
- [ ] **Uptime monitoring** (BetterStack or UptimeRobot, free tier is fine):
  - `GET /health/live` every 1 min (process up).
  - `GET /health` every 3 min. Expect HTTP 200 and the keyword `"ok"`; it returns 503 if the database, auth or storage is down.
  - Alert channel: phone plus Slack or email.
- [ ] **Legal review.** `/v1/legal/privacy` and `/v1/legal/terms` are **drafts** that match what the system actually does. Have a Nepal-licensed lawyer review them (Individual Privacy Act 2075, Electronic Transactions Act, Consumer Protection Act, NRB rules on "coins" vs e-money) and a translator check the Nepali. Real contact emails go in `app_config.legal` and `legal-content.ts`.
- [ ] **Google Play Data safety:** link the privacy policy URL. Play also requires a **web** account-deletion link: host a simple page explaining in-app deletion and the support-email route.
- [ ] **Scan the mobile app for secrets:**
  ```bash
  node scripts/security/scan-client-secrets.mjs ../jeetyo
  unzip -q app-release.apk -d /tmp/apk && node scripts/security/scan-client-secrets.mjs /tmp/apk
  ```
  The app must contain only the anon/publishable key.
- [ ] **"No Firebase" decision:** push notifications use FCM, which on Android is effectively unavoidable. Confirm FCM-for-push-only is acceptable (VENDOR_INTEGRATION.md → Push).

**Good to have:**
- [ ] Supabase Dashboard → Reports: watch DB CPU, connections and API p95 during the first week.
- [ ] Turn on leaked-password protection (Auth settings), if not done.
- [ ] Choose compute size for Prod (Small or Medium to start). Connection pooling needs no change: the API and Edge Functions use the HTTP data API (PostgREST), not direct Postgres connections. If you ever add a direct-connection worker, use the Supavisor **transaction** pooler (port 6543).

## 6. Existing env variables to review

These already exist in `apps/api/.env` and should be checked per environment:

- [ ] `JWT_ACCESS_TOKEN_SECRET`, `JWT_REFRESH_TOKEN_SECRET`: strong random values, different per environment.
- [ ] `EMAIL_PROVIDER` plus its key (`RESEND_API_KEY` / `POSTMARK_SERVER_TOKEN` / `SMTP_*`).
- [ ] `GOOGLE_CLIENT_ID` for Google sign-in.
- [ ] `SPIN_DAILY_LIMIT` is only a fallback now. The real limit is `app_config.spin_rules.daily_limit` (3).

## 7. Business settings (change in `app_config`, not code)

| Key | Current | Meaning |
|---|---|---|
| `referral_config.commission_pct` | 5 | % of each referee credit paid to the referrer |
| `referral_config.referee_bonus_coins` | 250 | Signup bonus for the referee |
| `referral_config.qualification_threshold_coins` | 500 | Referee earnings needed before commission starts |
| `spin_rules.daily_limit` | 3 | Spins per day |
| `ad_config` | 5 coins, 10/hour, 50/day | Rewarded ad limits |
| `playtime_rules` | 480 min/day, 5-min gap per app, 48h max age, 50 per sync | PlayTime anti-fraud (per-app rate and cap live in `playtime_config`) |
| `game_rules` | 2 coins/min, 30–3600 s, 300 coins/day, 60 sessions/day | Game session crediting |
| `video_rules.daily_coin_cap` | 500 | Video coins per day |
| `store_config` | 10 orders/day, blocked at fraud ≥ 90 | Store limits |
| `leaderboard_config` | unranked at fraud ≥ 70, top 100 shown | Leaderboard eligibility |
| `ops_config` | 90-day logs, alert thresholds, user revenue share 0.5 | Retention + alerts |
| `account_deletion.grace_days` | 7 | Deletion grace period |
| `economy.coins_per_npr` | 100 | Coin rate (display; payouts use withdrawal tiers) |
| `leaderboard_templates` | daily/weekly coins, monthly referrals, all-time | Recurring boards + prize pools |

---

_Add new items here with each sprint._
