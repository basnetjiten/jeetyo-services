-- 06_sprint5_referrals_notifications.test.sql
-- Sprint 5: self-referral rejected, qualification threshold, 5% commission,
-- commission idempotency, no commission loops, excluded sources, quiet hours,
-- notification preferences + dedupe, withdrawal status notifications.
--
-- Chain: Z refers A, A refers B.  Z ← A ← B

BEGIN;
SELECT extensions.plan(30);

CREATE FUNCTION pg_temp.mk_user(p_id uuid, p_email text, p_name text) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
  VALUES ('00000000-0000-0000-0000-000000000000', p_id, 'authenticated', 'authenticated', p_email,
    extensions.crypt('Password123!', extensions.gen_salt('bf')), now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    jsonb_build_object('full_name', p_name), now(), now());
$$;

CREATE FUNCTION pg_temp.code(p_id uuid) RETURNS text
LANGUAGE sql AS $$ SELECT referral_code FROM public.users WHERE id = p_id $$;

CREATE FUNCTION pg_temp.balance(p_id uuid) RETURNS bigint
LANGUAGE sql AS $$ SELECT balance_cached FROM public.wallets WHERE user_id = p_id $$;

CREATE FUNCTION pg_temp.commissions(p_referrer uuid) RETURNS int
LANGUAGE sql AS $$ SELECT count(*)::int FROM public.referral_commissions WHERE referrer_id = p_referrer $$;

SELECT pg_temp.mk_user('46000000-0000-0000-0000-00000000000a', 's5_zed@jeetyo.test', 'Zed Top');
SELECT pg_temp.mk_user('46000000-0000-0000-0000-00000000000b', 's5_amy@jeetyo.test', 'Amy Middle');
SELECT pg_temp.mk_user('46000000-0000-0000-0000-00000000000c', 's5_bob@jeetyo.test', 'Bob Bottom');
SELECT pg_temp.mk_user('46000000-0000-0000-0000-00000000000d', 's5_dev@jeetyo.test', 'Dev Shared');

-- ── Apply validation ─────────────────────────────────────────────────────────
SELECT extensions.throws_like(
  format($$SELECT public.rpc_apply_referral('46000000-0000-0000-0000-00000000000b', %L)$$,
         pg_temp.code('46000000-0000-0000-0000-00000000000b')),
  'SELF_REFERRAL%',
  'own code rejected (self-referral)'
);

SELECT extensions.throws_like(
  $$SELECT public.rpc_apply_referral('46000000-0000-0000-0000-00000000000b', 'NOPE0000')$$,
  'INVALID_REFERRAL_CODE%',
  'unknown code rejected'
);

-- Shared device counts as self-referral
INSERT INTO public.user_devices (user_id, device_id_hash, platform) VALUES
  ('46000000-0000-0000-0000-00000000000d', 'same-device-hash', 'android'),
  ('46000000-0000-0000-0000-00000000000a', 'same-device-hash', 'android');
SELECT extensions.throws_like(
  format($$SELECT public.rpc_apply_referral('46000000-0000-0000-0000-00000000000d', %L)$$,
         pg_temp.code('46000000-0000-0000-0000-00000000000a')),
  'SELF_REFERRAL%',
  'referrer and referee on same device rejected'
);

-- Z refers A
SELECT extensions.lives_ok(
  format($$SELECT public.rpc_apply_referral('46000000-0000-0000-0000-00000000000b', %L)$$,
         lower(pg_temp.code('46000000-0000-0000-0000-00000000000a'))),
  'A applies Z''s code (case-insensitive)'
);

SELECT extensions.results_eq(
  $$SELECT status::text, (SELECT referred_by FROM public.users WHERE id = '46000000-0000-0000-0000-00000000000b')
    FROM public.referrals WHERE referred_id = '46000000-0000-0000-0000-00000000000b'$$,
  $$VALUES ('pending'::text, '46000000-0000-0000-0000-00000000000a'::uuid)$$,
  'referral created as pending and users.referred_by set'
);

SELECT extensions.is(
  pg_temp.balance('46000000-0000-0000-0000-00000000000b'),
  250::bigint,
  'referee bonus (250) credited'
);

SELECT extensions.throws_like(
  format($$SELECT public.rpc_apply_referral('46000000-0000-0000-0000-00000000000b', %L)$$,
         pg_temp.code('46000000-0000-0000-0000-00000000000c')),
  'ALREADY_REFERRED%',
  'second referral code rejected'
);

SELECT extensions.throws_like(
  format($$SELECT public.rpc_apply_referral('46000000-0000-0000-0000-00000000000a', %L)$$,
         pg_temp.code('46000000-0000-0000-0000-00000000000b')),
  'SELF_REFERRAL%',
  'circular referral (Z applies A''s code) rejected'
);

