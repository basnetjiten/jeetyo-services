-- Ten free plays per game each Nepal day, followed by explicitly requested
-- rewarded-ad bonus plays. Every accepted play receives a server-randomized
-- 4-7 minute cooldown, enforced transactionally at the game record insert.

INSERT INTO public.app_config (key, value)
VALUES ('gameplay_rules', '{"free_plays_per_day": 10, "cooldown_minutes": [4, 5, 6, 7]}'::jsonb)
ON CONFLICT (key) DO UPDATE
SET value = public.app_config.value || EXCLUDED.value, updated_at = now();

UPDATE public.app_config
SET value = value || '{"daily_limit": 10}'::jsonb, updated_at = now()
WHERE key IN ('spin_rules', 'scratch_rules', 'slots_rules', 'cups_rules');

CREATE OR REPLACE FUNCTION public.enforce_game_free_play_floor()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_limit int;
BEGIN
  IF NEW.key IN ('spin_rules', 'scratch_rules', 'slots_rules', 'cups_rules') THEN
    v_limit := GREATEST(10, COALESCE((NEW.value->>'daily_limit')::int, 10));
    NEW.value := jsonb_set(COALESCE(NEW.value, '{}'::jsonb), '{daily_limit}', to_jsonb(v_limit), true);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS app_config_game_free_play_floor ON public.app_config;
CREATE TRIGGER app_config_game_free_play_floor
BEFORE INSERT OR UPDATE ON public.app_config
FOR EACH ROW EXECUTE FUNCTION public.enforce_game_free_play_floor();

CREATE TABLE IF NOT EXISTS public.gameplay_cooldowns (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  game text NOT NULL CHECK (game IN ('spin', 'scratch', 'slots', 'cups')),
  last_attempt_at timestamptz NOT NULL,
  next_eligible_at timestamptz NOT NULL,
  cooldown_minutes smallint NOT NULL CHECK (cooldown_minutes BETWEEN 4 AND 7),
  PRIMARY KEY (user_id, game)
);

ALTER TABLE public.gameplay_cooldowns ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.gameplay_cooldowns FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.gameplay_free_play_limit()
RETURNS int
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT GREATEST(
    10,
    COALESCE((SELECT (value->>'free_plays_per_day')::int
              FROM public.app_config WHERE key = 'gameplay_rules'), 10)
  );
$$;

CREATE OR REPLACE FUNCTION public.gameplay_used_today(p_user_id uuid, p_game text)
RETURNS int
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today date := public.npt_date(now());
  v_used int;
