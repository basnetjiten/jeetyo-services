-- 02_wallet_functions.test.sql
-- Task 7: Unit tests (pgTAP) for credit_wallet, debit_wallet, lock_coins, unlock_coins.
-- Verifies negative/zero rejection, insufficient balance rejection, row lock usage,
-- idempotency replay, append-only ledger protection, and accurate balance_after/locked_after.

BEGIN;
SELECT extensions.plan(24);

-- Create test user via auth.users (trigger initializes profile + 0-balance wallet)
INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) VALUES (
  '00000000-0000-0000-0000-000000000000',
  '33333333-3333-3333-3333-333333333333',
  'authenticated',
  'authenticated',
  'wallet_unit_test@jeetyo.test',
  extensions.crypt('Password123!', extensions.gen_salt('bf')),
  now(),
  '{"provider":"email","providers":["email"]}'::jsonb,
  '{"full_name":"Wallet Tester"}'::jsonb,
  now(),
  now()
);

-- ── 1. Negative & zero amounts rejected ──────────────────────────────────────
SELECT extensions.throws_ok(
  $$SELECT public.credit_wallet('33333333-3333-3333-3333-333333333333', -100)$$,
  'P0001',
  'INVALID_AMOUNT: credit amount must be positive',
  'credit_wallet rejects negative amount'
);

SELECT extensions.throws_ok(
  $$SELECT public.credit_wallet('33333333-3333-3333-3333-333333333333', 0)$$,
  'P0001',
  'INVALID_AMOUNT: credit amount must be positive',
  'credit_wallet rejects zero amount'
);

SELECT extensions.throws_ok(
  $$SELECT public.debit_wallet('33333333-3333-3333-3333-333333333333', -50)$$,
  'P0001',
  'INVALID_AMOUNT: debit amount must be positive',
  'debit_wallet rejects negative amount'
);

SELECT extensions.throws_ok(
  $$SELECT public.lock_coins('33333333-3333-3333-3333-333333333333', -10)$$,
  'P0001',
  'INVALID_AMOUNT: lock amount must be positive',
  'lock_coins rejects negative amount'
);

SELECT extensions.throws_ok(
  $$SELECT public.unlock_coins('33333333-3333-3333-3333-333333333333', -10)$$,
  'P0001',
  'INVALID_AMOUNT: unlock amount must be positive',
  'unlock_coins rejects negative amount'
);

-- ── 2. Insufficient balance rejected ─────────────────────────────────────────
SELECT extensions.throws_ok(
  $$SELECT public.debit_wallet('33333333-3333-3333-3333-333333333333', 1)$$,
  'P0001',
  'INSUFFICIENT_BALANCE: available 0 < required 1',
  'debit_wallet rejects debit exceeding balance'
);

SELECT extensions.throws_ok(
  $$SELECT public.lock_coins('33333333-3333-3333-3333-333333333333', 1)$$,
  'P0001',
  'INSUFFICIENT_BALANCE: available 0 < required 1',
  'lock_coins rejects lock exceeding balance'
);

SELECT extensions.throws_ok(
  $$SELECT public.unlock_coins('33333333-3333-3333-3333-333333333333', 1)$$,
  'P0001',
  'INSUFFICIENT_BALANCE: locked balance 0 < required 1',
  'unlock_coins rejects unlock exceeding locked_balance'
);

-- ── 3. Credit + Idempotency + balance_after verification ─────────────────────
SELECT extensions.is(
  ((public.credit_wallet('33333333-3333-3333-3333-333333333333', 1000, 'bonus', 'seed-1', 'unit-credit-1', 'Seed credit'))->'ledger_entry'->>'balance_after')::bigint,
  1000::bigint,
  'credit_wallet ledger_entry.balance_after equals 1000'
);

SELECT extensions.is(
  (public.credit_wallet('33333333-3333-3333-3333-333333333333', 1000, 'bonus', 'seed-1', 'unit-credit-1', 'Seed credit')->>'replayed')::boolean,
  true,
  'credit_wallet replays idempotent key without double-crediting'
);

SELECT extensions.is(
  (SELECT balance FROM public.wallets WHERE user_id = '33333333-3333-3333-3333-333333333333'),
  1000::bigint,
  'wallet balance stays 1000 after idempotent replay'
);