SELECT extensions.ok(
  EXISTS (SELECT 1 FROM public.notifications WHERE user_id = '46000000-0000-0000-0000-00000000000a' AND type = 'referral_join'),
  'referrer gets referral_join notification'
);

-- ── Qualification threshold (500 lifetime, excluding referral credits) ──────
SELECT public.rpc_wallet_credit('46000000-0000-0000-0000-00000000000b', 300, 'offerwall', NULL, 's5-a-1');
SELECT extensions.results_eq(
  $$SELECT (SELECT status::text FROM public.referrals WHERE referred_id = '46000000-0000-0000-0000-00000000000b'),
           pg_temp.commissions('46000000-0000-0000-0000-00000000000a')$$,
  $$VALUES ('pending'::text, 0)$$,
  '250 bonus + 300 earned: still pending (bonus does not count), no commission'
);

SELECT public.rpc_wallet_credit('46000000-0000-0000-0000-00000000000b', 200, 'offerwall', NULL, 's5-a-2');
SELECT extensions.is(
  (SELECT status::text FROM public.referrals WHERE referred_id = '46000000-0000-0000-0000-00000000000b'),
  'rewarded',
  'qualifies at 500 earned; first commission marks rewarded'
);
SELECT extensions.ok(
  (SELECT qualified_at IS NOT NULL FROM public.referrals WHERE referred_id = '46000000-0000-0000-0000-00000000000b'),
  'qualified_at set'
);
SELECT extensions.is(
  pg_temp.balance('46000000-0000-0000-0000-00000000000a'),
  10::bigint,
  'referrer Z earns 5% of the qualifying credit (200 → 10)'
);

-- Commission on subsequent earnings
SELECT public.rpc_wallet_credit('46000000-0000-0000-0000-00000000000b', 1000, 'mission', NULL, 's5-a-3');
SELECT extensions.is(
  pg_temp.balance('46000000-0000-0000-0000-00000000000a'),
  60::bigint,
  'Z earns 5% of 1000 → total 60'
);
SELECT extensions.is(
  (SELECT total_commission_coins FROM public.referrals WHERE referred_id = '46000000-0000-0000-0000-00000000000b'),
  60::bigint,
  'referrals.total_commission_coins tracks lifetime commission'
);

-- ── Idempotency ──────────────────────────────────────────────────────────────
SELECT extensions.is(
  (public.rpc_wallet_credit('46000000-0000-0000-0000-00000000000b', 1000, 'mission', NULL, 's5-a-3')->>'replayed')::boolean,
  true,
  'replayed credit is detected'
);
SELECT extensions.results_eq(
  $$SELECT pg_temp.commissions('46000000-0000-0000-0000-00000000000a'), pg_temp.balance('46000000-0000-0000-0000-00000000000a')$$,
  $$VALUES (2, 60::bigint)$$,
  'replayed credit does not pay commission twice'
);

SELECT public.process_referral_on_credit(l)
FROM public.ledger_entries l
WHERE l.user_id = '46000000-0000-0000-0000-00000000000b' AND l.idempotency_key = 's5-a-3';
SELECT extensions.results_eq(
  $$SELECT pg_temp.commissions('46000000-0000-0000-0000-00000000000a'), pg_temp.balance('46000000-0000-0000-0000-00000000000a')$$,
  $$VALUES (2, 60::bigint)$$,
  're-processing the same ledger entry is a no-op (UNIQUE source_ledger_id)'
);

-- ── Excluded sources ─────────────────────────────────────────────────────────
SELECT public.rpc_wallet_credit('46000000-0000-0000-0000-00000000000b', 1000, 'admin_adjustment', NULL, 's5-a-adm');
SELECT extensions.is(
  pg_temp.commissions('46000000-0000-0000-0000-00000000000a'),
  2,
  'admin_adjustment credits pay no commission'
);

-- ── No loops: A refers B; B's commission to A must not cascade to Z ──────────
SELECT public.rpc_apply_referral('46000000-0000-0000-0000-00000000000c', pg_temp.code('46000000-0000-0000-0000-00000000000b'));
SELECT public.rpc_wallet_credit('46000000-0000-0000-0000-00000000000c', 2000, 'offerwall', NULL, 's5-b-1');

SELECT extensions.is(
  pg_temp.commissions('46000000-0000-0000-0000-00000000000b'),
  1,
  'A earns commission from B (5% of 2000 = 100)'
);
SELECT extensions.is(
  (SELECT coins FROM public.referral_commissions WHERE referrer_id = '46000000-0000-0000-0000-00000000000b'),
  100::bigint,
  'commission amount is floor(5%)'
);
SELECT extensions.is(
  pg_temp.commissions('46000000-0000-0000-0000-00000000000a'),
  2,
  'A''s referral-sourced commission does NOT generate commission for Z (no recursion)'
);

