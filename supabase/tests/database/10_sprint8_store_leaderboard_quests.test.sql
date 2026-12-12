-- 10_sprint8_store_leaderboard_quests.test.sql
-- Sprint 8: store order validation + double-spend + idempotency, admin fulfil/fail/refund
-- (mandatory refund, audited, idempotent), leaderboard ranking/eligibility/prize idempotency,
-- quest step validation (sequential chain, durable history, single claim).

BEGIN;
SELECT extensions.plan(47);

CREATE FUNCTION pg_temp.mk_user(p_id uuid, p_email text, p_name text) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
  VALUES ('00000000-0000-0000-0000-000000000000', p_id, 'authenticated', 'authenticated', p_email,
    extensions.crypt('Password123!', extensions.gen_salt('bf')), now(),
    '{"provider":"email","providers":["email"]}'::jsonb, jsonb_build_object('full_name', p_name), now(), now());
$$;
CREATE FUNCTION pg_temp.bal(p_id uuid) RETURNS bigint
LANGUAGE sql AS $$ SELECT balance_cached FROM public.wallets WHERE user_id = p_id $$;
CREATE FUNCTION pg_temp.ledger(p_id uuid, p_source text) RETURNS int
LANGUAGE sql AS $$ SELECT count(*)::int FROM public.ledger_entries WHERE user_id = p_id AND source::text = p_source $$;
CREATE TEMP TABLE r (k text PRIMARY KEY, v jsonb);
CREATE FUNCTION pg_temp.oid(p_k text) RETURNS uuid
LANGUAGE sql AS $$ SELECT (v->'order'->>'id')::uuid FROM r WHERE k = p_k $$;

-- Users
SELECT pg_temp.mk_user('50000000-0000-0000-0000-0000000000ad', 's8_admin@jeetyo.test', 'Store Admin');
UPDATE public.users SET role = 'admin' WHERE id = '50000000-0000-0000-0000-0000000000ad';
SELECT pg_temp.mk_user('50000000-0000-0000-0000-000000000001', 's8_buyer@jeetyo.test', 'Buyer One');
SELECT public.rpc_wallet_credit('50000000-0000-0000-0000-000000000001', 30000, 'admin_adjustment', NULL, 's8-seed');

INSERT INTO public.store_items (id, category, title_en, title_ne, coins_price, npr_value, required_fields, max_quantity) VALUES
  ('50000000-0000-0000-0000-0000000000e1', 'game_topup', 'S8 Diamonds', 'S8 डायमन्ड', 10000, 100,
   '[{"key":"player_tag","required":true,"pattern":"^[0-9]{6,12}$"},{"key":"server_id","required":false}]', 3);
INSERT INTO public.store_items (id, category, title_en, coins_price, active) VALUES
  ('50000000-0000-0000-0000-0000000000e2', 'voucher', 'S8 Hidden', 100, false);

-- ── Store: validation ────────────────────────────────────────────────────────
SELECT extensions.throws_like(
  $$SELECT public.rpc_store_order_create('50000000-0000-0000-0000-000000000001', '50000000-0000-0000-0000-0000000000e1', 1, '{}')$$,
  'VALIDATION_ERROR: player_tag is required%', 'missing required field rejected');
SELECT extensions.throws_like(
  $$SELECT public.rpc_store_order_create('50000000-0000-0000-0000-000000000001', '50000000-0000-0000-0000-0000000000e1', 1, '{"player_tag":"abc"}')$$,
  'VALIDATION_ERROR: player_tag is invalid%', 'field failing its pattern rejected');
SELECT extensions.throws_like(
  $$SELECT public.rpc_store_order_create('50000000-0000-0000-0000-000000000001', '50000000-0000-0000-0000-0000000000e1', 4, '{"player_tag":"1234567"}')$$,
  'VALIDATION_ERROR: quantity%', 'quantity above max_quantity rejected');
SELECT extensions.throws_like(
  $$SELECT public.rpc_store_order_create('50000000-0000-0000-0000-000000000001', '50000000-0000-0000-0000-0000000000e2', 1, '{}')$$,
  'NOT_FOUND%', 'inactive item cannot be ordered');

-- ── Store: debit immediately ─────────────────────────────────────────────────
INSERT INTO r SELECT 'o1', public.rpc_store_order_create('50000000-0000-0000-0000-000000000001',
  '50000000-0000-0000-0000-0000000000e1', 1, '{"player_tag":"1234567","server_id":"","junk":"x"}', 's8-key-1');