SELECT extensions.is(
  ((public.credit_wallet('33333333-3333-3333-3333-333333333333', 250, 'checkin', 'chk-1', 'unit-credit-2', 'Checkin credit'))->'ledger_entry'->>'balance_after')::bigint,
  1250::bigint,
  'second credit updates balance_after to 1250'
);

-- ── 4. Lock coins + insufficient available after lock + Unlock + Debit ───────
SELECT extensions.is(
  ((public.lock_coins('33333333-3333-3333-3333-333333333333', 400, 'withdrawal', 'wd-1', 'unit-lock-1', 'Lock for withdrawal'))->'ledger_entry'->>'balance_after')::bigint,
  850::bigint,
  'lock_coins reduces balance_after from 1250 to 850'
);

SELECT extensions.is(
  (SELECT locked_balance FROM public.wallets WHERE user_id = '33333333-3333-3333-3333-333333333333'),
  400::bigint,
  'lock_coins increases locked_balance to 400'
);

SELECT extensions.throws_ok(
  $$SELECT public.debit_wallet('33333333-3333-3333-3333-333333333333', 900)$$,
  'P0001',
  'INSUFFICIENT_BALANCE: available 850 < required 900',
  'debit_wallet cannot spend locked coins'
);

SELECT extensions.is(
  ((public.unlock_coins('33333333-3333-3333-3333-333333333333', 150, 'withdrawal_refund', 'wd-1', 'unit-unlock-1', 'Partial unlock'))->'ledger_entry'->>'balance_after')::bigint,
  1000::bigint,
  'unlock_coins restores balance_after from 850 to 1000'
);

SELECT extensions.is(
  (SELECT locked_balance FROM public.wallets WHERE user_id = '33333333-3333-3333-3333-333333333333'),
  250::bigint,
  'unlock_coins decreases locked_balance from 400 to 250'
);

SELECT extensions.is(
  ((public.debit_wallet('33333333-3333-3333-3333-333333333333', 300, 'store_order', 'ord-1', 'unit-debit-1', 'Store purchase'))->'ledger_entry'->>'balance_after')::bigint,
  700::bigint,
  'debit_wallet sets balance_after from 1000 to 700'
);

-- ── 5. Append-only ledger trigger check ──────────────────────────────────────
SELECT extensions.throws_ok(
  $$UPDATE public.ledger_entries SET amount = 999999 WHERE user_id = '33333333-3333-3333-3333-333333333333'$$,
  'P0001',
  'ledger_entries is append-only and cannot be modified or deleted',
  'ledger_entries blocks UPDATE'
);

SELECT extensions.throws_ok(
  $$DELETE FROM public.ledger_entries WHERE user_id = '33333333-3333-3333-3333-333333333333'$$,
  'P0001',
  'ledger_entries is append-only and cannot be modified or deleted',
  'ledger_entries blocks DELETE'
);

-- ── 6. Row lock (FOR UPDATE) present in wallet mutation functions ────────────
SELECT extensions.matches(
  (SELECT prosrc FROM pg_proc WHERE oid = 'public.rpc_wallet_credit(uuid,bigint,public.ledger_source,text,text,text,jsonb)'::regprocedure),
  'FOR UPDATE',
  'rpc_wallet_credit uses SELECT ... FOR UPDATE row lock for concurrency safety'
);

SELECT extensions.matches(
  (SELECT prosrc FROM pg_proc WHERE oid = 'public.rpc_wallet_debit(uuid,bigint,public.ledger_source,text,text,text,jsonb)'::regprocedure),
  'FOR UPDATE',
  'rpc_wallet_debit uses SELECT ... FOR UPDATE row lock'
);

SELECT extensions.matches(
  (SELECT prosrc FROM pg_proc WHERE oid = 'public.lock_coins(uuid,bigint,public.ledger_source,text,text,text,jsonb)'::regprocedure),
  'FOR UPDATE',
  'lock_coins uses SELECT ... FOR UPDATE row lock'
);

SELECT extensions.matches(
  (SELECT prosrc FROM pg_proc WHERE oid = 'public.unlock_coins(uuid,bigint,public.ledger_source,text,text,text,jsonb)'::regprocedure),
  'FOR UPDATE',
  'unlock_coins uses SELECT ... FOR UPDATE row lock'
);

SELECT * FROM extensions.finish();
ROLLBACK;
