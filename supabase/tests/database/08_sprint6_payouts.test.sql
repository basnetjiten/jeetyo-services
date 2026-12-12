-- 08_sprint6_payouts.test.sql
-- Sprint 6: withdrawal state machine, double-spend prevention, lock/unlock correctness,
-- fraud auto-review/auto-reject, tier bonus on paid, payout batches, KYC level + review.

BEGIN;
SELECT extensions.plan(36);

CREATE FUNCTION pg_temp.mk_user(p_id uuid, p_email text) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
  VALUES ('00000000-0000-0000-0000-000000000000', p_id, 'authenticated', 'authenticated', p_email,
    extensions.crypt('Password123!', extensions.gen_salt('bf')), now(),
    '{"provider":"email","providers":["email"]}'::jsonb, '{"full_name":"Payout Tester"}'::jsonb, now(), now());
$$;
-- Established user (no new-account signal) with basic KYC (phone + eSewa) and a balance
CREATE FUNCTION pg_temp.setup(p_id uuid, p_email text, p_coins bigint, p_esewa text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.mk_user(p_id, p_email);
  UPDATE public.users SET created_at = now() - interval '30 days' WHERE id = p_id;
  INSERT INTO public.kyc_profiles (user_id, phone, phone_verified, wallet_esewa_id, wallet_esewa_hash, full_name)
  VALUES (p_id, '98' || right(replace(p_id::text, '-', ''), 8), true, p_esewa, 'hash-' || p_esewa, 'Payout Tester');
  IF p_coins > 0 THEN
    PERFORM public.rpc_wallet_credit(p_id, p_coins, 'admin_adjustment', NULL, 'seed:' || p_id);
  END IF;
END;
$$;
CREATE FUNCTION pg_temp.bal(p_id uuid) RETURNS TABLE (balance bigint, locked bigint)
LANGUAGE sql AS $$ SELECT balance_cached, locked_balance FROM public.wallets WHERE user_id = p_id $$;
CREATE FUNCTION pg_temp.req(p_id uuid, p_coins bigint, p_key text DEFAULT NULL) RETURNS uuid
LANGUAGE sql AS $$ SELECT (public.rpc_withdrawal_request(p_id, 'esewa', p_coins, p_key)->'withdrawal'->>'id')::uuid $$;
CREATE FUNCTION pg_temp.status(p_wid uuid) RETURNS text
LANGUAGE sql AS $$ SELECT status::text FROM public.withdrawals WHERE id = p_wid $$;

-- Admin
SELECT pg_temp.mk_user('48000000-0000-0000-0000-0000000000ad', 's6_admin@jeetyo.test');
UPDATE public.users SET role = 'admin' WHERE id = '48000000-0000-0000-0000-0000000000ad';
-- Allow several requests per day inside this test
UPDATE public.app_config SET value = value || '{"max_requests_per_day": 20, "max_open_requests": 5}'::jsonb
WHERE key = 'withdrawal_config';

-- ── KYC gating & validation ──────────────────────────────────────────────────
SELECT pg_temp.mk_user('48000000-0000-0000-0000-000000000001', 's6_nokyc@jeetyo.test');
SELECT extensions.throws_like(
  $$SELECT public.rpc_withdrawal_request('48000000-0000-0000-0000-000000000001', 'esewa', 5000)$$,
  'KYC_REQUIRED%', 'no KYC profile → KYC_REQUIRED');

SELECT pg_temp.setup('48000000-0000-0000-0000-00000000000a', 's6_alice@jeetyo.test', 60000, '9800000001');
SELECT extensions.is(
  (SELECT level::text FROM public.kyc_profiles WHERE user_id = '48000000-0000-0000-0000-00000000000a'),
  'basic', 'phone verified + eSewa ID → KYC level basic');
SELECT extensions.throws_like(
  $$SELECT public.rpc_withdrawal_request('48000000-0000-0000-0000-00000000000a', 'esewa', 7000)$$,
  'INVALID_AMOUNT%', 'amount outside configured tiers rejected');
SELECT extensions.throws_like(
  $$SELECT public.rpc_withdrawal_request('48000000-0000-0000-0000-00000000000a', 'bank', 10000)$$,
  'KYC_REQUIRED%', 'bank method without a saved bank account rejected');

-- ── Happy path: request → approve → batch (processing) → paid + bonus ────────
CREATE TEMP TABLE ids (k text PRIMARY KEY, id uuid);
INSERT INTO ids VALUES ('a1', pg_temp.req('48000000-0000-0000-0000-00000000000a', 50000, 'idem-a1'));

SELECT extensions.is(pg_temp.status((SELECT id FROM ids WHERE k = 'a1')), 'requested', 'request starts as requested');
SELECT extensions.results_eq(
  $$SELECT * FROM pg_temp.bal('48000000-0000-0000-0000-00000000000a')$$,
  $$VALUES (10000::bigint, 50000::bigint)$$, 'request LOCKS coins (available 10000, locked 50000)');
SELECT extensions.is(
  (SELECT count(*)::int FROM public.ledger_entries WHERE user_id = '48000000-0000-0000-0000-00000000000a' AND entry_type = 'debit'),
  0, 'request never debits');
SELECT extensions.is(
  (public.rpc_withdrawal_request('48000000-0000-0000-0000-00000000000a', 'esewa', 50000, 'idem-a1')->>'replayed')::boolean,
  true, 'same idempotency key replays instead of creating a second withdrawal');
SELECT extensions.throws_like(
  $$SELECT public.rpc_withdrawal_request('48000000-0000-0000-0000-00000000000a', 'esewa', 25000)$$,
  'INSUFFICIENT_BALANCE%', 'locked coins do not count as available (double-spend blocked)');

SELECT extensions.throws_like(
  format($$SELECT public.rpc_withdrawal_transition(%L, 'approve', '48000000-0000-0000-0000-00000000000a')$$, (SELECT id FROM ids WHERE k = 'a1')),
  'FORBIDDEN%', 'non-admin cannot approve');
SELECT extensions.throws_like(
  format($$SELECT public.rpc_withdrawal_transition(%L, 'process', '48000000-0000-0000-0000-0000000000ad')$$, (SELECT id FROM ids WHERE k = 'a1')),
  'INVALID_STATE_TRANSITION%', 'requested → processing is not allowed');

SELECT public.rpc_withdrawal_transition((SELECT id FROM ids WHERE k = 'a1'), 'approve', '48000000-0000-0000-0000-0000000000ad');
SELECT extensions.is(pg_temp.status((SELECT id FROM ids WHERE k = 'a1')), 'approved', 'admin approves');

SELECT extensions.results_eq(
  $$SELECT (b->'batch'->>'count')::int, (b->'batch'->>'status'), b->'items'->0->>'account_id', (b->'items'->0->>'amount_npr')::numeric
    FROM (SELECT public.rpc_create_payout_batch('esewa', '48000000-0000-0000-0000-0000000000ad') b) x$$,
  $$VALUES (1, 'exported'::text, '9800000001'::text, 500.00::numeric)$$,
  'payout batch exports approved eSewa withdrawals (account id, NPR amount)');
SELECT extensions.is(pg_temp.status((SELECT id FROM ids WHERE k = 'a1')), 'processing', 'exported withdrawal is processing');
SELECT extensions.throws_like(
  format($$SELECT public.rpc_withdrawal_transition(%L, 'cancel', '48000000-0000-0000-0000-00000000000a')$$, (SELECT id FROM ids WHERE k = 'a1')),
  'INVALID_STATE_TRANSITION%', 'user cannot cancel once processing');
SELECT extensions.throws_like(
  format($$SELECT public.rpc_withdrawal_transition(%L, 'mark_paid', '48000000-0000-0000-0000-0000000000ad')$$, (SELECT id FROM ids WHERE k = 'a1')),
  'VALIDATION_ERROR%', 'mark_paid requires tx_reference');

SELECT public.rpc_mark_payout_batch_paid(
  (SELECT batch_id FROM public.withdrawals WHERE id = (SELECT id FROM ids WHERE k = 'a1')),
  '48000000-0000-0000-0000-0000000000ad', 'ESEWA-BULK-001');
SELECT extensions.is(pg_temp.status((SELECT id FROM ids WHERE k = 'a1')), 'paid', 'batch mark-paid marks withdrawal paid');
SELECT extensions.results_eq(
  $$SELECT * FROM pg_temp.bal('48000000-0000-0000-0000-00000000000a')$$,
  $$VALUES (11500::bigint, 0::bigint)$$, 'paid: locked coins settled (locked 0), 1500 tier bonus credited');
SELECT extensions.results_eq(
  $$SELECT lifetime_withdrawn,
           (SELECT count(*)::int FROM public.ledger_entries WHERE user_id = w.user_id AND entry_type = 'settlement'),
           (SELECT count(*)::int FROM public.ledger_entries WHERE user_id = w.user_id AND idempotency_key LIKE 'withdrawal_bonus:%')
    FROM public.wallets w WHERE user_id = '48000000-0000-0000-0000-00000000000a'$$,
  $$VALUES (50000::bigint, 1, 1)$$, 'one settlement entry, one bonus credit, lifetime_withdrawn updated');
SELECT extensions.results_eq(
  $$SELECT array_agg(e ORDER BY e) FROM (
      SELECT COALESCE(from_status::text, '-') || '>' || to_status::text AS e
      FROM public.withdrawal_events WHERE withdrawal_id = (SELECT id FROM ids WHERE k = 'a1')) x$$,
  $$VALUES (ARRAY['->requested', 'approved>processing', 'processing>paid', 'requested>approved'])$$,
  'every transition logged in withdrawal_events');
SELECT extensions.throws_like(
  format($$SELECT public.rpc_withdrawal_transition(%L, 'reject', '48000000-0000-0000-0000-0000000000ad', 'late')$$, (SELECT id FROM ids WHERE k = 'a1')),
  'INVALID_STATE_TRANSITION%', 'paid is terminal');

-- ── Cancel / reject / failed all unlock exactly once ─────────────────────────
SELECT pg_temp.setup('48000000-0000-0000-0000-00000000000e', 's6_eve@jeetyo.test', 8000, '9800000002');
INSERT INTO ids VALUES ('e1', pg_temp.req('48000000-0000-0000-0000-00000000000e', 5000));
SELECT extensions.throws_like(
  $$SELECT public.rpc_withdrawal_request('48000000-0000-0000-0000-00000000000e', 'esewa', 5000)$$,
  'INSUFFICIENT_BALANCE%', 'second request exceeding available balance blocked');
SELECT public.rpc_withdrawal_transition((SELECT id FROM ids WHERE k = 'e1'), 'cancel', '48000000-0000-0000-0000-00000000000e', 'changed my mind');
SELECT extensions.results_eq(
  $$SELECT * FROM pg_temp.bal('48000000-0000-0000-0000-00000000000e')$$,
  $$VALUES (8000::bigint, 0::bigint)$$, 'cancel unlocks coins');
SELECT extensions.throws_like(
  format($$SELECT public.rpc_withdrawal_transition(%L, 'cancel', '48000000-0000-0000-0000-00000000000e')$$, (SELECT id FROM ids WHERE k = 'e1')),
  'INVALID_STATE_TRANSITION%', 'second cancel rejected (no double unlock)');

INSERT INTO ids VALUES ('e2', pg_temp.req('48000000-0000-0000-0000-00000000000e', 5000));
SELECT extensions.throws_like(
  format($$SELECT public.rpc_withdrawal_transition(%L, 'reject', '48000000-0000-0000-0000-0000000000ad')$$, (SELECT id FROM ids WHERE k = 'e2')),
  'VALIDATION_ERROR%', 'reject requires a reason');
SELECT public.rpc_withdrawal_transition((SELECT id FROM ids WHERE k = 'e2'), 'reject', '48000000-0000-0000-0000-0000000000ad', 'Account name mismatch');
SELECT extensions.results_eq(
  $$SELECT * FROM pg_temp.bal('48000000-0000-0000-0000-00000000000e')$$,
  $$VALUES (8000::bigint, 0::bigint)$$, 'reject unlocks coins');

INSERT INTO ids VALUES ('e3', pg_temp.req('48000000-0000-0000-0000-00000000000e', 5000));
SELECT public.rpc_withdrawal_transition((SELECT id FROM ids WHERE k = 'e3'), 'approve', '48000000-0000-0000-0000-0000000000ad');
SELECT public.rpc_withdrawal_transition((SELECT id FROM ids WHERE k = 'e3'), 'process', '48000000-0000-0000-0000-0000000000ad');
SELECT public.rpc_withdrawal_transition((SELECT id FROM ids WHERE k = 'e3'), 'mark_failed', '48000000-0000-0000-0000-0000000000ad', 'eSewa ID not found');
SELECT extensions.results_eq(
  $$SELECT pg_temp.status((SELECT id FROM ids WHERE k = 'e3')), b.balance, b.locked FROM pg_temp.bal('48000000-0000-0000-0000-00000000000e') b$$,
  $$VALUES ('failed'::text, 8000::bigint, 0::bigint)$$, 'failed payout unlocks coins');
SELECT extensions.is(
  (SELECT count(*)::int FROM public.ledger_entries WHERE user_id = '48000000-0000-0000-0000-00000000000e' AND entry_type = 'unlock'),
  3, 'exactly one unlock per cancelled/rejected/failed withdrawal');

-- ── Fraud v2: auto-reject (>=90) and auto-review (>=70) ──────────────────────
SELECT pg_temp.setup('48000000-0000-0000-0000-0000000000b1', 's6_bad@jeetyo.test', 10000, '9800000003');
SELECT pg_temp.setup('48000000-0000-0000-0000-0000000000b2', 's6_review@jeetyo.test', 10000, '9800000004');
SELECT pg_temp.mk_user('48000000-0000-0000-0000-0000000000c1', 's6_alt@jeetyo.test');
INSERT INTO public.user_devices (user_id, device_id_hash, platform, is_emulator, is_rooted) VALUES
  ('48000000-0000-0000-0000-0000000000b1', 's6-dev-shared', 'android', true, true),   -- emulator 30 + root 20
  ('48000000-0000-0000-0000-0000000000c1', 's6-dev-shared', 'android', false, false), -- + multi-account 40 = 90
  ('48000000-0000-0000-0000-0000000000b2', 's6-dev-shared-2', 'android', true, false), -- emulator 30
  ('48000000-0000-0000-0000-0000000000c1', 's6-dev-shared-2', 'android', false, false);-- + multi-account 40 = 70

SELECT extensions.results_eq(
  $$SELECT (f->>'score')::int, f->'reasons' ?& ARRAY['emulator', 'root', 'multi_account'], f->>'severity'
    FROM (SELECT public.rpc_compute_fraud_score('48000000-0000-0000-0000-0000000000b1') f) x$$,
  $$VALUES (90, true, 'critical'::text)$$, 'fraud v2: emulator 30 + root 20 + multi-account 40 = 90 (critical)');

INSERT INTO ids VALUES ('b1', pg_temp.req('48000000-0000-0000-0000-0000000000b1', 5000));
SELECT extensions.results_eq(
  $$SELECT pg_temp.status((SELECT id FROM ids WHERE k = 'b1')), b.balance, b.locked FROM pg_temp.bal('48000000-0000-0000-0000-0000000000b1') b$$,
  $$VALUES ('rejected'::text, 10000::bigint, 0::bigint)$$, 'score >= 90 → auto-rejected and coins unlocked');
SELECT extensions.ok(
  EXISTS (SELECT 1 FROM public.fraud_flags WHERE user_id = '48000000-0000-0000-0000-0000000000b1'
          AND severity = 'critical' AND flag_type = 'withdrawal_auto_rejected'),
  'auto-reject records a critical fraud_flag');

INSERT INTO ids VALUES ('b2', pg_temp.req('48000000-0000-0000-0000-0000000000b2', 5000));
SELECT extensions.results_eq(
  $$SELECT pg_temp.status((SELECT id FROM ids WHERE k = 'b2')), w.fraud_score_snapshot,
           EXISTS (SELECT 1 FROM public.fraud_flags f WHERE f.user_id = w.user_id AND f.severity = 'high')
    FROM public.withdrawals w WHERE w.id = (SELECT id FROM ids WHERE k = 'b2')$$,
  $$VALUES ('under_review'::text, 70, true)$$, 'score >= 70 → under_review with a high fraud_flag');

-- ── Notifications ────────────────────────────────────────────────────────────
SELECT extensions.results_eq(
  $$SELECT array_agg(data->>'status' ORDER BY created_at, data->>'status') FROM public.notifications
    WHERE user_id = '48000000-0000-0000-0000-00000000000a' AND type = 'withdrawal_update'$$,
  $$VALUES (ARRAY['approved', 'paid', 'processing', 'requested'])$$,
  'withdrawal notifications queued for every status');

-- ── KYC review ───────────────────────────────────────────────────────────────
UPDATE public.kyc_profiles SET review_status = 'pending', submitted_at = now(), document_type = 'citizenship',
  document_front_path = '48000000-0000-0000-0000-00000000000a/front.jpg'
WHERE user_id = '48000000-0000-0000-0000-00000000000a';
SELECT extensions.throws_like(
  $$SELECT public.rpc_kyc_review('48000000-0000-0000-0000-00000000000a', '48000000-0000-0000-0000-0000000000ad', false)$$,
  'VALIDATION_ERROR%', 'KYC reject requires a reason');
SELECT public.rpc_kyc_review('48000000-0000-0000-0000-00000000000a', '48000000-0000-0000-0000-0000000000ad', true);
SELECT extensions.results_eq(
  $$SELECT k.level::text, u.kyc_status::text, u.phone_verified
    FROM public.kyc_profiles k JOIN public.users u ON u.id = k.user_id
    WHERE k.user_id = '48000000-0000-0000-0000-00000000000a'$$,
  $$VALUES ('verified'::text, 'verified'::text, true)$$, 'approved KYC → level verified, mirrored to users');
SELECT extensions.throws_ok(
  $$INSERT INTO public.kyc_profiles (user_id, phone, phone_verified)
    SELECT '48000000-0000-0000-0000-000000000001', phone, true FROM public.kyc_profiles
    WHERE user_id = '48000000-0000-0000-0000-00000000000a'$$,
  '23505', NULL, 'a verified phone cannot be reused by another account');

SELECT * FROM extensions.finish();
ROLLBACK;