SELECT extensions.is((SELECT v->'order'->>'status' FROM r WHERE k = 'o1'), 'pending', 'order created as pending');
SELECT extensions.is(pg_temp.bal('50000000-0000-0000-0000-000000000001'), 20000::bigint, 'wallet debited immediately (no lock)');
SELECT extensions.is((SELECT locked_balance FROM public.wallets WHERE user_id = '50000000-0000-0000-0000-000000000001'),
  0::bigint, 'nothing locked');
SELECT extensions.is((SELECT fields FROM public.store_orders WHERE id = pg_temp.oid('o1')),
  '{"player_tag":"1234567"}'::jsonb, 'only declared, non-empty fields are stored');
SELECT extensions.ok(EXISTS (SELECT 1 FROM public.notifications
  WHERE user_id = '50000000-0000-0000-0000-000000000001' AND type = 'store_order'), 'order notification queued');

-- ── Store: double-spend + idempotency ────────────────────────────────────────
SELECT extensions.is((public.rpc_store_order_create('50000000-0000-0000-0000-000000000001',
  '50000000-0000-0000-0000-0000000000e1', 1, '{"player_tag":"1234567"}', 's8-key-1')->>'replayed')::boolean,
  true, 'same Idempotency-Key replays the order');
SELECT extensions.is(pg_temp.ledger('50000000-0000-0000-0000-000000000001', 'store_order'), 1, 'replay does not debit again');
INSERT INTO r SELECT 'o2', public.rpc_store_order_create('50000000-0000-0000-0000-000000000001',
  '50000000-0000-0000-0000-0000000000e1', 2, '{"player_tag":"7654321"}', 's8-key-2');
SELECT extensions.is(pg_temp.bal('50000000-0000-0000-0000-000000000001'), 0::bigint, 'second order spends the rest');
SELECT extensions.throws_like(
  $$SELECT public.rpc_store_order_create('50000000-0000-0000-0000-000000000001', '50000000-0000-0000-0000-0000000000e1', 1, '{"player_tag":"1234567"}', 's8-key-3')$$,
  'INSUFFICIENT_BALANCE%', 'third order with zero balance rejected (no double-spend)');
SELECT extensions.is((SELECT count(*)::int FROM public.store_orders WHERE user_id = '50000000-0000-0000-0000-000000000001'),
  2, 'failed order leaves no row behind');

-- ── Store admin: fulfil / fail / refund ──────────────────────────────────────
SELECT extensions.throws_like(
  format($$SELECT public.rpc_store_order_action(%L, 'fulfill', '50000000-0000-0000-0000-000000000001', 'X')$$, pg_temp.oid('o1')),
  'FORBIDDEN%', 'non-admin cannot act on orders');
SELECT extensions.throws_like(
  format($$SELECT public.rpc_store_order_action(%L, 'fulfill', '50000000-0000-0000-0000-0000000000ad')$$, pg_temp.oid('o1')),
  'VALIDATION_ERROR: fulfillment_ref%', 'fulfil requires fulfillment_ref');
SELECT extensions.is(
  public.rpc_store_order_action(pg_temp.oid('o1'), 'fulfill', '50000000-0000-0000-0000-0000000000ad', 'CODA-TX-1')->'order'->>'status',
  'fulfilled', 'fulfil with reference');
SELECT extensions.ok(EXISTS (SELECT 1 FROM public.audit_logs WHERE resource_id = pg_temp.oid('o1')::text
  AND action = 'store_order.fulfill' AND before_state->>'status' = 'pending'), 'fulfil is audited with before/after state');
SELECT extensions.throws_like(
  format($$SELECT public.rpc_store_order_action(%L, 'fail', '50000000-0000-0000-0000-0000000000ad', NULL, 'oops')$$, pg_temp.oid('o1')),
  'INVALID_STATE_TRANSITION%', 'a fulfilled order cannot fail');
SELECT extensions.throws_like(
  format($$SELECT public.rpc_store_order_action(%L, 'fail', '50000000-0000-0000-0000-0000000000ad')$$, pg_temp.oid('o2')),
  'VALIDATION_ERROR: reason%', 'fail requires a reason');
SELECT extensions.is(
  (public.rpc_store_order_action(pg_temp.oid('o2'), 'fail', '50000000-0000-0000-0000-0000000000ad', NULL, 'publisher down')->>'refunded_coins')::bigint,
  20000::bigint, 'fail refunds coins automatically');
SELECT extensions.is(pg_temp.bal('50000000-0000-0000-0000-000000000001'), 20000::bigint, 'refund credited to wallet');
SELECT extensions.is((public.rpc_store_order_action(pg_temp.oid('o2'), 'fail', '50000000-0000-0000-0000-0000000000ad', NULL, 'again')->>'replayed')::boolean,
  true, 'repeating fail is a no-op');
