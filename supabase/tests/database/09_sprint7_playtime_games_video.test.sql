-- 09_sprint7_playtime_games_video.test.sql
-- Sprint 7: PlayTime validation (overlap, caps, emulator/root, idle, freshness),
-- game session duration validation + crediting, video reward idempotency + caps.

BEGIN;
SELECT extensions.plan(54);

CREATE FUNCTION pg_temp.mk_user(p_id uuid, p_email text) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
  VALUES ('00000000-0000-0000-0000-000000000000', p_id, 'authenticated', 'authenticated', p_email,
    extensions.crypt('Password123!', extensions.gen_salt('bf')), now(),
    '{"provider":"email","providers":["email"]}'::jsonb, '{"full_name":"S7 Tester"}'::jsonb, now(), now());
$$;
-- Session anchor: yesterday 02:00 NPT — always same play_date, never future, never stale (<48h).
CREATE FUNCTION pg_temp.t(p_offset_minutes int) RETURNS timestamptz
LANGUAGE sql AS $$
  SELECT ((date_trunc('day', now() AT TIME ZONE 'Asia/Kathmandu') - interval '1 day' + interval '2 hours')
          AT TIME ZONE 'Asia/Kathmandu') + make_interval(mins => p_offset_minutes)
$$;
CREATE FUNCTION pg_temp.s(p_pkg text, p_from int, p_to int, p_minutes int,
                          p_interactions int DEFAULT 25, p_idle int DEFAULT NULL) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object('package_name', p_pkg, 'started_at', pg_temp.t(p_from),
    'ended_at', pg_temp.t(p_to), 'minutes', p_minutes, 'interaction_count', p_interactions,
    'idle_minutes', p_idle))
