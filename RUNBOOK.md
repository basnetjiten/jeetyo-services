# Jeetyo Operations Runbook

For whoever is on call or running admin operations. Every admin action below is available in the admin API (`/v1/admin/*`, see API_CONTRACT.md) and is written to `audit_logs`. **Never edit balances or ledger rows by hand in SQL.** The ledger is append-only (a trigger blocks edits). Use the admin endpoints, which write proper ledger entries.

Times are Nepal time (NPT, UTC+05:45).

---

## 0. Daily checklist (10 minutes)

1. `GET /health`: must be `200` with all checks `ok`.
2. **Alerts:** read the ops-alerts webhook channel. Or run in the Supabase SQL editor: `select jsonb_pretty(rpc_ops_alerts());`
3. **Withdrawal queue:** `GET /v1/admin/withdrawals?status=requested` and `?status=under_review`. Target: everything handled within 1 business day.
4. **Store queue:** `GET /v1/admin/store/orders`, which lists pending orders oldest first. Target: under 24 hours.
5. **KYC queue:** `GET /v1/admin/kyc/queue`.
6. **Fraud flags:** `GET /v1/admin/fraud-flags?resolved=false`.
7. **Dead letters:** `select status, count(*) from postback_dead_letters group by 1;`. Any `abandoned` row needs a look (§6).

## 1. Scheduled jobs (apps/cron)

| Job | When | What it does |
|---|---|---|
| push-dispatch | every minute | sends queued push notifications |
| postback-dlq-replay | every 5 min | replays failed postbacks (backoff, max 6 tries) |
| leaderboard-hourly | :05 every hour | recalculates scores, then rolls over expired boards |
| ops-alerts | :10 every hour | evaluates alerts and posts to `ALERT_WEBHOOK_URL` |
| expire-stale-sessions | :15 every hour | closes abandoned game sessions |
| daily-engagement-maintenance | 00:00 | expires missions and resets daily missions |
| leaderboard-rollover | 00:00 | closes boards, pays prizes, opens the next boards |
| account-deletions | 02:00 | runs deletions whose 7-day grace has ended |
| data-retention | 03:00 | deletes logs older than 90 days, stale rate limits, old dead letters |
| checkin-reminder / streak-warning | 18:00 / 20:00 | push reminders |

If the cron app was down, restart it. Every job is idempotent and catches up on its next run (leaderboard prizes cannot be paid twice).

## 2. Processing withdrawals

The status flow is `requested` → (`under_review`) → `approved` → `processing` → `paid`. A withdrawal can also end as `rejected`, `cancelled` or `failed`. Coins are **locked** when requested and **settled** on `paid`; rejected, cancelled and failed withdrawals unlock them automatically.

1. **Review.** Open `GET /v1/admin/withdrawals/:id`. It shows the status timeline and the user's *current* fraud score and reasons.
   - Score 70 or more is auto-moved to `under_review`; score 90 or more is auto-rejected at request time.
   - Red flags: `multi_account` (shared device or payout account), `emulator`/`root`, `velocity`, `chargeback`, a new account plus a large tier.
2. **Decide.**
   - Approve: `POST withdrawals/:id/action {action:"approve"}`.
   - Reject: `{action:"reject", reason}`. The reason is shown to the user, so be factual.
3. **Pay in a batch** (manual until the eSewa/Khalti APIs are connected):
   1. `POST /v1/admin/payout-batches {method:"esewa"}` moves approved withdrawals to `processing` and returns a CSV. Bank numbers are decrypted only inside this CSV, so treat it as sensitive and delete it after use.
   2. Pay each line in the eSewa, Khalti or bank portal.
   3. `POST payout-batches/:id/mark-paid {tx_reference}` with the portal's batch or transaction reference.
   4. For any line the portal rejected: `POST withdrawals/:id/action {action:"mark_failed", reason}` unlocks the coins and notifies the user.
4. **A user says "not received".** Check `tx_reference` and `paid_at`, then search the portal for the reference. Never re-pay without confirming the first payment failed.

## 3. Handling fraud

- **Find it:** fraud flags, the `fraud_flags_today` alert, the withdrawal review queue, leaderboard winners (users with fraud 70+ are already unranked).
- **Investigate:** `GET /v1/admin/users/:id/fraud-score` gives the signals. Then look at shared devices: `select user_id from user_devices where device_id_hash in (select device_id_hash from user_devices where user_id = '<id>');`
- **Act** (escalating):
  1. Resolve the flag as a false positive: `POST fraud-flags/:id/resolve`.
  2. Reject pending withdrawals with a reason.
  3. `POST users/:id/suspend`, which blocks earning and withdrawals.
  4. `POST users/:id/ban` for confirmed abuse.
  5. To claw back coins earned fraudulently: `POST users/:id/adjust-balance` with a negative amount and a reason. Partner reversals (chargebacks) arrive automatically through postbacks.
- **Tune:** thresholds live in `app_config.fraud_config` (weights, review at 70, reject at 90). Change them in SQL; there is no deploy. Note who changed what in the ticket.

## 4. Store orders

1. Pending queue: `GET /v1/admin/store/orders`.
2. Optionally `{action:"process"}` while you buy the item at the vendor (Codashop, UniPin or SEAGM).
3. Success: `{action:"fulfill", fulfillment_ref:"<vendor tx id or voucher code>"}`. The user sees the reference.
4. Cannot deliver: `{action:"fail", reason}` refunds the coins automatically.
5. Delivered but wrong, for example a wrong ID entered by us: `{action:"refund", reason}`.

## 5. Account deletion requests

