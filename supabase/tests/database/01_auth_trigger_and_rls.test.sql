-- 01_auth_trigger_and_rls.test.sql
-- Tests Task 1 (Auth trigger: profile + unique 8-char referral_code + referred_by + wallet balance 0)
-- and Task 5 (RLS isolation: user A cannot read user B wallet/ledger/profile; client cannot UPDATE wallets.balance).

BEGIN;
SELECT extensions.plan(23);

-- ── 1. Schema & privilege assertions ─────────────────────────────────────────
SELECT extensions.has_table('public', 'users', 'public.users exists');
SELECT extensions.has_view('public', 'profiles', 'public.profiles compatibility view exists');
SELECT extensions.has_view('public', 'device_registry', 'public.device_registry compatibility view exists');
SELECT extensions.has_table('public', 'wallets', 'public.wallets exists');
SELECT extensions.has_column('public', 'wallets', 'balance', 'public.wallets.balance column exists');
SELECT extensions.has_table('public', 'edge_function_logs', 'public.edge_function_logs exists');
SELECT extensions.has_table('public', 'feature_flags', 'public.feature_flags exists');

-- ── 2. Auth trigger tests (Task 1) ───────────────────────────────────────────
INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) VALUES (
  '00000000-0000-0000-0000-000000000000',
  '11111111-1111-1111-1111-111111111111',
  'authenticated',
  'authenticated',
  'rls_user_a@jeetyo.test',
  extensions.crypt('Password123!', extensions.gen_salt('bf')),
  now(),
  '{"provider":"email","providers":["email"]}'::jsonb,
  '{"full_name":"User Alpha"}'::jsonb,
  now(),
  now()
);

SELECT extensions.ok(
  EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = '11111111-1111-1111-1111-111111111111'
      AND referral_code ~ '^[A-Z0-9]{8}$'
      AND referred_by IS NULL
  ),
  'Auth trigger created profiles row for User A with unique 8-char referral_code'
);

SELECT extensions.is(
  (SELECT balance FROM public.wallets WHERE user_id = '11111111-1111-1111-1111-111111111111'),
  0::bigint,
  'Auth trigger created wallets row for User A with balance 0'
);

-- Create User B referred by User A referral_code in user_metadata
INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at
)
SELECT
  '00000000-0000-0000-0000-000000000000',
  '22222222-2222-2222-2222-222222222222',
  'authenticated',
  'authenticated',
  'rls_user_b@jeetyo.test',
  extensions.crypt('Password123!', extensions.gen_salt('bf')),
  now(),
  '{"provider":"email","providers":["email"]}'::jsonb,
  jsonb_build_object('full_name', 'User Beta', 'referred_by', p.referral_code),
  now(),
  now()
FROM public.profiles p
WHERE p.id = '11111111-1111-1111-1111-111111111111';

SELECT extensions.is(
  (SELECT referred_by FROM public.profiles WHERE id = '22222222-2222-2222-2222-222222222222'),
  '11111111-1111-1111-1111-111111111111'::uuid,
  'Auth trigger resolved referred_by from user_metadata referral_code'
);

SELECT extensions.isnt(
  (SELECT referral_code FROM public.profiles WHERE id = '22222222-2222-2222-2222-222222222222'),
  (SELECT referral_code FROM public.profiles WHERE id = '11111111-1111-1111-1111-111111111111'),
  'Auth trigger generates distinct 8-char referral_codes across users'
);

-- Seed ledger entries for both users via credit_wallet()
SELECT public.credit_wallet('11111111-1111-1111-1111-111111111111', 500, 'bonus', NULL, 'rls-seed-a', 'Seed A') IS NOT NULL;
SELECT public.credit_wallet('22222222-2222-2222-2222-222222222222', 900, 'bonus', NULL, 'rls-seed-b', 'Seed B') IS NOT NULL;

-- ── 3. RLS Isolation Tests as User A (authenticated) ─────────────────────────
SET LOCAL ROLE authenticated;
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated","aud":"authenticated"}'::text,
  true
);

SELECT extensions.is(
  (SELECT count(*)::int FROM public.profiles WHERE id = '11111111-1111-1111-1111-111111111111'),
  1,
  'User A can read own profile'
);

SELECT extensions.is(
  (SELECT count(*)::int FROM public.profiles WHERE id = '22222222-2222-2222-2222-222222222222'),
  0,
  'User A cannot read User B profile'
);

SELECT extensions.is(
  (SELECT count(*)::int FROM public.wallets WHERE user_id = '11111111-1111-1111-1111-111111111111'),
  1,
  'User A can read own wallet'
);

SELECT extensions.is(
  (SELECT count(*)::int FROM public.wallets WHERE user_id = '22222222-2222-2222-2222-222222222222'),
  0,
  'User A cannot read User B wallet'
);

SELECT extensions.is(
  (SELECT count(*)::int FROM public.ledger_entries WHERE user_id = '11111111-1111-1111-1111-111111111111'),
  1,
  'User A can read own ledger entries'
);

SELECT extensions.is(
  (SELECT count(*)::int FROM public.ledger_entries WHERE user_id = '22222222-2222-2222-2222-222222222222'),
  0,
  'User A cannot read User B ledger entries'
);

-- Client mutation blocks on wallets.balance / wallets.balance_cached / ledger / RPCs
SELECT extensions.throws_ok(
  $$UPDATE public.wallets SET balance = 999999 WHERE user_id = '11111111-1111-1111-1111-111111111111'$$,
  NULL,
  NULL,
  'Authenticated client cannot UPDATE wallets.balance'
);

SELECT extensions.throws_ok(
  $$UPDATE public.wallets SET balance_cached = 999999 WHERE user_id = '11111111-1111-1111-1111-111111111111'$$,
  '42501',
  NULL,
  'Authenticated client cannot UPDATE wallets.balance_cached'
);

SELECT extensions.throws_ok(
  $$INSERT INTO public.ledger_entries (user_id, entry_type, source, amount, balance_before, balance_after) VALUES ('11111111-1111-1111-1111-111111111111', 'credit', 'bonus', 999, 500, 1499)$$,
  '42501',
  NULL,
  'Authenticated client cannot INSERT into ledger_entries'
);

SELECT extensions.throws_ok(
  $$SELECT public.credit_wallet('11111111-1111-1111-1111-111111111111', 500)$$,
  '42501',
  NULL,
  'Authenticated client cannot execute credit_wallet() directly'
);

SELECT extensions.throws_ok(
  $$SELECT count(*) FROM public.edge_function_logs$$,
  '42501',
  NULL,
  'Authenticated client cannot read edge_function_logs'
);

-- ── 4. Anonymous role zero access ────────────────────────────────────────────
RESET ROLE;
SET LOCAL ROLE anon;

SELECT extensions.throws_ok(
  $$SELECT count(*) FROM public.wallets$$,
  '42501',
  NULL,
  'Anon role cannot access public.wallets'
);

RESET ROLE;
SELECT * FROM extensions.finish();
ROLLBACK;