$$;
CREATE FUNCTION pg_temp.sync1(p_user uuid, p_session jsonb, p_device jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE sql AS $$ SELECT public.rpc_playtime_sync(p_user, jsonb_build_array(p_session), 'custom', p_device) $$;
CREATE FUNCTION pg_temp.reason(p_res jsonb) RETURNS text
LANGUAGE sql AS $$ SELECT p_res->'sessions_rejected'->0->>'reason' $$;
CREATE FUNCTION pg_temp.bal(p_id uuid) RETURNS bigint
LANGUAGE sql AS $$ SELECT balance_cached FROM public.wallets WHERE user_id = p_id $$;

CREATE TEMP TABLE r (k text PRIMARY KEY, v jsonb);

-- Test catalog
INSERT INTO public.playtime_config (package_name, app_name, coins_per_minute, daily_cap_minutes, enabled) VALUES
  ('com.s7test.alpha', 'Alpha', 2, 60, true),
  ('com.s7test.beta', 'Beta', 1, 480, true),
  ('com.s7test.gamma', 'Gamma', 1, 480, true),
  ('com.s7test.off', 'Off', 1, 60, false);
UPDATE public.app_config SET value = value || '{"max_minutes_per_day": 480, "min_gap_minutes_per_package": 5}'::jsonb
 WHERE key = 'playtime_rules';

-- U1: clean Android device
SELECT pg_temp.mk_user('49000000-0000-0000-0000-000000000001', 's7_u1@jeetyo.test');
INSERT INTO public.user_devices (user_id, device_id_hash, platform)
VALUES ('49000000-0000-0000-0000-000000000001', 'dev-u1-clean-0001', 'android');

-- ── Happy path ───────────────────────────────────────────────────────────────
INSERT INTO r SELECT 'ok', pg_temp.sync1('49000000-0000-0000-0000-000000000001', pg_temp.s('com.s7test.alpha', 0, 30, 30));
SELECT extensions.is((SELECT (v->>'sessions_accepted')::int FROM r WHERE k = 'ok'), 1, 'valid session accepted');
SELECT extensions.is((SELECT (v->>'coins_credited')::int FROM r WHERE k = 'ok'), 60, 'coins = minutes × coins_per_minute (30 × 2)');
SELECT extensions.is(pg_temp.bal('49000000-0000-0000-0000-000000000001'), 60::bigint, 'wallet credited server-side');
SELECT extensions.is(
  (SELECT count(*)::int FROM public.ledger_entries WHERE user_id = '49000000-0000-0000-0000-000000000001' AND source = 'playtime'),
  1, 'ledger entry with source playtime');

-- ── Duplicate / overlap ──────────────────────────────────────────────────────
SELECT extensions.is(pg_temp.reason(pg_temp.sync1('49000000-0000-0000-0000-000000000001', pg_temp.s('com.s7test.alpha', 0, 30, 30))),
  'duplicate', 'retried session is not credited twice');
SELECT extensions.is(pg_temp.reason(pg_temp.sync1('49000000-0000-0000-0000-000000000001', pg_temp.s('com.s7test.beta', 10, 40, 30))),
  'overlapping_session', 'session overlapping an existing one (any app) rejected');
SELECT extensions.is(
  (SELECT count(*)::int FROM public.playtime_sessions WHERE user_id = '49000000-0000-0000-0000-000000000001'
     AND NOT validated AND fraud_flags ? 'overlapping_session'),
  1, 'rejected session stored with fraud flag for audit');
SELECT extensions.is(pg_temp.bal('49000000-0000-0000-0000-000000000001'), 60::bigint, 'duplicate/overlap do not change balance');

-- ── Frequency: max 1 session per package per 5 min ──────────────────────────
SELECT extensions.is(pg_temp.reason(pg_temp.sync1('49000000-0000-0000-0000-000000000001', pg_temp.s('com.s7test.alpha', 60, 63, 3))),
  NULL, 'short alpha session accepted');
SELECT extensions.is(pg_temp.reason(pg_temp.sync1('49000000-0000-0000-0000-000000000001', pg_temp.s('com.s7test.alpha', 63, 70, 7))),
  'too_frequent', 'second alpha session starting within 5 min rejected');

-- ── Per-package daily cap (alpha cap 60, used 33) ───────────────────────────
INSERT INTO r SELECT 'cap', pg_temp.sync1('49000000-0000-0000-0000-000000000001', pg_temp.s('com.s7test.alpha', 120, 160, 40));
SELECT extensions.is((SELECT (v->'accepted'->0->>'credited_minutes')::int FROM r WHERE k = 'cap'), 27,
  'session clamped to remaining package cap (60 - 33)');
SELECT extensions.ok((SELECT v->'accepted'->0->'flags' ? 'capped' FROM r WHERE k = 'cap'), 'clamped session flagged capped');
SELECT extensions.is(pg_temp.reason(pg_temp.sync1('49000000-0000-0000-0000-000000000001', pg_temp.s('com.s7test.alpha', 180, 190, 10))),
  'package_daily_cap_reached', 'package daily cap enforced');
SELECT extensions.is(pg_temp.reason(pg_temp.sync1('49000000-0000-0000-0000-000000000001', pg_temp.s('com.s7test.alpha', 240, 301, 61))),
  'exceeds_daily_cap', 'single session above package daily cap rejected');

-- ── Payload sanity ───────────────────────────────────────────────────────────
SELECT extensions.is(pg_temp.reason(pg_temp.sync1('49000000-0000-0000-0000-000000000001', pg_temp.s('com.s7test.beta', 320, 330, 20))),
  'minutes_exceed_duration', 'minutes larger than started→ended window rejected');
SELECT extensions.is(pg_temp.reason(pg_temp.sync1('49000000-0000-0000-0000-000000000001', pg_temp.s('com.s7test.off', 340, 350, 10))),
  'package_not_enabled', 'disabled package rejected');
SELECT extensions.is(pg_temp.reason(pg_temp.sync1('49000000-0000-0000-0000-000000000001', pg_temp.s('com.unknown.app', 340, 350, 10))),
  'package_not_enabled', 'unknown package rejected');
SELECT extensions.is(pg_temp.reason(pg_temp.sync1('49000000-0000-0000-0000-000000000001',
  jsonb_build_object('package_name', 'com.s7test.beta', 'started_at', now() + interval '1 hour',
                     'ended_at', now() + interval '2 hours', 'minutes', 30))),
  'future_session', 'future session rejected');
SELECT extensions.is(pg_temp.reason(pg_temp.sync1('49000000-0000-0000-0000-000000000001',
  jsonb_build_object('package_name', 'com.s7test.beta', 'started_at', now() - interval '72 hours',
                     'ended_at', now() - interval '71 hours', 'minutes', 30))),
  'stale_session', 'session older than 48h rejected');
SELECT extensions.is(pg_temp.reason(pg_temp.sync1('49000000-0000-0000-0000-000000000001',
  '{"package_name": "com.s7test.beta", "started_at": "nope", "minutes": 5}'::jsonb)),
  'invalid_payload', 'malformed session reported as invalid_payload');

-- ── Idle detection (client-reported) ─────────────────────────────────────────
SELECT extensions.is(pg_temp.reason(pg_temp.sync1('49000000-0000-0000-0000-000000000001', pg_temp.s('com.s7test.beta', 400, 430, 30, 0))),
  'idle', 'zero touch events → idle, rejected');
INSERT INTO r SELECT 'idle', pg_temp.sync1('49000000-0000-0000-0000-000000000001', pg_temp.s('com.s7test.beta', 440, 470, 30, 12, 10));
SELECT extensions.is((SELECT (v->'accepted'->0->>'credited_minutes')::int FROM r WHERE k = 'idle'), 20,
  'idle minutes deducted from credited minutes');
SELECT extensions.ok((SELECT v->'accepted'->0->'flags' ? 'idle_minutes_deducted' FROM r WHERE k = 'idle'), 'idle deduction flagged');
SELECT extensions.is(pg_temp.reason(pg_temp.sync1('49000000-0000-0000-0000-000000000001', pg_temp.s('com.s7test.beta', 480, 490, 10, 5, 10))),
  'idle', 'fully idle session rejected');

-- ── Device integrity ─────────────────────────────────────────────────────────
SELECT extensions.is(pg_temp.reason(pg_temp.sync1('49000000-0000-0000-0000-000000000001', pg_temp.s('com.s7test.beta', 500, 510, 10),
  '{"is_emulator": true}'::jsonb)), 'emulator', 'client-reported emulator rejected');
SELECT extensions.is(pg_temp.reason(pg_temp.sync1('49000000-0000-0000-0000-000000000001', pg_temp.s('com.s7test.beta', 500, 510, 10),
  '{"is_rooted": true}'::jsonb)), 'rooted', 'client-reported root rejected');
SELECT extensions.is(pg_temp.reason(pg_temp.sync1('49000000-0000-0000-0000-000000000001', pg_temp.s('com.s7test.beta', 500, 510, 10),
  '{"platform": "ios"}'::jsonb)), 'platform_not_supported', 'iOS cannot report PlayTime');

SELECT pg_temp.mk_user('49000000-0000-0000-0000-000000000002', 's7_u2@jeetyo.test');
INSERT INTO public.user_devices (user_id, device_id_hash, platform, is_emulator)
VALUES ('49000000-0000-0000-0000-000000000002', 'dev-u2-emulator-01', 'android', true);
SELECT extensions.is(pg_temp.reason(pg_temp.sync1('49000000-0000-0000-0000-000000000002', pg_temp.s('com.s7test.beta', 0, 30, 30))),
  'emulator', 'registered emulator device rejected server-side');
SELECT extensions.is(pg_temp.bal('49000000-0000-0000-0000-000000000002'), 0::bigint, 'emulator user earns nothing');

-- ── Mission progress ─────────────────────────────────────────────────────────
SELECT extensions.ok(
  (SELECT max(mp.progress_count) FROM public.mission_progress mp JOIN public.missions_v2 m ON m.id = mp.mission_id
    WHERE mp.user_id = '49000000-0000-0000-0000-000000000001' AND m.type = 'playtime_minutes') = 30 + 3 + 27 + 20,
  'playtime_minutes mission progress = total credited minutes');

-- ── 480 min/day across all apps (U3) ─────────────────────────────────────────
SELECT pg_temp.mk_user('49000000-0000-0000-0000-000000000003', 's7_u3@jeetyo.test');
SELECT extensions.is((pg_temp.sync1('49000000-0000-0000-0000-000000000003', pg_temp.s('com.s7test.beta', 0, 400, 400))->>'minutes_credited')::int,
  400, '400 minutes accepted');
INSERT INTO r SELECT 'tot', pg_temp.sync1('49000000-0000-0000-0000-000000000003', pg_temp.s('com.s7test.gamma', 410, 510, 100));
SELECT extensions.is((SELECT (v->'accepted'->0->>'credited_minutes')::int FROM r WHERE k = 'tot'), 80,
  'second app clamped to 480 min/day total');
SELECT extensions.is(pg_temp.reason(pg_temp.sync1('49000000-0000-0000-0000-000000000003', pg_temp.s('com.s7test.gamma', 520, 530, 10))),
  'daily_total_cap_reached', '480 min/day total enforced');

-- ── Batch + account guards ───────────────────────────────────────────────────
SELECT extensions.throws_like(
  $$SELECT public.rpc_playtime_sync('49000000-0000-0000-0000-000000000003',
      (SELECT jsonb_agg(pg_temp.s('com.s7test.beta', g * 2, g * 2 + 1, 1)) FROM generate_series(1, 51) g))$$,
  'VALIDATION_ERROR%', 'more than 50 sessions per sync rejected');
UPDATE public.users SET status = 'banned' WHERE id = '49000000-0000-0000-0000-000000000002';
SELECT extensions.throws_like(
  $$SELECT pg_temp.sync1('49000000-0000-0000-0000-000000000002', pg_temp.s('com.s7test.beta', 0, 30, 30))$$,
  'ACCOUNT_BANNED%', 'banned user cannot sync');

-- ── Games ────────────────────────────────────────────────────────────────────
INSERT INTO public.game_catalog (id, external_game_id, title, game_url, sort_order) VALUES
  ('49000000-0000-0000-0000-0000000000a1', 's7-game-1', 'S7 Runner', 'https://games.example/s7-1', 1);
INSERT INTO public.game_catalog (id, external_game_id, title, game_url, active) VALUES
  ('49000000-0000-0000-0000-0000000000a2', 's7-game-2', 'S7 Hidden', 'https://games.example/s7-2', false);
UPDATE public.app_config SET value = value || '{"coins_per_minute": 2, "daily_coin_cap": 300}'::jsonb WHERE key = 'game_rules';

SELECT extensions.throws_like(
  $$SELECT public.rpc_game_session_start('49000000-0000-0000-0000-000000000001', '49000000-0000-0000-0000-0000000000a2')$$,
  'NOT_FOUND%', 'inactive game cannot be started');

INSERT INTO r SELECT 'g1', public.rpc_game_session_start('49000000-0000-0000-0000-000000000001', '49000000-0000-0000-0000-0000000000a1');
SELECT extensions.is((SELECT status::text FROM public.game_sessions WHERE id = (SELECT (v->>'session_id')::uuid FROM r WHERE k = 'g1')),
  'active', 'start creates an active session');
UPDATE public.game_sessions SET started_at = now() - interval '10 minutes' WHERE id = (SELECT (v->>'session_id')::uuid FROM r WHERE k = 'g1');
SELECT extensions.is(
  public.rpc_game_session_end('49000000-0000-0000-0000-000000000001', (SELECT (v->>'session_id')::uuid FROM r WHERE k = 'g1'), 10, 0)->>'reason',
  'duration_too_short', 'duration < 30s rejected');
SELECT extensions.is(
  (public.rpc_game_session_end('49000000-0000-0000-0000-000000000001', (SELECT (v->>'session_id')::uuid FROM r WHERE k = 'g1'), 300, 0)->>'replayed')::boolean,
  true, 'ending a closed session is an idempotent replay');

INSERT INTO r SELECT 'g2', public.rpc_game_session_start('49000000-0000-0000-0000-000000000001', '49000000-0000-0000-0000-0000000000a1');
UPDATE public.game_sessions SET started_at = now() - interval '2 hours' WHERE id = (SELECT (v->>'session_id')::uuid FROM r WHERE k = 'g2');
SELECT extensions.is(
  public.rpc_game_session_end('49000000-0000-0000-0000-000000000001', (SELECT (v->>'session_id')::uuid FROM r WHERE k = 'g2'), 4000, 0)->>'reason',
  'duration_too_long', 'duration > 3600s rejected');

INSERT INTO r SELECT 'g3', public.rpc_game_session_start('49000000-0000-0000-0000-000000000001', '49000000-0000-0000-0000-0000000000a1');
SELECT extensions.is(
  public.rpc_game_session_end('49000000-0000-0000-0000-000000000001', (SELECT (v->>'session_id')::uuid FROM r WHERE k = 'g3'), 300, 0)->>'reason',
  'duration_exceeds_elapsed', 'reported duration longer than wall-clock elapsed rejected');

INSERT INTO r SELECT 'g4', public.rpc_game_session_start('49000000-0000-0000-0000-000000000001', '49000000-0000-0000-0000-0000000000a1');
UPDATE public.game_sessions SET started_at = now() - interval '10 minutes' WHERE id = (SELECT (v->>'session_id')::uuid FROM r WHERE k = 'g4');
SELECT extensions.throws_like(
  format($$SELECT public.rpc_game_session_end('49000000-0000-0000-0000-000000000003', %L, 300, 0)$$,
         (SELECT v->>'session_id' FROM r WHERE k = 'g4')),
  'NOT_FOUND%', 'another user cannot end my session');
INSERT INTO r SELECT 'g4end', public.rpc_game_session_end('49000000-0000-0000-0000-000000000001', (SELECT (v->>'session_id')::uuid FROM r WHERE k = 'g4'), 300, 2);
SELECT extensions.is((SELECT (v->>'coins_credited')::int FROM r WHERE k = 'g4end'), 10, 'valid 300s session → 300/60 × 2 = 10 coins');
SELECT extensions.is(
  (SELECT count(*)::int FROM public.ledger_entries WHERE user_id = '49000000-0000-0000-0000-000000000001' AND source = 'game'),
  1, 'exactly one game ledger credit (rejected sessions pay nothing)');
SELECT extensions.ok(
  (SELECT max(mp.progress_count) FROM public.mission_progress mp JOIN public.missions_v2 m ON m.id = mp.mission_id
    WHERE mp.user_id = '49000000-0000-0000-0000-000000000001' AND m.type = 'play_games') = 1,
  'play_games mission progressed by completed session only');

-- daily coin cap
UPDATE public.app_config SET value = value || '{"daily_coin_cap": 15}'::jsonb WHERE key = 'game_rules';
INSERT INTO r SELECT 'g5', public.rpc_game_session_start('49000000-0000-0000-0000-000000000001', '49000000-0000-0000-0000-0000000000a1');
UPDATE public.game_sessions SET started_at = now() - interval '10 minutes' WHERE id = (SELECT (v->>'session_id')::uuid FROM r WHERE k = 'g5');
SELECT extensions.is(
  (public.rpc_game_session_end('49000000-0000-0000-0000-000000000001', (SELECT (v->>'session_id')::uuid FROM r WHERE k = 'g5'), 300, 0)->>'coins_credited')::int,
  5, 'game daily coin cap clamps credit (15 - 10)');

-- superseding + expiry
INSERT INTO r SELECT 'g6', public.rpc_game_session_start('49000000-0000-0000-0000-000000000001', '49000000-0000-0000-0000-0000000000a1');
INSERT INTO r SELECT 'g7', public.rpc_game_session_start('49000000-0000-0000-0000-000000000001', '49000000-0000-0000-0000-0000000000a1');
SELECT extensions.is((SELECT status::text FROM public.game_sessions WHERE id = (SELECT (v->>'session_id')::uuid FROM r WHERE k = 'g6')),
  'expired', 'starting a new game abandons the previous open session');
UPDATE public.game_sessions SET started_at = now() - interval '3 hours' WHERE id = (SELECT (v->>'session_id')::uuid FROM r WHERE k = 'g7');
SELECT extensions.ok((public.rpc_expire_stale_sessions()->>'expired_game_sessions')::int >= 1, 'cron expires stale open sessions');
SELECT extensions.is((SELECT status::text FROM public.game_sessions WHERE id = (SELECT (v->>'session_id')::uuid FROM r WHERE k = 'g7')),
  'expired', 'stale session marked expired');

-- ── Video rewards ────────────────────────────────────────────────────────────
INSERT INTO public.postback_events (id, provider_code, provider_tx_id, payout_coins, status)
VALUES ('49000000-0000-0000-0000-0000000000b1', 'hideout', 's7-vid-1', 0, 'received'),
       ('49000000-0000-0000-0000-0000000000b2', 'hideout', 's7-vid-2', 0, 'received');
INSERT INTO r SELECT 'v1', public.rpc_video_reward_credit('49000000-0000-0000-0000-0000000000b1',
  '49000000-0000-0000-0000-000000000003', 'hideout', 's7-vid-1', 3, 6, 50);
SELECT extensions.is((SELECT v->>'status' FROM r WHERE k = 'v1'), 'credited', 'video reward credited');
SELECT extensions.is(
  (SELECT status FROM public.postback_events WHERE id = '49000000-0000-0000-0000-0000000000b1'),
  'credited', 'postback event marked credited with ledger link');
SELECT extensions.is(
  public.rpc_video_reward_credit('49000000-0000-0000-0000-0000000000b1', '49000000-0000-0000-0000-000000000003',
    'hideout', 's7-vid-1', 3, 6, 50)->>'status',
  'duplicate', 'same provider session is idempotent');
SELECT extensions.is(
  (SELECT count(*)::int FROM public.ledger_entries WHERE user_id = '49000000-0000-0000-0000-000000000003' AND source = 'video'),
  1, 'duplicate video callback does not double-credit');
SELECT extensions.is(
  (public.rpc_video_reward_credit('49000000-0000-0000-0000-0000000000b2', '49000000-0000-0000-0000-000000000003',
    'hideout', 's7-vid-2', 1, 2, 1000)->>'coins_credited')::int,
  450, 'video daily coin cap clamps credit (500 - 50)');

SELECT * FROM extensions.finish();
ROLLBACK;