BEGIN
  CASE p_game
    WHEN 'spin' THEN
      SELECT count(*)::int INTO v_used FROM public.spin_claims_v2
      WHERE user_id = p_user_id AND spin_date = v_today;
    WHEN 'scratch' THEN
      SELECT count(*)::int INTO v_used FROM public.scratch_plays
      WHERE user_id = p_user_id AND play_date = v_today;
    WHEN 'slots' THEN
      SELECT count(*)::int INTO v_used FROM public.slot_spins
      WHERE user_id = p_user_id AND play_date = v_today;
    WHEN 'cups' THEN
      SELECT count(*)::int INTO v_used FROM public.cups_sessions
      WHERE user_id = p_user_id AND play_date = v_today;
    ELSE
      RAISE EXCEPTION 'VALIDATION_ERROR: unsupported game %', p_game;
  END CASE;
  RETURN COALESCE(v_used, 0);
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_gameplay_state(p_user_id uuid, p_game text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_free_limit int := public.gameplay_free_play_limit();
  v_bonus_max int := COALESCE(
    (SELECT (value->>'max_per_day')::int FROM public.app_config WHERE key = 'bonus_chance_rules'),
    20
  );
  v_used int;
  v_bonus_granted int;
  v_bonus_used int;
  v_bonus_available int;
  v_free_remaining int;
  v_total_limit int;
  v_plays_remaining int;
  v_last_attempt_at timestamptz;
  v_next_eligible_at timestamptz;
  v_cooldown_minutes int;
  v_wait_seconds int := 0;
  v_rewarded_ad_pending boolean := false;
BEGIN
  PERFORM public.assert_user_active(p_user_id);
  IF p_game NOT IN ('spin', 'scratch', 'slots', 'cups') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: unsupported game %', p_game;
  END IF;

  v_used := public.gameplay_used_today(p_user_id, p_game);
  v_bonus_granted := public.bonus_chances_today(p_user_id, p_game);
  v_bonus_used := GREATEST(v_used - v_free_limit, 0);
  v_bonus_available := GREATEST(v_bonus_granted - v_bonus_used, 0);
  v_free_remaining := GREATEST(v_free_limit - v_used, 0);
  v_total_limit := v_free_limit + v_bonus_granted;
  v_plays_remaining := GREATEST(v_total_limit - v_used, 0);

  SELECT last_attempt_at, next_eligible_at, cooldown_minutes
    INTO v_last_attempt_at, v_next_eligible_at, v_cooldown_minutes
  FROM public.gameplay_cooldowns
  WHERE user_id = p_user_id AND game = p_game;

  SELECT EXISTS (
    SELECT 1 FROM public.bonus_chance_attempts
    WHERE user_id = p_user_id AND game = p_game AND status = 'issued'
      AND created_at >= v_now - interval '1 hour'
  ) INTO v_rewarded_ad_pending;

  IF v_next_eligible_at > v_now THEN
    v_wait_seconds := CEIL(EXTRACT(EPOCH FROM (v_next_eligible_at - v_now)))::int;
  END IF;

  RETURN jsonb_build_object(
    'game', p_game,
    'free_plays_per_day', v_free_limit,
    'free_plays_used_today', LEAST(v_used, v_free_limit),
    'free_plays_remaining', v_free_remaining,
    'bonus_chances_granted_today', v_bonus_granted,
    'bonus_plays_used_today', v_bonus_used,
    'bonus_plays_available', v_bonus_available,
    'total_plays_limit', v_total_limit,
    'plays_used_today', v_used,
    'plays_remaining', v_plays_remaining,
    'can_play', v_plays_remaining > 0 AND v_wait_seconds = 0,
    'can_watch_rewarded_ad',
      v_free_remaining = 0 AND v_bonus_available = 0
        AND v_bonus_granted < v_bonus_max AND NOT v_rewarded_ad_pending,
    'rewarded_ad_pending', v_rewarded_ad_pending,
    'last_attempt_at', v_last_attempt_at,
    'next_eligible_at', v_next_eligible_at,
    'cooldown_minutes', v_cooldown_minutes,
    'cooldown_remaining_seconds', v_wait_seconds,
    'server_time', v_now
  );
END;
$$;

-- Called by BEFORE INSERT triggers on each actual game-play record. The lock,
-- eligibility check and cooldown update share the game action's transaction.
CREATE OR REPLACE FUNCTION public.enforce_game_play_attempt()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_game text := TG_ARGV[0];
  v_today date := public.npt_date(now());
  v_free_limit int := public.gameplay_free_play_limit();
  v_used int;
  v_bonus int;
  v_limit int;
  v_next timestamptz;
  v_wait_seconds int;
  v_now timestamptz;
  v_cooldown int;
BEGIN
  -- Serialize attempts per user/game, including a user's first attempt.
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.user_id::text || ':' || v_game, 0));

  INSERT INTO public.gameplay_cooldowns (user_id, game, last_attempt_at, next_eligible_at, cooldown_minutes)
  VALUES (NEW.user_id, v_game, clock_timestamp(), clock_timestamp(), 4)
  ON CONFLICT (user_id, game) DO NOTHING;

  SELECT next_eligible_at INTO v_next
  FROM public.gameplay_cooldowns
  WHERE user_id = NEW.user_id AND game = v_game
  FOR UPDATE;

  v_used := public.gameplay_used_today(NEW.user_id, v_game);
  v_bonus := public.bonus_chances_today(NEW.user_id, v_game);
  v_limit := v_free_limit + v_bonus;

  IF v_used >= v_limit THEN
    RAISE EXCEPTION 'DAILY_CAP_REACHED: free plays and rewarded-ad chances are exhausted';
  END IF;

  v_now := clock_timestamp();
  IF v_next > v_now THEN
    v_wait_seconds := CEIL(EXTRACT(EPOCH FROM (v_next - v_now)))::int;
    RAISE EXCEPTION 'GAME_COOLDOWN_ACTIVE: wait_seconds=%', v_wait_seconds;
  END IF;

  v_cooldown := 4 + public.arcade_random_below(4)::int;
  UPDATE public.gameplay_cooldowns
  SET last_attempt_at = v_now,
      cooldown_minutes = v_cooldown,
      next_eligible_at = v_now + make_interval(mins => v_cooldown)
  WHERE user_id = NEW.user_id AND game = v_game;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS spin_claims_gameplay_gate ON public.spin_claims_v2;
