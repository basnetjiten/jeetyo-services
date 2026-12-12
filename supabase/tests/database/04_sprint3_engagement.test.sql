-- 04_sprint3_engagement.test.sql
-- Sprint 3: double claim rejected, streak +1 / reset after gap / continues past day 7,
-- spin daily cap + weight distribution, mission auto-progress, Asia/Kathmandu dates.

BEGIN;
SELECT extensions.plan(18);

CREATE FUNCTION pg_temp.mk_user(p_id uuid, p_email text, p_name text) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
  VALUES ('00000000-0000-0000-0000-000000000000', p_id, 'authenticated', 'authenticated', p_email,
    extensions.crypt('Password123!', extensions.gen_salt('bf')), now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    jsonb_build_object('full_name', p_name), now(), now());
$$;

SELECT pg_temp.mk_user('44000000-0000-0000-0000-000000000001', 's3_checkin@jeetyo.test', 'Checkin One');
SELECT pg_temp.mk_user('44000000-0000-0000-0000-000000000002', 's3_streak@jeetyo.test', 'Streak Two');
SELECT pg_temp.mk_user('44000000-0000-0000-0000-000000000003', 's3_gap@jeetyo.test', 'Gap Three');
SELECT pg_temp.mk_user('44000000-0000-0000-0000-000000000004', 's3_spin@jeetyo.test', 'Spin Four');
SELECT pg_temp.mk_user('44000000-0000-0000-0000-000000000005', 's3_wrap@jeetyo.test', 'Wrap Five');

-- ── Check-in ─────────────────────────────────────────────────────────────────
SELECT extensions.lives_ok(
  $$SELECT public.rpc_claim_checkin_v2('44000000-0000-0000-0000-000000000001')$$,
  'first check-in today succeeds'
);

SELECT extensions.throws_like(
  $$SELECT public.rpc_claim_checkin_v2('44000000-0000-0000-0000-000000000001')$$,
  'ALREADY_CLAIMED%',
  'double check-in on same NPT day is rejected'
);

SELECT extensions.is(
  (SELECT claim_date FROM public.checkin_claims_v2 WHERE user_id = '44000000-0000-0000-0000-000000000001'),
  (now() AT TIME ZONE 'Asia/Kathmandu')::date,
  'claim_date uses Asia/Kathmandu calendar date'
);

-- Streak continues when last check-in was yesterday (NPT)
INSERT INTO public.user_streaks (user_id, current_streak, longest_streak, last_checkin_date)
VALUES ('44000000-0000-0000-0000-000000000002', 5, 5, (now() AT TIME ZONE 'Asia/Kathmandu')::date - 1);

SELECT extensions.is(
  (public.rpc_claim_checkin_v2('44000000-0000-0000-0000-000000000002')->>'current_streak')::int,
  6,
  'streak increments when last check-in was yesterday'
);
SELECT extensions.is(
  (SELECT coins_awarded FROM public.checkin_claims_v2 WHERE user_id = '44000000-0000-0000-0000-000000000002'),
  40::bigint,
  'day 6 of the ladder pays 40 coins'
);

-- Streak resets after a gap
INSERT INTO public.user_streaks (user_id, current_streak, longest_streak, last_checkin_date)
VALUES ('44000000-0000-0000-0000-000000000003', 9, 9, (now() AT TIME ZONE 'Asia/Kathmandu')::date - 3);

SELECT extensions.is(
  (public.rpc_claim_checkin_v2('44000000-0000-0000-0000-000000000003')->>'current_streak')::int,
  1,
  'streak resets to 1 after a missed day'
);
SELECT extensions.is(
  (SELECT longest_streak FROM public.user_streaks WHERE user_id = '44000000-0000-0000-0000-000000000003'),
  9,
  'longest_streak is preserved after reset'
);

-- Streak keeps counting past day 7 while the reward ladder wraps
INSERT INTO public.user_streaks (user_id, current_streak, longest_streak, last_checkin_date)
VALUES ('44000000-0000-0000-0000-000000000005', 7, 7, (now() AT TIME ZONE 'Asia/Kathmandu')::date - 1);