SELECT extensions.is(
  public.rpc_store_order_action(pg_temp.oid('o1'), 'refund', '50000000-0000-0000-0000-0000000000ad', NULL, 'wrong account')->'order'->>'status',
  'refunded', 'fulfilled order can be refunded');
SELECT extensions.throws_like(
  format($$SELECT public.rpc_store_order_action(%L, 'refund', '50000000-0000-0000-0000-0000000000ad', NULL, 'x')$$, pg_temp.oid('o2')),
  'INVALID_STATE_TRANSITION%', 'a failed (already refunded) order cannot be refunded again');
SELECT extensions.is(pg_temp.bal('50000000-0000-0000-0000-000000000001'), 30000::bigint, 'balance fully restored, never over-refunded');
SELECT extensions.is(pg_temp.ledger('50000000-0000-0000-0000-000000000001', 'store_refund'), 2, 'one refund ledger entry per order');
SELECT extensions.is((SELECT lifetime_earned FROM public.wallets WHERE user_id = '50000000-0000-0000-0000-000000000001'),
  30000::bigint, 'refunds do not inflate lifetime_earned');

-- ── Leaderboards ─────────────────────────────────────────────────────────────
SELECT pg_temp.mk_user('50000000-0000-0000-0000-000000000011', 's8_l1@jeetyo.test', 'Asha Top');
SELECT pg_temp.mk_user('50000000-0000-0000-0000-000000000012', 's8_l2@jeetyo.test', 'Bikash Second');
SELECT pg_temp.mk_user('50000000-0000-0000-0000-000000000013', 's8_l3@jeetyo.test', 'Chandra Fraud');
SELECT public.rpc_wallet_credit('50000000-0000-0000-0000-000000000011', 300, 'offerwall', NULL, 's8-l1');
SELECT public.rpc_wallet_credit('50000000-0000-0000-0000-000000000012', 100, 'offerwall', NULL, 's8-l2');
SELECT public.rpc_wallet_credit('50000000-0000-0000-0000-000000000013', 900, 'offerwall', NULL, 's8-l3');
UPDATE public.users SET fraud_score = 80 WHERE id = '50000000-0000-0000-0000-000000000013';

-- A board covering only this transaction's instant.
INSERT INTO public.leaderboards (id, name_en, period, metric, starts_at, ends_at, prize_pool) VALUES
  ('50000000-0000-0000-0000-0000000000b1', 'S8 Test Board', 'weekly', 'coins_earned', now(), now() + interval '1 millisecond',
   '[{"rank_from":1,"rank_to":1,"coins":500},{"rank_from":2,"rank_to":2,"coins":200}]');
SELECT public.rpc_leaderboard_recalculate('50000000-0000-0000-0000-0000000000b1');

SELECT extensions.results_eq(
  $$SELECT user_id::text, rank FROM public.leaderboard_entries
     WHERE leaderboard_id = '50000000-0000-0000-0000-0000000000b1' ORDER BY score DESC$$,
  $$VALUES ('50000000-0000-0000-0000-000000000013', NULL::int),
           ('50000000-0000-0000-0000-000000000011', 1),
           ('50000000-0000-0000-0000-000000000012', 2)$$,
  'ranked by coins earned; high-fraud user scored but unranked; refunds/admin credits ignored');
SELECT extensions.is(
  public.rpc_leaderboard_view('50000000-0000-0000-0000-0000000000b1', '50000000-0000-0000-0000-000000000012')->'top'->0->>'display_name',
  'Asha', 'public view exposes first name only');

INSERT INTO r SELECT 'close1', public.rpc_leaderboard_close('50000000-0000-0000-0000-0000000000b1');
SELECT extensions.is((SELECT (v->>'coins_paid')::int FROM r WHERE k = 'close1'), 700, 'prizes paid to ranks 1 and 2');
SELECT extensions.is(pg_temp.bal('50000000-0000-0000-0000-000000000011'), 800::bigint, 'rank 1 credited 500');
SELECT extensions.is(pg_temp.bal('50000000-0000-0000-0000-000000000013'), 900::bigint, 'ineligible user gets no prize');
SELECT extensions.is((public.rpc_leaderboard_close('50000000-0000-0000-0000-0000000000b1')->>'replayed')::boolean,
  true, 'closing twice is a replay');
SELECT extensions.is(
  (SELECT count(*)::int FROM public.ledger_entries WHERE source = 'leaderboard' AND reference_id = '50000000-0000-0000-0000-0000000000b1'),
  2, 'prize distribution is idempotent (exactly two prize credits)');