- **Self-service:** the user requests in the app. They get a 7-day grace period and can cancel; the 02:00 job then deletes the account.
- **By email or regulator (erasure request):** first verify identity from the account email. Then `POST /v1/admin/users/:id/delete` deletes immediately.
- **Subject access request:** `GET /v1/admin/users/:id/data-export`. Send it encrypted.
- **Blocked by an approved or processing withdrawal:** finish or fail the payout first. The nightly job retries automatically.
- **What deletion does:**
  - **Profile:** anonymized (email becomes `deleted+<id>@deleted.jeetyo.invalid`).
  - **Removed:** KYC rows and ID images, devices, push tokens, sessions, notifications.
  - **Withdrawals:** account snapshots are stripped.
  - **Wallet:** zeroed with an `account_closure` ledger entry.
  - **Ledger:** kept, anonymized, for tax.
- **Pending migration:** deletion needs `20261130160000_sprint9_data_retention_and_account_deletion.sql` applied (MANUAL_SETUP §5e).

## 6. Postback incidents

- **Postback failure rate alert (above 5%):**
  1. `select rejection_reason, count(*) from postback_events where created_at > now() - interval '1 hour' group by 1 order by 2 desc;`
  2. If the cause is `INVALID_SIGNATURE` for one provider, the secret was probably rotated (§7) or the provider changed its formula.
  3. If the cause is `RATE_LIMITED`, raise the provider's `config.rate_limit` only if the traffic is legitimate.
- **Dead letters:**
  - `pending`/`retrying` resolve on their own.
  - For `abandoned`: `select id, function_name, provider_code, error, last_response from postback_dead_letters where status = 'abandoned';`
  - Fix the cause, then requeue: `update postback_dead_letters set status = 'pending', attempts = 0, next_retry_at = now() where id = '<id>';`
  - Replays are safe: crediting is idempotent per provider transaction.
- **Missing conversion** (a user says they completed an offer): search `postback_events` by `provider_tx_id` or `user_id`. If there is no row, the provider never sent it; ask the provider to resend. Do not credit by hand.

## 7. Rotating secrets

| Secret | Where | How to rotate |
|---|---|---|
| Provider postback secrets | Supabase Vault (`provider_secret:<code>`) | Admin API or SQL: `update providers set secret_key = '<new>' where code = '<code>';`. A trigger moves it into Vault and blanks the column. Edge Functions cache secrets for up to 5 min. Coordinate the switch time with the provider. |
| `SUPABASE_SERVICE_ROLE_KEY` | API / cron / CI env, Edge Functions (automatic) | Dashboard → Settings → API → roll keys. Then update the API, cron and GitHub secrets and redeploy. |
| `JWT_ACCESS_TOKEN_SECRET` / `JWT_REFRESH_TOKEN_SECRET` | API env | Change and redeploy. **Every user is signed out.** Do it off-peak. |
| `KYC_ENCRYPTION_KEY` | API env | **Do not simply replace it.** Existing ciphertexts need the old key. A re-encryption job (decrypt with old, encrypt with new) must run first; contact the backend dev. |
| `KYC_HASH_KEY` | API env | Changing it breaks duplicate-payout-account detection for existing rows. Avoid. |
| `BACKUP_ENCRYPTION_KEY` | GitHub secret + password manager | New backups use the new key. **Keep old keys** until every backup made with them has expired (30 days). |
| FCM service account | API / cron env | Create a new key in Google Cloud, deploy it, then delete the old key. |
| SMS / eSewa / Khalti credentials | API env | Vendor portal → regenerate → deploy. |

After any rotation: check `/health`, send a test postback (`POST /v1/admin/providers/:id/test-postback`), and watch errors for an hour.

## 8. Backups & restore

- **Managed:** Supabase daily backups (Pro plan) plus **point-in-time recovery** (add-on; must be enabled, see MANUAL_SETUP §5e).
- **Ours:** `.github/workflows/db-backup.yml` runs at 02:15 NPT. It writes an encrypted `pg_dump` to the private `db-backups` bucket and keeps 30 days.

**Restore drill. Do it once before launch, then quarterly.**
1. Pick the time to restore to. For PITR: Dashboard → Database → Backups → Point in time → choose a timestamp just before the incident. This **replaces** the database, so prefer restoring into a new project first.
2. From our own dump:
   ```bash
   # download from Storage (Dashboard → Storage → db-backups) then:
   openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_ENCRYPTION_KEY \
     -in jeetyo-<stamp>.dump.enc -out jeetyo.dump
   pg_restore --clean --if-exists --no-owner --no-privileges -d "$TARGET_DATABASE_URL" jeetyo.dump
   ```
3. Verify:
   - `select count(*) from ledger_entries;` is close to production.
   - The ledger reconciliation query in §9 returns no rows.
   - `GET /health` against the restored project.
4. Point the API at the restored project only after verifying. Re-deploy the Edge Functions there.

## 9. Ledger reconciliation (weekly)

```sql
-- Wallets whose cached balance disagrees with the latest ledger row
select w.user_id, w.balance_cached, l.balance_after
from wallets w
join lateral (select balance_after from ledger_entries where user_id = w.user_id order by created_at desc, id desc limit 1) l on true
where w.balance_cached <> l.balance_after;
```
Expected: no rows. If any appear, freeze the user's withdrawals and escalate. Do not "fix" the wallet by hand.

## 10. Incident basics

1. Acknowledge the alert and note the start time.
2. Is the problem money-related (withdrawals, credits)? If yes: `update feature_flags set enabled = false where key = 'withdrawals_enabled';` (or `offerwall_enabled`, `store_enabled`). For a full stop: `maintenance_mode = true`.
3. Look at `/health`, `edge_function_logs` (`where level='error' order by created_at desc`), the API logs, and the Supabase dashboard (Database → Reports, API → Logs).
4. Fix, re-enable the flags, and write a short postmortem.
