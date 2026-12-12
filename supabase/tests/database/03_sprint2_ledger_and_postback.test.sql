-- 03_sprint2_ledger_and_postback.test.sql
-- Sprint 2 pgTAP tests:
-- - Schema objects: postback_events(provider, provider_tx_id), indexes, edge_function_logs, rate_limits, user_flags
-- - Provider seed: 8 providers seeded with enabled=false and stub secrets
-- - Atomic rate_limits middleware function (rpc_check_rate_limit)
-- - Reversal handling (rpc_process_postback_reversal): full debit & insufficient-balance negative_adjustment flag without going < 0

BEGIN;
SELECT extensions.plan(17);

-- ── 1. Schema & Indexes ──────────────────────────────────────────────────────
SELECT extensions.has_column('public', 'postback_events', 'provider', 'postback_events.provider column exists');
SELECT extensions.col_is_unique('public', 'postback_events', ARRAY['provider', 'provider_tx_id'], 'postback_events(provider, provider_tx_id) is unique');
SELECT extensions.has_index('public', 'ledger_entries', 'idx_ledger_entries_user_created_desc', 'ledger_entries(user_id, created_at desc) index exists');
SELECT extensions.has_index('public', 'ledger_entries', 'idx_ledger_source_created', 'ledger_entries(source, created_at desc) index exists');
SELECT extensions.has_index('public', 'postback_events', 'idx_postback_events_provider_status_created', 'postback_events(provider, status, created_at desc) index exists');
SELECT extensions.has_table('public', 'rate_limits', 'rate_limits table exists');
SELECT extensions.col_is_unique('public', 'rate_limits', ARRAY['user_id', 'action', 'window_start'], 'rate_limits(user_id, action, window_start) is unique');
SELECT extensions.has_column('public', 'edge_function_logs', 'level', 'edge_function_logs.level exists');
SELECT extensions.has_column('public', 'edge_function_logs', 'message', 'edge_function_logs.message exists');
SELECT extensions.has_column('public', 'edge_function_logs', 'context', 'edge_function_logs.context exists');

-- ── 2. Provider Registry Seed (8 providers disabled + stub secrets) ──────────
SELECT extensions.is(
  (
    SELECT count(*)::int
    FROM public.providers
    WHERE code IN ('cpx_research', 'timewall', 'monlix', 'pubscale', 'notik', 'growdeck', 'spawntap', 'klink')
      AND enabled = false
      AND secret_key IS NOT NULL
  ),
  8,
  'All 8 Sprint 2 providers exist with enabled=false and stub secrets'
);

-- ── 3. Test User Setup ───────────────────────────────────────────────────────
INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) VALUES (
  '00000000-0000-0000-0000-000000000000',
  '44444444-4444-4444-4444-444444444444',
  'authenticated',
  'authenticated',
  'sprint2_pgtap@jeetyo.test',
  extensions.crypt('Password123!', extensions.gen_salt('bf')),
  now(),
  '{"provider":"email","providers":["email"]}'::jsonb,
  '{"full_name":"Sprint 2 Tester"}'::jsonb,
  now(),
  now()
);

SELECT public.credit_wallet('44444444-4444-4444-4444-444444444444', 500, 'offerwall', 'pb-1', 's2-seed-1', 'Seed') IS NOT NULL;

-- ── 4. Rate Limiting Function ────────────────────────────────────────────────
SELECT extensions.is(
  (public.rpc_check_rate_limit('44444444-4444-4444-4444-444444444444', 'test_action', 3600, 2)->>'allowed')::boolean,
  true,
  'First call within limit is allowed'
);

SELECT extensions.is(
  (public.rpc_check_rate_limit('44444444-4444-4444-4444-444444444444', 'test_action', 3600, 2)->>'allowed')::boolean,
  true,
  'Second call within limit=2 is allowed'
);

SELECT extensions.is(
  public.rpc_check_rate_limit('44444444-4444-4444-4444-444444444444', 'test_action', 3600, 2)->>'code',
  'RATE_LIMITED',
  'Third call exceeding limit=2 returns RATE_LIMITED'
);

-- ── 5. Reversal Handling (sufficient vs insufficient balance) ────────────────
SELECT extensions.is(
  ((public.rpc_process_postback_reversal('44444444-4444-4444-4444-444444444444', 200, 'offerwall', 'rev-1', 's2-rev-1', 'Partial reversal'))->'wallet'->>'balance')::bigint,
  300::bigint,
  'Sufficient reversal deducts 200 from 500 leaving 300'
);

SELECT extensions.is(
  ((public.rpc_process_postback_reversal('44444444-4444-4444-4444-444444444444', 500, 'offerwall', 'rev-2', 's2-rev-2', 'Overdraft reversal'))->'wallet'->>'balance')::bigint,
  0::bigint,
  'Insufficient balance reversal floors wallet at 0 (never negative)'
);

SELECT extensions.ok(
  EXISTS (
    SELECT 1 FROM public.user_flags
    WHERE user_id = '44444444-4444-4444-4444-444444444444'
      AND flag_type = 'negative_adjustment'
      AND amount_coins = 200
  ) AND EXISTS (
    SELECT 1 FROM public.users
    WHERE id = '44444444-4444-4444-4444-444444444444'
      AND needs_review = true
      AND negative_adjustment_coins = 200
  ),
  'Insufficient balance reversal creates negative_adjustment flag and marks user needs_review=true'
);

SELECT * FROM extensions.finish();
ROLLBACK;
