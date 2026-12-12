-- 20261129000001_sprint3_engagement.sql (was 0003_engagement.sql; renumbered: version 0003 collided with 0003_seed_defaults)
-- Sprint 3: Check-in + Spin + Missions (Server-Authoritative)
-- New tables alongside existing for rollback safety

-- ─── 1. New Enum for Mission Types ───────────────────────────────────────────────
DO $$ BEGIN
  CREATE TYPE public.mission_type_enum AS ENUM (
    'watch_ads',
    'complete_survey',
    'complete_offer',
    'playtime_minutes',
    'play_games',
    'checkin_streak',
    'refer_friend',
    'watch_video',
    'spend_coins',
    'spin'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ─── 2. Check-in Claims v2 ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.checkin_claims_v2 (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  claim_date date NOT NULL,
  streak_day integer NOT NULL CHECK (streak_day BETWEEN 1 AND 30),
  coins_awarded bigint NOT NULL CHECK (coins_awarded >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, claim_date)
);

CREATE INDEX IF NOT EXISTS idx_checkin_claims_v2_user_date ON public.checkin_claims_v2 (user_id, claim_date DESC);

-- ─── 3. Spin Claims v2 (Denormalized, Server-Authoritative) ──────────────────────
CREATE TABLE IF NOT EXISTS public.spin_claims_v2 (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  spin_date date NOT NULL,
  spin_index integer NOT NULL CHECK (spin_index >= 0),
  segment_label text NOT NULL,
  coins_awarded bigint NOT NULL CHECK (coins_awarded >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, spin_date, spin_index)
);

CREATE INDEX IF NOT EXISTS idx_spin_claims_v2_user_date ON public.spin_claims_v2 (user_id, spin_date);

-- ─── 4. Missions v2 (New Mission Type System) ────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.missions_v2 (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title_en text NOT NULL,
  title_ne text,
  description_en text,
  description_ne text,
  type public.mission_type_enum NOT NULL,
  target_count integer NOT NULL CHECK (target_count > 0),
  reward_coins bigint NOT NULL CHECK (reward_coins > 0),
  active boolean NOT NULL DEFAULT true,
  start_date date NOT NULL DEFAULT (now() AT TIME ZONE 'Asia/Kathmandu')::date,
  end_date date,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_missions_v2_type_active ON public.missions_v2 (type, active);
CREATE INDEX IF NOT EXISTS idx_missions_v2_dates ON public.missions_v2 (start_date, end_date);

-- ─── 5. Mission Progress (Tracks User Progress Toward Mission Completion) ────────
CREATE TABLE IF NOT EXISTS public.mission_progress (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  mission_id uuid NOT NULL REFERENCES public.missions_v2(id) ON DELETE CASCADE,
  progress_count integer NOT NULL DEFAULT 0 CHECK (progress_count >= 0),
  completed boolean NOT NULL DEFAULT false,
  claimed boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, mission_id)
);

CREATE INDEX IF NOT EXISTS idx_mission_progress_user ON public.mission_progress (user_id);
CREATE INDEX IF NOT EXISTS idx_mission_progress_mission ON public.mission_progress (mission_id);

-- ─── 6. User Streaks (Denormalized Streak Tracking) ──────────────────────────────
CREATE TABLE IF NOT EXISTS public.user_streaks (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  current_streak integer NOT NULL DEFAULT 0 CHECK (current_streak >= 0),
  longest_streak integer NOT NULL DEFAULT 0 CHECK (longest_streak >= 0),
  last_checkin_date date,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ─── 7. Enable RLS ───────────────────────────────────────────────────────────────
ALTER TABLE public.checkin_claims_v2 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.spin_claims_v2 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.missions_v2 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mission_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_streaks ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.checkin_claims_v2 FROM anon;
REVOKE ALL ON public.spin_claims_v2 FROM anon;
REVOKE ALL ON public.missions_v2 FROM anon;
REVOKE ALL ON public.mission_progress FROM anon;
REVOKE ALL ON public.user_streaks FROM anon;

-- Policies (service_role bypasses RLS, authenticated users read own data)
DROP POLICY IF EXISTS checkin_claims_v2_read_own ON public.checkin_claims_v2;
CREATE POLICY checkin_claims_v2_read_own ON public.checkin_claims_v2 FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS spin_claims_v2_read_own ON public.spin_claims_v2;
CREATE POLICY spin_claims_v2_read_own ON public.spin_claims_v2 FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS missions_v2_read_active ON public.missions_v2;
CREATE POLICY missions_v2_read_active ON public.missions_v2 FOR SELECT TO authenticated USING (active = true);

DROP POLICY IF EXISTS mission_progress_read_own ON public.mission_progress;
CREATE POLICY mission_progress_read_own ON public.mission_progress FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS user_streaks_read_own ON public.user_streaks;
CREATE POLICY user_streaks_read_own ON public.user_streaks FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id);

-- ─── 8. Updated Check-in Config (7-Day Escalating: 10,15,20,25,30,40,100) ────────
-- Upsert (no DELETE): the ladder is exactly days 1-7, so every existing row is overwritten.
INSERT INTO public.checkin_configs (day_number, reward_coins, is_bonus) VALUES
  (1, 10, false),
  (2, 15, false),
  (3, 20, false),
  (4, 25, false),
  (5, 30, false),
  (6, 40, false),
  (7, 100, true)
ON CONFLICT (day_number) DO UPDATE SET reward_coins = EXCLUDED.reward_coins, is_bonus = EXCLUDED.is_bonus;

-- ─── 9. Update Spin Config Daily Limit to 3 ──────────────────────────────────────
-- Authoritative: rpc_claim_spin_v2 reads this; API env SPIN_DAILY_LIMIT is no longer used.
INSERT INTO public.app_config (key, value) VALUES ('spin_rules', '{"daily_limit": 3}'::jsonb)
ON CONFLICT (key) DO UPDATE SET value = public.app_config.value || '{"daily_limit": 3}'::jsonb, updated_at = now();

-- ─── 10. Seed Missions v2 ────────────────────────────────────────────────────────
INSERT INTO public.missions_v2 (title_en, title_ne, description_en, description_ne, type, target_count, reward_coins, active, start_date, end_date) VALUES
  -- Daily Check-in Streak
  ('7-Day Check-in Streak', '७ दिन चेक-इन स्ट्रिक', 'Complete check-in for 7 consecutive days', '७ दिन सम्म निरन्तर चेक-इन गर्नुहोस्', 'checkin_streak', 7, 500, true, '2026-01-01', NULL),
  -- Daily Spin
  ('Spin the Wheel Daily', 'दैनिक ह्वील घुमाउनुहोस्', 'Use at least one spin today', 'आज कम्तिमा एक स्पिन प्रयोग गर्नुहोस्', 'spin', 1, 50, true, '2026-01-01', NULL),
  -- Watch Video/Ads
  ('Watch 3 Videos', '३ भिडियो हेर्नुहोस्', 'Watch 3 rewarded videos', '३ पुरस्कार सहित भिडियो हेर्नुहोस्', 'watch_video', 3, 100, true, '2026-01-01', NULL),
  -- Complete Survey
  ('Complete a Survey', 'सर्वे पूरा गर्नुहोस्', 'Finish one survey from offerwall', 'अफरवालबाट एक सर्वे समाप्त गर्नुहोस्', 'complete_survey', 1, 200, true, '2026-01-01', NULL),
  -- Complete Offer
  ('Complete an Offer', 'अफर पूरा गर्नुहोस्', 'Finish one offer from offerwall', 'अफरवालबाट एक अफर समाप्त गर्नुहोस्', 'complete_offer', 1, 300, true, '2026-01-01', NULL),
  -- Refer Friend
  ('Refer a Friend', 'मित्र रेफर गर्नुहोस्', 'Invite a friend who completes KYC', 'केवाईसी पूरा गर्ने मित्र आमन्त्रण गर्नुहोस्', 'refer_friend', 1, 500, true, '2026-01-01', NULL),
  -- Spend Coins
  ('Spend 1000 Coins', '१००० सिक्का खर्च गर्नुहोस्', 'Make a purchase in the store', 'स्टोरमा खरिद गर्नुहोस्', 'spend_coins', 1000, 100, true, '2026-01-01', NULL)
ON CONFLICT DO NOTHING;

-- ─── 11. RPC: Claim Check-in v2 ──────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.rpc_claim_checkin_v2(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Kathmandu')::date;
  v_yesterday date := ((now() AT TIME ZONE 'Asia/Kathmandu')::date - 1);
  v_existing public.checkin_claims_v2%ROWTYPE;
  v_streak_day int;
  v_max_day int;
  v_reward bigint;
  v_next_reward bigint;
  v_claim public.checkin_claims_v2%ROWTYPE;
  v_credit jsonb;
  v_streak public.user_streaks%ROWTYPE;
  v_current_streak int;
BEGIN
  -- Check user status
  IF EXISTS (SELECT 1 FROM public.users WHERE id = p_user_id AND status <> 'active') THEN
    RAISE EXCEPTION 'ACCOUNT_NOT_ACTIVE: user account is not active';
  END IF;

  -- Check already claimed today
  SELECT * INTO v_existing
  FROM public.checkin_claims_v2
  WHERE user_id = p_user_id AND claim_date = v_today;

  IF FOUND THEN
    RAISE EXCEPTION 'ALREADY_CLAIMED: today (%) check-in already claimed', v_today;
  END IF;

  -- Get max streak day from config
  SELECT COALESCE(MAX(day_number), 7) INTO v_max_day FROM public.checkin_configs;

  -- Consecutive-day streak: +1 if last check-in was yesterday, else reset to 1.
  -- The reward ladder cycles every v_max_day days; current_streak keeps counting.
  SELECT * INTO v_streak FROM public.user_streaks WHERE user_id = p_user_id FOR UPDATE;
  IF FOUND AND v_streak.last_checkin_date = v_yesterday THEN
    v_current_streak := v_streak.current_streak + 1;
  ELSE
    v_current_streak := 1;
  END IF;
  v_streak_day := ((v_current_streak - 1) % v_max_day) + 1;

  -- Get reward for this streak day
  SELECT reward_coins INTO v_reward
  FROM public.checkin_configs
  WHERE day_number = v_streak_day;

  IF v_reward IS NULL THEN
    v_reward := 10; -- fallback
  END IF;

  -- Get next day's reward for response
  SELECT reward_coins INTO v_next_reward
  FROM public.checkin_configs
  WHERE day_number = CASE WHEN v_streak_day >= v_max_day THEN 1 ELSE v_streak_day + 1 END;

  IF v_next_reward IS NULL THEN
    v_next_reward := 10;
  END IF;

  -- Insert claim
  INSERT INTO public.checkin_claims_v2 (user_id, claim_date, streak_day, coins_awarded)
  VALUES (p_user_id, v_today, v_streak_day, v_reward)
  RETURNING * INTO v_claim;

  -- Credit wallet
  v_credit := public.rpc_wallet_credit(
    p_user_id,
    v_reward,
    'checkin',
    v_claim.id::text,
    'checkin:' || v_today::text,
    'Daily check-in streak day ' || v_streak_day,
    jsonb_build_object('streak_day', v_streak_day, 'claim_date', v_today)
  );

  -- Update user_streaks (upsert)
  INSERT INTO public.user_streaks (user_id, current_streak, longest_streak, last_checkin_date, updated_at)
  VALUES (p_user_id, v_current_streak, v_current_streak, v_today, now())
  ON CONFLICT (user_id) DO UPDATE SET
    current_streak = EXCLUDED.current_streak,
    longest_streak = GREATEST(user_streaks.longest_streak, EXCLUDED.current_streak),
    last_checkin_date = EXCLUDED.last_checkin_date,
    updated_at = now()
  RETURNING * INTO v_streak;

  -- Update mission progress for checkin_streak missions
  -- checkin_streak missions track the live streak (absolute), not a daily increment
  PERFORM public.rpc_update_mission_progress(p_user_id, 'checkin_streak'::public.mission_type_enum, 1, v_current_streak);

  RETURN jsonb_build_object(
    'streak_day', v_streak_day,
    'current_streak', v_current_streak,
    'coins_awarded', v_reward,
    'next_reward', v_next_reward,
    'wallet', v_credit->'wallet',
    'ledger_entry', v_credit->'ledger_entry'
  );
END;
$$;

-- ─── 12. RPC: Claim Spin v2 (Server-Side Weighted RNG) ───────────────────────────
CREATE OR REPLACE FUNCTION public.rpc_claim_spin_v2(p_user_id uuid, p_daily_limit int DEFAULT 3)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Kathmandu')::date;
  v_wallet public.wallets%ROWTYPE;
  v_spins_today int;
  v_total_weight bigint;
  v_roll bigint;
  v_segment public.spin_configs%ROWTYPE;
  v_claim public.spin_claims_v2%ROWTYPE;
  v_credit jsonb;
  v_segments public.spin_configs[];
  v_cumulative_weight bigint := 0;
  v_i int;
  v_limit int;
BEGIN
  -- Daily limit is server config (app_config.spin_rules.daily_limit); param is fallback only
  SELECT (value->>'daily_limit')::int INTO v_limit FROM public.app_config WHERE key = 'spin_rules';
  v_limit := COALESCE(v_limit, p_daily_limit, 3);

  -- Check user status
  IF EXISTS (SELECT 1 FROM public.users WHERE id = p_user_id AND status <> 'active') THEN
    RAISE EXCEPTION 'ACCOUNT_NOT_ACTIVE: user account is not active';
  END IF;

  -- Serialize spins per user via wallet row lock
  SELECT * INTO v_wallet FROM public.wallets WHERE user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: wallet not found';
  END IF;

  -- Count spins used today
  SELECT COUNT(*) INTO v_spins_today
  FROM public.spin_claims_v2
  WHERE user_id = p_user_id AND spin_date = v_today;

  IF v_spins_today >= v_limit THEN
    RAISE EXCEPTION 'DAILY_CAP_REACHED: max % spins reached for today', v_limit;
  END IF;

  -- Fetch active segments into array for weighted selection
  SELECT array_agg(s ORDER BY s.sort_order) INTO v_segments
  FROM public.spin_configs s
  WHERE s.is_active = true;

  IF v_segments IS NULL OR array_length(v_segments, 1) = 0 THEN
    RAISE EXCEPTION 'NOT_FOUND: no active spin segments configured';
  END IF;

  -- Calculate total weight
  SELECT SUM(s.weight)::bigint INTO v_total_weight
  FROM unnest(v_segments) AS s;

  IF v_total_weight <= 0 THEN
    RAISE EXCEPTION 'INVALID_WEIGHT_CONFIG: total weight must be positive';
  END IF;

  -- Crypto-grade random roll [0, total_weight)
  -- 56 random bits -> non-negative bigint (bytea has no direct cast to bigint);
  -- modulo bias is negligible for weight totals far below 2^56.
  v_roll := (('x' || encode(extensions.gen_random_bytes(7), 'hex'))::bit(56)::bigint) % v_total_weight;

  -- Weighted selection
  v_cumulative_weight := 0;
  FOR v_i IN 1..array_length(v_segments, 1) LOOP
    v_cumulative_weight := v_cumulative_weight + v_segments[v_i].weight;
    IF v_roll < v_cumulative_weight THEN
      v_segment := v_segments[v_i];
      EXIT;
    END IF;
  END LOOP;

  -- Fallback to last segment
  IF v_segment.id IS NULL THEN
    v_segment := v_segments[array_length(v_segments, 1)];
  END IF;

  -- Determine spin_index (1-based for the day)
  v_spins_today := v_spins_today + 1;

  -- Insert claim with denormalized segment data
  INSERT INTO public.spin_claims_v2 (user_id, spin_date, spin_index, segment_label, coins_awarded)
  VALUES (p_user_id, v_today, v_spins_today, v_segment.label, v_segment.reward_coins)
  RETURNING * INTO v_claim;

  -- Credit wallet if reward > 0
  IF v_segment.reward_coins > 0 THEN
    v_credit := public.rpc_wallet_credit(
      p_user_id,
      v_segment.reward_coins,
      'spin',
      v_claim.id::text,
      'spin:' || v_claim.id::text,
      'Spin wheel win: ' || v_segment.label,
      jsonb_build_object('segment_index', v_spins_today, 'label', v_segment.label, 'reward_coins', v_segment.reward_coins)
    );
    v_wallet := jsonb_populate_record(NULL::public.wallets, v_credit->'wallet');
  END IF;

  -- Update mission progress for spin missions
  PERFORM public.rpc_update_mission_progress(p_user_id, 'spin'::public.mission_type_enum, 1);

  RETURN jsonb_build_object(
    'segment_index', v_spins_today,
    'segment_label', v_segment.label,
    'coins_awarded', v_segment.reward_coins,
    'spins_remaining', GREATEST(0, v_limit - v_spins_today),
    'daily_limit', v_limit,
    'wallet', to_jsonb(v_wallet)
  );
END;
$$;

-- ─── 13. RPC: Update Mission Progress ────────────────────────────────────────────
-- Applies to every active, in-date mission of p_mission_type.
-- p_set_to (optional): set progress to this absolute value instead of incrementing
-- (used for checkin_streak, which mirrors the live streak). Claimed rows are left alone.
CREATE OR REPLACE FUNCTION public.rpc_update_mission_progress(
  p_user_id uuid,
  p_mission_type public.mission_type_enum,
  p_increment int DEFAULT 1,
  p_set_to int DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Kathmandu')::date;
  v_mission public.missions_v2%ROWTYPE;
  v_prev public.mission_progress%ROWTYPE;
  v_progress public.mission_progress%ROWTYPE;
  v_results jsonb := '[]'::jsonb;
  v_just_completed boolean;
BEGIN
  IF p_set_to IS NULL AND (p_increment IS NULL OR p_increment <= 0) THEN
    RAISE EXCEPTION 'INVALID_INCREMENT: must be positive';
  END IF;
  IF p_set_to IS NOT NULL AND p_set_to < 0 THEN
    RAISE EXCEPTION 'INVALID_INCREMENT: set_to must be >= 0';
  END IF;

  FOR v_mission IN
    SELECT * FROM public.missions_v2
    WHERE type = p_mission_type
      AND active = true
      AND start_date <= v_today
      AND (end_date IS NULL OR end_date >= v_today)
    ORDER BY created_at
  LOOP
    v_prev := NULL;
    SELECT * INTO v_prev FROM public.mission_progress
    WHERE user_id = p_user_id AND mission_id = v_mission.id
    FOR UPDATE;

    IF FOUND AND v_prev.claimed THEN
      CONTINUE;
    END IF;

    INSERT INTO public.mission_progress (user_id, mission_id, progress_count, completed, claimed, updated_at)
    VALUES (
      p_user_id, v_mission.id,
      COALESCE(p_set_to, p_increment),
      COALESCE(p_set_to, p_increment) >= v_mission.target_count,
      false, now()
    )
    ON CONFLICT (user_id, mission_id) DO UPDATE SET
      progress_count = COALESCE(p_set_to, public.mission_progress.progress_count + p_increment),
      -- once completed, stays completed until claimed (or daily reset)
      completed = public.mission_progress.completed
        OR COALESCE(p_set_to, public.mission_progress.progress_count + p_increment) >= v_mission.target_count,
      updated_at = now()
    RETURNING * INTO v_progress;

    v_just_completed := v_progress.completed AND NOT COALESCE(v_prev.completed, false);

    v_results := v_results || jsonb_build_object(
      'mission_id', v_mission.id,
      'progress_count', v_progress.progress_count,
      'target_count', v_mission.target_count,
      'completed', v_progress.completed,
      'just_completed', v_just_completed
    );
  END LOOP;

  IF jsonb_array_length(v_results) = 0 THEN
    RETURN jsonb_build_object('updated', false, 'reason', 'no_active_mission');
  END IF;

  -- Top-level fields mirror the first mission for backward compatibility
  RETURN (v_results->0) || jsonb_build_object(
    'updated', true,
    'mission_type', p_mission_type,
    'missions', v_results
  );
END;
$$;

-- ─── 14. RPC: Claim Mission v2 ───────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.rpc_claim_mission_v2(p_user_id uuid, p_mission_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Kathmandu')::date;
  v_mission public.missions_v2%ROWTYPE;
  v_progress public.mission_progress%ROWTYPE;
  v_credit jsonb;
BEGIN
  -- Check user status
  IF EXISTS (SELECT 1 FROM public.users WHERE id = p_user_id AND status <> 'active') THEN
    RAISE EXCEPTION 'ACCOUNT_NOT_ACTIVE: user account is not active';
  END IF;

  -- Get mission
  SELECT * INTO v_mission
  FROM public.missions_v2
  WHERE id = p_mission_id AND active = true;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: mission not found or inactive';
  END IF;

  -- Check date range
  IF v_mission.start_date > v_today OR (v_mission.end_date IS NOT NULL AND v_mission.end_date < v_today) THEN
    RAISE EXCEPTION 'MISSION_EXPIRED: mission is not available today';
  END IF;

  -- Get progress
  SELECT * INTO v_progress
  FROM public.mission_progress
  WHERE user_id = p_user_id AND mission_id = p_mission_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_STARTED: mission progress not found';
  END IF;

  -- Check completed
  IF NOT v_progress.completed THEN
    RAISE EXCEPTION 'NOT_COMPLETED: mission target not yet reached';
  END IF;

  -- Check already claimed
  IF v_progress.claimed THEN
    RAISE EXCEPTION 'ALREADY_CLAIMED: mission reward already claimed';
  END IF;

  -- Mark claimed
  UPDATE public.mission_progress
  SET claimed = true, updated_at = now()
  WHERE user_id = p_user_id AND mission_id = p_mission_id;

  -- Credit wallet
  v_credit := public.rpc_wallet_credit(
    p_user_id,
    v_mission.reward_coins,
    'mission',
    p_mission_id::text,
    -- per-day key: daily missions (reset at 00:00 NPT) can be claimed again tomorrow;
    -- one-time missions stay protected by mission_progress.claimed
    'mission:' || p_mission_id::text || ':' || v_today::text,
    'Mission reward: ' || v_mission.title_en,
    jsonb_build_object('mission_id', p_mission_id, 'mission_type', v_mission.type)
  );

  RETURN jsonb_build_object(
    'coins_awarded', v_mission.reward_coins,
    'wallet', v_credit->'wallet',
    'ledger_entry', v_credit->'ledger_entry'
  );
END;
$$;

-- ─── 15. Grant Execute on RPCs ───────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.rpc_claim_checkin_v2(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_claim_spin_v2(uuid, int) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_update_mission_progress(uuid, public.mission_type_enum, int, int) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_claim_mission_v2(uuid, uuid) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.rpc_claim_checkin_v2(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_claim_spin_v2(uuid, int) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_update_mission_progress(uuid, public.mission_type_enum, int, int) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_claim_mission_v2(uuid, uuid) TO service_role;

-- ─── 16. Cron Job: Daily Maintenance at 00:00 Asia/Kathmandu ─────────────────────
-- Runs at 18:15 UTC (previous day) which is 00:00 NPT
CREATE OR REPLACE FUNCTION public.expire_old_missions_and_reset_daily()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Kathmandu')::date;
BEGIN
  -- Expire missions past end_date
  UPDATE public.missions_v2
  SET active = false
  WHERE active = true
    AND end_date IS NOT NULL
    AND end_date < v_today;

  -- Reset daily missions progress (spin, watch_video). checkin_streak tracks the live streak instead.
  -- For daily missions, we reset progress_count, completed, claimed
  UPDATE public.mission_progress mp
  SET progress_count = 0, completed = false, claimed = false, updated_at = now()
  FROM public.missions_v2 m
  WHERE mp.mission_id = m.id
    AND m.type IN ('spin', 'watch_video')
    AND (mp.progress_count > 0 OR mp.completed OR mp.claimed);

  -- Also reset user_streaks for users who didn't check in yesterday? No, streaks persist.
  -- The streak reset happens in rpc_claim_checkin_v2 when gap detected.
END;
$$;

-- Scheduled by the NestJS cron app (apps/cron, 00:00 Asia/Kathmandu); pg_cron is not installed.

-- ─── 17. Grant Execute on Cron Function ──────────────────────────────────────────
REVOKE ALL ON FUNCTION public.expire_old_missions_and_reset_daily() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_old_missions_and_reset_daily() TO service_role;