SELECT extensions.results_eq(
  $$SELECT (r->>'current_streak')::int, (r->>'streak_day')::int
    FROM (SELECT public.rpc_claim_checkin_v2('44000000-0000-0000-0000-000000000005') AS r) x$$,
  $$VALUES (8, 1)$$,
  'day 8: current_streak=8, ladder wraps to streak_day=1'
);

SELECT extensions.is(
  (SELECT mp.progress_count FROM public.mission_progress mp
   JOIN public.missions_v2 m ON m.id = mp.mission_id
   WHERE mp.user_id = '44000000-0000-0000-0000-000000000005' AND m.type = 'checkin_streak'),
  8,
  'checkin_streak mission progress mirrors live streak'
);
SELECT extensions.ok(
  (SELECT mp.completed FROM public.mission_progress mp
   JOIN public.missions_v2 m ON m.id = mp.mission_id
   WHERE mp.user_id = '44000000-0000-0000-0000-000000000005' AND m.type = 'checkin_streak'),
  '7-day streak mission auto-completes at streak >= 7'
);

-- ── Spin ─────────────────────────────────────────────────────────────────────
SELECT extensions.is(
  (SELECT (value->>'daily_limit')::int FROM public.app_config WHERE key = 'spin_rules'),
  3,
  'spin daily limit configured as 3'
);

SELECT public.rpc_claim_spin_v2('44000000-0000-0000-0000-000000000004') FROM generate_series(1, 3);

SELECT extensions.throws_like(
  $$SELECT public.rpc_claim_spin_v2('44000000-0000-0000-0000-000000000004', 999)$$,
  'DAILY_CAP_REACHED%',
  '4th spin rejected; server config wins over caller-supplied limit'
);

SELECT extensions.is(
  (SELECT count(*)::int FROM public.spin_claims_v2
   WHERE user_id = '44000000-0000-0000-0000-000000000004'
     AND spin_date = (now() AT TIME ZONE 'Asia/Kathmandu')::date),
  3,
  'exactly 3 spin claims recorded for NPT today'
);

SELECT extensions.ok(
  (SELECT mp.completed FROM public.mission_progress mp
   JOIN public.missions_v2 m ON m.id = mp.mission_id
   WHERE mp.user_id = '44000000-0000-0000-0000-000000000004' AND m.type = 'spin'),
  'spin mission auto-progresses and completes'
);

SELECT extensions.ok(
  EXISTS (SELECT 1 FROM public.notifications
          WHERE user_id = '44000000-0000-0000-0000-000000000004' AND type = 'mission_complete'),
  'mission completion queues a mission_complete notification (Sprint 5 trigger)'
);

-- Weight distribution: raise the cap inside this transaction and spin 1200 times
UPDATE public.app_config SET value = '{"daily_limit": 5000}'::jsonb WHERE key = 'spin_rules';
SELECT public.rpc_claim_spin_v2('44000000-0000-0000-0000-000000000004') FROM generate_series(1, 1200);

SELECT extensions.ok(
  (WITH expected AS (
     SELECT label, weight::numeric / sum(weight) OVER () AS p FROM public.spin_configs WHERE is_active
   ), observed AS (
     SELECT segment_label AS label, count(*)::numeric / sum(count(*)) OVER () AS p
     FROM public.spin_claims_v2 WHERE user_id = '44000000-0000-0000-0000-000000000004'
     GROUP BY segment_label
   )
   SELECT max(abs(e.p - COALESCE(o.p, 0))) < 0.06 FROM expected e LEFT JOIN observed o USING (label)),
  'observed spin outcomes match configured weights within 6 percentage points'
);

SELECT extensions.ok(
  (SELECT count(DISTINCT segment_label) > 1 FROM public.spin_claims_v2
   WHERE user_id = '44000000-0000-0000-0000-000000000004'),
  'RNG produces more than one segment'
);

-- ── Daily maintenance ────────────────────────────────────────────────────────
SELECT public.expire_old_missions_and_reset_daily();
SELECT extensions.is(
  (SELECT mp.progress_count FROM public.mission_progress mp
   JOIN public.missions_v2 m ON m.id = mp.mission_id
   WHERE mp.user_id = '44000000-0000-0000-0000-000000000005' AND m.type = 'checkin_streak'),
  8,
  'daily reset does not wipe checkin_streak progress'
);

SELECT * FROM extensions.finish();
ROLLBACK;
