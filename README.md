# Jeetyo Services

API-first NestJS monorepo using **Supabase** as database (`@supabase/supabase-js` + Postgres PL/pgSQL RPCs), Auth, and private Storage — with a lightweight single-repo structure and without unnecessary extra layers (no Drizzle, better-auth, Upstash, or BullMQ required).

## Architecture Overview

- **Clients (Flutter Mobile / Next.js Admin)** call **Jeetyo REST API (`/v1/*`)** only.
- **No direct client mutations** on financial tables: Postgres RLS revokes `anon` access and blocks direct writes.
- **Atomic Wallet & Ledger** (`supabase/migrations/0002_wallet_and_reward_rpcs.sql`):
  - Every coin mutation (`100 coins = 1 NPR`, `bigint` only) executes inside a single Postgres transaction via `SELECT ... FOR UPDATE` RPCs.
  - `ledger_entries` is strictly append-only (enforced by a database trigger blocking `UPDATE` and `DELETE`).
  - HTTP `Idempotency-Key` protection is stored natively in Postgres (`idempotency_keys`).
  - Daily caps and check-in streaks follow `Asia/Kathmandu` timezone.

## Project Structure

- `apps/api` — REST API (`/v1/*`, `/webhooks/*`, `/health`, Swagger at `/docs`, OpenAPI JSON at `/openapi.json`)
- `apps/cron` — Background scheduled maintenance (`@nestjs/schedule`)
- `libs/supabase` — `@supabase/supabase-js` admin + auth client wrapper
- `libs/data-access` — Typed domain repositories calling Supabase tables and Postgres RPCs
- `libs/common` — Response envelope interceptor, global error filter (EN/NE), idempotency & audit interceptors, guards, decorators
- `supabase/migrations` — SQL schema, triggers, RLS, atomic RPCs, and default economy seed

## Setup

1. Create a Supabase project (recommended region: **Mumbai `ap-south-1`**) and apply SQL migrations in order:
   - `supabase/migrations/0001_initial_schema.sql`
   - `supabase/migrations/0002_wallet_and_reward_rpcs.sql`
   - `supabase/migrations/0003_seed_defaults.sql`
2. Configure environment variables:
   ```bash
   cp apps/api/.env.example apps/api/.env
   ```
   Fill in `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`.
3. Install & run:
   ```bash
   npm install
   npm run start:dev
   ```
4. Verify:
   ```bash
   npm run typecheck
   npm test
   ```