-- ── Stats ────────────────────────────────────────────────────────────────────
SELECT extensions.results_eq(
  $$SELECT (s->>'total_referrals')::int, (s->>'qualified_referrals')::int, (s->>'lifetime_commission_coins')::bigint,
           jsonb_array_length(s->'referral_list'), s->'referral_list'->0->>'referred_name'
    FROM (SELECT public.rpc_referral_stats('46000000-0000-0000-0000-00000000000a') s) x$$,
  $$VALUES (1, 1, 60::bigint, 1, 'Amy'::text)$$,
  'referral stats: counts, lifetime commission, first-name-only list'
);

-- ── Quiet hours (Asia/Kathmandu) ─────────────────────────────────────────────
SELECT extensions.is(
  public.notification_push_schedule_at('22:00', '07:00', '2026-11-29 23:30:00+05:45'),
  '2026-11-30 07:00:00+05:45'::timestamptz,
  'overnight window, 23:30 NPT → deferred to 07:00 next day'
);
SELECT extensions.is(
  public.notification_push_schedule_at('22:00', '07:00', '2026-11-29 03:00:00+05:45'),
  '2026-11-29 07:00:00+05:45'::timestamptz,
  'overnight window, 03:00 NPT → deferred to 07:00 same day'
);
SELECT extensions.is(
  public.notification_push_schedule_at('22:00', '07:00', '2026-11-29 12:00:00+05:45'),
  '2026-11-29 12:00:00+05:45'::timestamptz,
  'outside quiet hours → send now'
);
SELECT extensions.is(
  public.notification_push_schedule_at('13:00', '15:00', '2026-11-29 08:00:00Z'),
  '2026-11-29 15:00:00+05:45'::timestamptz,
  'same-day window evaluated in NPT (08:00Z = 13:45 NPT → 15:00 NPT)'
);

-- ── Preferences + dedupe ─────────────────────────────────────────────────────
INSERT INTO public.push_tokens (user_id, platform, token) VALUES ('46000000-0000-0000-0000-00000000000d', 'android', 's5-token-d');
INSERT INTO public.notification_preferences (user_id, promo, quiet_hours_start, quiet_hours_end)
VALUES ('46000000-0000-0000-0000-00000000000d', false, NULL, NULL);

SELECT public.queue_notification('46000000-0000-0000-0000-00000000000d', 'promo', 'Sale', 'Big sale', '{}', NULL, NULL, 's5-promo');
SELECT public.queue_notification('46000000-0000-0000-0000-00000000000d', 'system', 'Notice', 'Maintenance', '{}', NULL, NULL, 's5-system');

SELECT extensions.results_eq(
  $$SELECT n.dedupe_key, array_agg(q.channel::text || ':' || q.status::text ORDER BY q.channel)
    FROM public.notifications n JOIN public.notification_queue q ON q.notification_id = n.id
    WHERE n.user_id = '46000000-0000-0000-0000-00000000000d'
    GROUP BY n.dedupe_key ORDER BY n.dedupe_key$$,
  $$VALUES ('s5-promo'::text, ARRAY['in_app:sent']), ('s5-system'::text, ARRAY['in_app:sent', 'push:queued'])$$,
  'promo opted out → in-app only; system always pushes; in-app always stored and sent'
);

SELECT extensions.ok(
  public.queue_notification('46000000-0000-0000-0000-00000000000d', 'system', 'Notice', 'Again', '{}', NULL, NULL, 's5-system') IS NULL,
  'same dedupe_key does not create a second notification'
);

-- ── Withdrawal status trigger ────────────────────────────────────────────────
INSERT INTO public.withdrawals (id, user_id, method, payout_account_snapshot, coins_amount, npr_amount, status)
VALUES ('46000000-0000-0000-0000-0000000000f1', '46000000-0000-0000-0000-00000000000d', 'esewa', '{}', 5000, 50, 'requested');
UPDATE public.withdrawals SET status = 'paid' WHERE id = '46000000-0000-0000-0000-0000000000f1';

SELECT extensions.is(
  (SELECT data->>'status' FROM public.notifications
   WHERE user_id = '46000000-0000-0000-0000-00000000000d' AND type = 'withdrawal_update' AND data->>'status' = 'paid'),
  'paid',
  'withdrawal status change queues withdrawal_update notification'
);

SELECT * FROM extensions.finish();
ROLLBACK;
