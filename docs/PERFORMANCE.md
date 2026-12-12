# Performance review — Sprint 9

## Index audit (EXPLAIN on Dev, 2026-11-30)

Dev holds very little data, so the planner was forced off sequential scans (`enable_seqscan = off`) to prove each hot query **can** use an index at production scale.

| Query (hot path) | Plan |
|---|---|
| wallet by user | Index Scan `wallets_pkey` |
| ledger by user, newest first | Index Scan `idx_ledger_entries_user_created_desc` |
| withdrawal queue by status, oldest first | Index Scan `idx_withdrawals_status_requested` *(added)* |
| open withdrawals of a user | Index Scan `idx_withdrawals_user_status` |
| unread notifications | Index Scan `idx_notifications_user_created` |
| today's check-in / spins | Index Scan `idx_checkin_claims_v2_user_date` / `idx_spin_claims_v2_user_created` *(added)* |
| offer click by click_id | Index Scan `idx_offer_clicks_click_id` |
| postback idempotency lookup | Index Scan unique `(provider_code, provider_tx_id)` |
| rate-limit window | Index Only Scan `idx_rate_limits_user_action_window` |
| leaderboard coins_earned (all credits in a window) | Index Scan `idx_ledger_credit_created` *(added, partial)* |
| PlayTime caps | Index Scan on `playtime_sessions` (user, date) |
| store fulfilment queue | Index Scan `idx_store_orders_status_requested` |
| push dispatch | Index Scan `idx_notification_queue_due` |
| DLQ replay | Index Scan `idx_postback_dlq_due` *(added)* |
| log retention | Bitmap Index Scan `idx_edge_function_logs_created` |

Also added in Sprint 9:
- `referrals(qualified_at)`, `playtime_sessions(started_at) WHERE validated`, `offer_clicks(user_id, converted_at) WHERE converted`, `user_streaks(last_checkin_date)`, `postback_events(created_at, status)`, `fraud_flags(created_at)`, `users(deletion_requested_at) WHERE pending_deletion`.
- The 4 foreign keys the advisor reported as unindexed.

Re-run on staging after the load test: `EXPLAIN (ANALYZE, BUFFERS)` for anything showing in Dashboard → Query Performance (pg_stat_statements is enabled).

## Caching

- **API:** `app_config` is cached in-process for 5 min with single-flight loading (`libs/data-access/src/config/app-config.cache.ts`). `GET /v1/config` now returns an allowlist only.
- **Edge Functions:** `app_config` reads and Vault provider secrets are cached per isolate for 5 min (`_shared/reliability.ts`).
- **Health:** `/health` results are cached for 10 s, so uptime monitors can't load the database.

## Edge Function cold starts

- The service-role Supabase client is created once per isolate, not per request.
- Hot data (config, secrets) is cached per isolate.
- Each function imports only `_shared` modules it needs; no large SDKs.
- Retries (`withRetry`) apply only to transient errors (deadlock, serialization, 5xx, network), with exponential backoff plus jitter, 3 attempts, and only on idempotent calls.

## Connection pooling

The API (supabase-js), cron and Edge Functions all use Supabase's HTTP data API (PostgREST), which keeps its own managed pool. No service opens direct Postgres connections, so no PgBouncer/Supavisor settings are needed. The backup job uses a direct (session) connection once a day. If a direct-connection worker is ever added, use the Supavisor **transaction** pooler (port 6543) with a small pool per instance.

## Load test

`loadtest/k6-launch.js`: 1000 VUs, check-in + spin + offer click + withdrawal (request → cancel). Gate: p95 < 500 ms and unexpected errors < 1 %. **Not run yet:** it needs a deployed staging API (MANUAL_SETUP §5e).