UPDATE public.leaderboard_entries SET claimed = false WHERE leaderboard_id = '50000000-0000-0000-0000-0000000000b1';
UPDATE public.leaderboards SET closed_at = NULL WHERE id = '50000000-0000-0000-0000-0000000000b1';
SELECT public.rpc_leaderboard_close('50000000-0000-0000-0000-0000000000b1');
SELECT extensions.is(pg_temp.bal('50000000-0000-0000-0000-000000000011'), 800::bigint,
  'even with claimed flags reset, the ledger idempotency key blocks a second payout');
SELECT extensions.is(
  (SELECT score FROM public.leaderboard_scores('coins_earned', now(), now() + interval '1 millisecond')
    WHERE user_id = '50000000-0000-0000-0000-000000000011'),
  300::bigint, 'prize coins do not count as earnings');
SELECT extensions.throws_like(
  $$SELECT public.rpc_leaderboard_close((SELECT id FROM public.leaderboards WHERE period = 'all_time' LIMIT 1))$$,
  'VALIDATION_ERROR%', 'all-time board never closes');
SELECT public.rpc_leaderboard_rollover();
SELECT extensions.is((public.rpc_leaderboard_rollover()->>'created')::int, 0, 'rollover is idempotent (no duplicate boards)');

-- ── Quests ───────────────────────────────────────────────────────────────────
SELECT extensions.throws_like(
  $$INSERT INTO public.quest_chains (title_en, steps, reward_coins) VALUES ('Bad', '[{"type":"fly_to_moon","target":1}]', 10)$$,
  'VALIDATION_ERROR: unknown quest step type%', 'quest steps must reference existing mission types');
INSERT INTO public.quest_chains (id, title_en, title_ne, steps, reward_coins) VALUES
  ('50000000-0000-0000-0000-0000000000c1', 'S8 Quest', 'S8 क्वेस्ट',
   '[{"type":"spin","target":2},{"type":"watch_video","target":3}]', 150);
INSERT INTO public.quest_chains (id, title_en, steps, reward_coins, start_date, end_date) VALUES
  ('50000000-0000-0000-0000-0000000000c2', 'S8 Old', '[{"type":"spin","target":1}]', 10, '2026-01-01', '2026-01-31');

SELECT extensions.throws_like(
  $$SELECT public.rpc_quest_claim('50000000-0000-0000-0000-000000000012', '50000000-0000-0000-0000-0000000000c1')$$,
  'NOT_COMPLETED: step 1 of 2%', 'claim before any step rejected');
INSERT INTO public.spin_claims_v2 (user_id, spin_date, spin_index, segment_label, coins_awarded) VALUES
  ('50000000-0000-0000-0000-000000000012', public.npt_date(now()), 900, 's8', 0),
  ('50000000-0000-0000-0000-000000000012', public.npt_date(now()), 901, 's8', 0);
SELECT extensions.throws_like(
  $$SELECT public.rpc_quest_claim('50000000-0000-0000-0000-000000000012', '50000000-0000-0000-0000-0000000000c1')$$,
  'NOT_COMPLETED: step 2 of 2%', 'claim with only step 1 done rejected');
INSERT INTO public.video_sessions (user_id, provider_id, external_session_id, videos_watched, coins_credited) VALUES
  ('50000000-0000-0000-0000-000000000012', 'hideout', 's8-v1', 3, 30);
SELECT extensions.is(
  (public.rpc_quest_claim('50000000-0000-0000-0000-000000000012', '50000000-0000-0000-0000-0000000000c1')->>'reward_coins')::int,
  150, 'all steps complete → reward credited');
SELECT extensions.throws_like(
  $$SELECT public.rpc_quest_claim('50000000-0000-0000-0000-000000000012', '50000000-0000-0000-0000-0000000000c1')$$,
  'ALREADY_CLAIMED%', 'quest reward can be claimed once');
SELECT extensions.is(pg_temp.ledger('50000000-0000-0000-0000-000000000012', 'quest'), 1, 'exactly one quest ledger credit');

-- Sequential: step 2 done but step 1 not → current_step stays 0
INSERT INTO public.video_sessions (user_id, provider_id, external_session_id, videos_watched, coins_credited) VALUES
  ('50000000-0000-0000-0000-000000000011', 'hideout', 's8-v2', 5, 50);
SELECT extensions.is(
  (SELECT (q->>'current_step')::int FROM jsonb_array_elements(public.rpc_quest_list('50000000-0000-0000-0000-000000000011')) q
    WHERE q->>'id' = '50000000-0000-0000-0000-0000000000c1'),
  0, 'chain is sequential: later step done does not advance current_step');
SELECT extensions.throws_like(
  $$SELECT public.rpc_quest_claim('50000000-0000-0000-0000-000000000012', '50000000-0000-0000-0000-0000000000c2')$$,
  'MISSION_EXPIRED%', 'ended quest cannot be claimed');

SELECT * FROM extensions.finish();
ROLLBACK;