CREATE TRIGGER spin_claims_gameplay_gate
BEFORE INSERT ON public.spin_claims_v2
FOR EACH ROW EXECUTE FUNCTION public.enforce_game_play_attempt('spin');

DROP TRIGGER IF EXISTS scratch_plays_gameplay_gate ON public.scratch_plays;
CREATE TRIGGER scratch_plays_gameplay_gate
BEFORE INSERT ON public.scratch_plays
FOR EACH ROW EXECUTE FUNCTION public.enforce_game_play_attempt('scratch');

DROP TRIGGER IF EXISTS slot_spins_gameplay_gate ON public.slot_spins;
CREATE TRIGGER slot_spins_gameplay_gate
BEFORE INSERT ON public.slot_spins
FOR EACH ROW EXECUTE FUNCTION public.enforce_game_play_attempt('slots');

DROP TRIGGER IF EXISTS cups_sessions_gameplay_gate ON public.cups_sessions;
CREATE TRIGGER cups_sessions_gameplay_gate
BEFORE INSERT ON public.cups_sessions
FOR EACH ROW EXECUTE FUNCTION public.enforce_game_play_attempt('cups');

-- A bonus ad is available only after all ten free plays are consumed, and
-- only when previously earned bonus plays have also been used.
CREATE OR REPLACE FUNCTION public.enforce_bonus_chance_after_free_plays()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_used int;
  v_free_limit int := public.gameplay_free_play_limit();
  v_bonus_granted int;
  v_bonus_used int;
  v_max int := COALESCE(
    (SELECT (value->>'max_per_day')::int FROM public.app_config WHERE key = 'bonus_chance_rules'),
    20
  );
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.user_id::text || ':' || NEW.game, 0));
  v_used := public.gameplay_used_today(NEW.user_id, NEW.game);
  IF v_used < v_free_limit THEN
    RAISE EXCEPTION 'INVALID_STATE_TRANSITION: use all ten free plays before requesting a rewarded ad';
  END IF;

  v_bonus_granted := public.bonus_chances_today(NEW.user_id, NEW.game);
  v_bonus_used := GREATEST(v_used - v_free_limit, 0);
  IF v_bonus_granted > v_bonus_used THEN
    RAISE EXCEPTION 'INVALID_STATE_TRANSITION: use your available bonus play before watching another ad';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.bonus_chance_attempts
    WHERE user_id = NEW.user_id AND game = NEW.game AND status = 'issued'
      AND created_at >= now() - interval '1 hour'
  ) THEN
    RAISE EXCEPTION 'INVALID_STATE_TRANSITION: a rewarded-ad chance is already pending';
  END IF;
  IF v_max >= 0 AND v_bonus_granted >= v_max THEN
    RAISE EXCEPTION 'DAILY_CAP_REACHED: maximum rewarded-ad chances reached for today';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS bonus_chance_requires_free_plays ON public.bonus_chance_attempts;
CREATE TRIGGER bonus_chance_requires_free_plays
BEFORE INSERT ON public.bonus_chance_attempts
FOR EACH ROW EXECUTE FUNCTION public.enforce_bonus_chance_after_free_plays();

REVOKE ALL ON FUNCTION public.enforce_game_free_play_floor() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gameplay_free_play_limit() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gameplay_used_today(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_gameplay_state(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.enforce_game_play_attempt() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.enforce_bonus_chance_after_free_plays() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gameplay_free_play_limit() TO service_role;
GRANT EXECUTE ON FUNCTION public.gameplay_used_today(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_gameplay_state(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.enforce_game_play_attempt() TO service_role;
GRANT EXECUTE ON FUNCTION public.enforce_bonus_chance_after_free_plays() TO service_role;
