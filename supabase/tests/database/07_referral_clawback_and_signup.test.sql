-- 07_referral_clawback_and_signup.test.sql
-- Commission clawback on reversal (full, partial, replay, referee shortfall) and
-- automatic referral completion for users who sign up with a referral code.

BEGIN;
SELECT extensions.plan(13);

CREATE FUNCTION pg_temp.mk_user(p_id uuid, p_email text, p_meta jsonb) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
  VALUES ('00000000-0000-0000-0000-000000000000', p_id, 'authenticated', 'authenticated', p_email,
    extensions.crypt('Password123!', extensions.gen_salt('bf')), now(),
    '{"provider":"email","providers":["email"]}'::jsonb, p_meta, now(), now());
$$;
CREATE FUNCTION pg_temp.balance(p_id uuid) RETURNS bigint
LANGUAGE sql AS $$ SELECT balance_cached FROM public.wallets WHERE user_id = p_id $$;

-- Referrer R, then referee E signs up WITH R's code (no explicit /apply call)
SELECT pg_temp.mk_user('47000000-0000-0000-0000-00000000000a', 's7_ref@jeetyo.test', '{"full_name":"Rita Ref"}');
SELECT pg_temp.mk_user('47000000-0000-0000-0000-00000000000e', 's7_ee@jeetyo.test',
  jsonb_build_object('full_name', 'Eli Ee', 'referred_by_code',
    (SELECT referral_code FROM public.users WHERE id = '47000000-0000-0000-0000-00000000000a')));

-- ── Signup referral ──────────────────────────────────────────────────────────
SELECT extensions.results_eq(
  $$SELECT r.referrer_id, r.status::text FROM public.referrals r WHERE r.referred_id = '47000000-0000-0000-0000-00000000000e'$$,
  $$VALUES ('47000000-0000-0000-0000-00000000000a'::uuid, 'pending'::text)$$,
  'signup with referral code creates the referral row automatically'
);
SELECT extensions.is(pg_temp.balance('47000000-0000-0000-0000-00000000000e'), 250::bigint,
  'signup referee receives the bonus');

-- Disabled referrals: signup referred_by is cleared, signup still succeeds
UPDATE public.feature_flags SET enabled = false WHERE key = 'referrals_enabled';
SELECT pg_temp.mk_user('47000000-0000-0000-0000-00000000000f', 's7_off@jeetyo.test',
  jsonb_build_object('full_name', 'Off Flag', 'referred_by_code',
    (SELECT referral_code FROM public.users WHERE id = '47000000-0000-0000-0000-00000000000a')));
SELECT extensions.results_eq(
  $$SELECT (SELECT referred_by FROM public.users WHERE id = '47000000-0000-0000-0000-00000000000f'),
           EXISTS (SELECT 1 FROM public.referrals WHERE referred_id = '47000000-0000-0000-0000-00000000000f')$$,
  $$VALUES (NULL::uuid, false)$$,
  'invalid signup referral clears referred_by without blocking signup'
);
UPDATE public.feature_flags SET enabled = true WHERE key = 'referrals_enabled';

-- ── Clawback ─────────────────────────────────────────────────────────────────
-- Qualify E, then a 1000-coin postback credit → R earns 50
SELECT public.rpc_wallet_credit('47000000-0000-0000-0000-00000000000e', 500, 'offerwall', NULL, 'postback:cpx:s7-q');
SELECT public.rpc_wallet_credit('47000000-0000-0000-0000-00000000000e', 1000, 'offerwall', NULL, 'postback:cpx:s7-tx1');
SELECT extensions.is(pg_temp.balance('47000000-0000-0000-0000-00000000000a'), 75::bigint,
  'referrer earned 25 + 50 commission');

SELECT extensions.is(
  (public.rpc_process_postback_reversal('47000000-0000-0000-0000-00000000000e', 1000, 'offerwall', NULL,
     'postback:reversal:cpx:s7-tx1')->>'referral_clawback_coins')::bigint,
  50::bigint,
  'full reversal claws back the full commission'
);
SELECT extensions.is(pg_temp.balance('47000000-0000-0000-0000-00000000000a'), 25::bigint,
  'referrer balance reduced by clawback');
SELECT extensions.is(
  (SELECT total_commission_coins FROM public.referrals WHERE referred_id = '47000000-0000-0000-0000-00000000000e'),
  25::bigint,
  'referrals.total_commission_coins reduced'
);

SELECT public.rpc_process_postback_reversal('47000000-0000-0000-0000-00000000000e', 1000, 'offerwall', NULL,
  'postback:reversal:cpx:s7-tx1');
SELECT extensions.is(pg_temp.balance('47000000-0000-0000-0000-00000000000a'), 25::bigint,
  'replayed reversal does not claw back twice');

-- Partial reversal: 400 of a 1000 credit → 40% of 50 = 20
SELECT public.rpc_wallet_credit('47000000-0000-0000-0000-00000000000e', 1000, 'offerwall', NULL, 'postback:cpx:s7-tx2');
SELECT extensions.is(
  (public.rpc_process_postback_reversal('47000000-0000-0000-0000-00000000000e', 400, 'offerwall', NULL,
     'postback:reversal:cpx:s7-tx2')->>'referral_clawback_coins')::bigint,
  20::bigint,
  'partial reversal claws back proportionally'
);
SELECT extensions.is(
  (SELECT clawed_back_coins FROM public.referral_commissions rc
   JOIN public.ledger_entries l ON l.id = rc.source_ledger_id
   WHERE l.idempotency_key = 'postback:cpx:s7-tx2'),
  20::bigint,
  'clawed_back_coins recorded on the commission'
);

-- Referee shortfall: drain E's wallet, reverse → R is still clawed back
UPDATE public.wallets SET balance_cached = 0 WHERE user_id = '47000000-0000-0000-0000-00000000000e';
SELECT public.rpc_wallet_credit('47000000-0000-0000-0000-00000000000e', 200, 'offerwall', NULL, 'postback:cpx:s7-tx3');
UPDATE public.wallets SET balance_cached = 0 WHERE user_id = '47000000-0000-0000-0000-00000000000e';
SELECT extensions.is(
  (public.rpc_process_postback_reversal('47000000-0000-0000-0000-00000000000e', 200, 'offerwall', NULL,
     'postback:reversal:cpx:s7-tx3')->>'referral_clawback_coins')::bigint,
  10::bigint,
  'clawback applies even when the referee wallet cannot cover the reversal'
);

-- Referrer's own reversal (source=referral) never triggers a further clawback
SELECT extensions.ok(
  NOT EXISTS (SELECT 1 FROM public.referral_commissions rc
              JOIN public.ledger_entries l ON l.id = rc.source_ledger_id
              WHERE l.source = 'referral'),
  'no commission is ever based on a referral-sourced ledger entry'
);

SELECT extensions.ok(
  EXISTS (SELECT 1 FROM public.notifications
          WHERE user_id = '47000000-0000-0000-0000-00000000000a' AND data->>'event' = 'clawback'),
  'referrer is notified about clawback'
);

SELECT * FROM extensions.finish();
ROLLBACK;
