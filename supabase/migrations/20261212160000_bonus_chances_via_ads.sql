-- Extra chances earned by watching a rewarded ad.
--
-- Product decision (2026-12-12): when a user has used today's plays of a
-- limited game (daily spin, scratch card, slots, three cups) they can watch a
-- rewarded ad to earn one more play today. Paid arcade games still charge
-- their normal bet; only the daily limit grows.
--
-- Same handshake as reward claims (20261212130000):
-- 1. POST /v1/chances/:game/start issues a nonce (rpc_bonus_chance_start).
-- 2. The app shows a rewarded ad with SSV custom_data `chance:<nonce>`.
-- 3. Google's signed SSV postback (ad-reward-callback) grants the chance
--    (rpc_bonus_chance_settle). Outside production REWARD_CLAIM_TRUST_CLIENT
--    lets POST /v1/chances/:game/confirm settle it (test ads send no SSV).
-- A granted chance counts for the Nepal day it was granted on.

INSERT INTO public.app_config (key, value)
VALUES ('bonus_chance_rules', '{"enabled": true, "max_per_day": 20}'::jsonb)
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.bonus_chance_attempts (
  nonce uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  game text NOT NULL CHECK (game IN ('spin', 'scratch', 'slots', 'cups')),
  status text NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'granted')),
  chance_date date,
  ad_transaction_id text UNIQUE,
  ad_network text,
  created_at timestamptz NOT NULL DEFAULT now(),
  granted_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_bonus_chance_attempts_user_game_date
  ON public.bonus_chance_attempts (user_id, game, chance_date) WHERE status = 'granted';
ALTER TABLE public.bonus_chance_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.bonus_chance_attempts FROM anon, authenticated;

-- Extra plays of p_game granted today (Nepal time).
CREATE OR REPLACE FUNCTION public.bonus_chances_today(p_user_id uuid, p_game text)
RETURNS int
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT count(*)::int FROM public.bonus_chance_attempts
   WHERE user_id = p_user_id AND game = p_game AND status = 'granted'
     AND chance_date = public.npt_date(now());
$$;

CREATE OR REPLACE FUNCTION public.rpc_bonus_chance_start(p_user_id uuid, p_game text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rules jsonb := COALESCE((SELECT value FROM public.app_config WHERE key = 'bonus_chance_rules'), '{}'::jsonb);
  v_max int := COALESCE((v_rules->>'max_per_day')::int, 20);
  v_granted int;
  v_attempt public.bonus_chance_attempts%ROWTYPE;
BEGIN
  PERFORM public.assert_user_active(p_user_id);
  IF p_game NOT IN ('spin', 'scratch', 'slots', 'cups') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: unknown game %', p_game;
  END IF;
  IF COALESCE((v_rules->>'enabled')::boolean, true) = false THEN
    RAISE EXCEPTION 'FORBIDDEN: extra chances are turned off';
  END IF;
  v_granted := public.bonus_chances_today(p_user_id, p_game);
  IF v_max >= 0 AND v_granted >= v_max THEN
    RAISE EXCEPTION 'DAILY_CAP_REACHED: max % extra chances today', v_max;
  END IF;

  INSERT INTO public.bonus_chance_attempts (user_id, game)
  VALUES (p_user_id, p_game)
  RETURNING * INTO v_attempt;

  RETURN jsonb_build_object('nonce', v_attempt.nonce, 'game', p_game, 'granted_today', v_granted,
                            'max_per_day', v_max);
END;
$$;

-- Called by ad-reward-callback after Google's SSV signature is verified (and by
-- the API only when REWARD_CLAIM_TRUST_CLIENT is enabled outside production).
-- Idempotent: a replayed postback returns the granted chance without adding another.
CREATE OR REPLACE FUNCTION public.rpc_bonus_chance_settle(
  p_user_id uuid,
  p_nonce uuid,
  p_ad_transaction_id text,
  p_ad_network text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_attempt public.bonus_chance_attempts%ROWTYPE;
  v_replayed boolean := false;
BEGIN
  IF p_ad_transaction_id IS NULL OR length(trim(p_ad_transaction_id)) = 0 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: ad transaction id is required';
  END IF;

  SELECT * INTO v_attempt FROM public.bonus_chance_attempts
   WHERE nonce = p_nonce AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: chance attempt not found';
  END IF;

  IF v_attempt.status = 'granted' THEN
    v_replayed := true;
  ELSE
    UPDATE public.bonus_chance_attempts
       SET status = 'granted', chance_date = public.npt_date(now()), granted_at = now(),
           ad_transaction_id = p_ad_transaction_id, ad_network = p_ad_network
     WHERE nonce = p_nonce
    RETURNING * INTO v_attempt;
  END IF;

  RETURN jsonb_build_object('granted', true, 'replayed', v_replayed, 'game', v_attempt.game,
                            'chance_date', v_attempt.chance_date,
                            'granted_today', public.bonus_chances_today(p_user_id, v_attempt.game));
END;
$$;

REVOKE ALL ON FUNCTION public.bonus_chances_today(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_bonus_chance_start(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_bonus_chance_settle(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bonus_chances_today(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_bonus_chance_start(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_bonus_chance_settle(uuid, uuid, text, text) TO service_role;

-- ─── Daily limits include today's extra chances ─────────────────────────────
-- Latest definitions (spin: 20261212130000; scratch/slots/cups: 20261208150800)
-- with one added line each: v_limit := v_limit + bonus_chances_today(...).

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
  v_pos int;
BEGIN
  -- Daily limit is server config (app_config.spin_rules.daily_limit); param is fallback only
  SELECT (value->>'daily_limit')::int INTO v_limit FROM public.app_config WHERE key = 'spin_rules';
  v_limit := COALESCE(v_limit, p_daily_limit, 3);
  -- Plus extra spins earned today by watching a rewarded ad (bonus_chance_attempts).
  v_limit := v_limit + public.bonus_chances_today(p_user_id, 'spin');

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
      v_pos := v_i - 1;
      EXIT;
    END IF;
  END LOOP;

  -- Fallback to last segment
  IF v_segment.id IS NULL THEN
    v_segment := v_segments[array_length(v_segments, 1)];
    v_pos := array_length(v_segments, 1) - 1;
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
      jsonb_build_object('segment_index', v_pos, 'segment_id', v_segment.id, 'label', v_segment.label, 'reward_coins', v_segment.reward_coins)
    );
    v_wallet := jsonb_populate_record(NULL::public.wallets, v_credit->'wallet');
  END IF;

  -- Update mission progress for spin missions
  PERFORM public.rpc_update_mission_progress(p_user_id, 'spin'::public.mission_type_enum, 1);

  RETURN jsonb_build_object(
    'segment_index', v_pos,
    'segment_id', v_segment.id,
    'spin_index', v_spins_today,
    'segment_label', v_segment.label,
    'coins_awarded', v_segment.reward_coins,
    'spins_remaining', GREATEST(0, v_limit - v_spins_today),
    'daily_limit', v_limit,
    'wallet', to_jsonb(v_wallet),
    'claim_id', v_claim.id,
    'pending_reward', v_credit->'pending_reward'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_scratch_buy(p_user_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_rules jsonb := public.arcade_rules('scratch_rules');
  v_cost bigint := COALESCE((v_rules->>'card_cost')::bigint, 20);
  v_limit int := COALESCE((v_rules->>'daily_limit')::int, 20);
  v_today date := public.npt_date(now());
  v_used int;
  v_total bigint;
  v_roll bigint;
  v_acc bigint := 0;
  r public.scratch_prizes%ROWTYPE;
  v_prize public.scratch_prizes%ROWTYPE;
  v_id uuid := gen_random_uuid();
BEGIN
  PERFORM public.assert_user_active(p_user_id);
  v_limit := v_limit + public.bonus_chances_today(p_user_id, 'scratch');
  PERFORM public.arcade_assert_enabled(v_rules);
  PERFORM public.arcade_lock_wallet(p_user_id);

  SELECT count(*) INTO v_used FROM public.scratch_plays WHERE user_id = p_user_id AND play_date = v_today;
  IF v_used >= v_limit THEN
    RAISE EXCEPTION 'DAILY_CAP_REACHED: max % scratch cards today', v_limit;
  END IF;

  SELECT COALESCE(sum(weight), 0) INTO v_total FROM public.scratch_prizes WHERE is_active;
  IF v_total <= 0 THEN RAISE EXCEPTION 'INVALID_WEIGHT_CONFIG: no active scratch prizes'; END IF;

  IF v_cost > 0 THEN
    PERFORM public.rpc_wallet_debit(p_user_id, v_cost, 'scratch', v_id::text, 'scratch:' || v_id || ':cost',
      'Scratch card', jsonb_build_object('cost', v_cost));
  END IF;

  v_roll := public.arcade_random_below(v_total);
  FOR r IN SELECT * FROM public.scratch_prizes WHERE is_active ORDER BY sort_order, id LOOP
    v_acc := v_acc + r.weight;
    IF v_roll < v_acc THEN v_prize := r; EXIT; END IF;
  END LOOP;

  INSERT INTO public.scratch_plays (id, user_id, play_date, prize_id, prize_label, symbol, cost_coins, reward_coins)
  VALUES (v_id, p_user_id, v_today, v_prize.id, v_prize.label, v_prize.symbol, v_cost, v_prize.reward_coins);

  IF v_prize.reward_coins > 0 THEN
    PERFORM public.rpc_wallet_credit(p_user_id, v_prize.reward_coins, 'scratch', v_id::text, 'scratch:' || v_id || ':win',
      'Scratch card win: ' || v_prize.label, jsonb_build_object('symbol', v_prize.symbol));
  END IF;

  PERFORM public.rpc_update_mission_progress(p_user_id, 'play_games'::public.mission_type_enum, 1);

  RETURN jsonb_build_object(
    'play_id', v_id,
    'prize_label', v_prize.label,
    'symbol', v_prize.symbol,
    'cost_coins', v_cost,
    'reward_coins', v_prize.reward_coins,
    'plays_remaining', GREATEST(0, v_limit - v_used - 1),
    'wallet', public.arcade_wallet_json(p_user_id));
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_slots_spin(p_user_id uuid, p_bet bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_rules jsonb := public.arcade_rules('slots_rules');
  v_limit int := COALESCE((v_rules->>'daily_limit')::int, 100);
  v_today date := public.npt_date(now());
  v_used int;
  v_total bigint;
  v_roll bigint;
  v_acc bigint := 0;
  r public.slot_paytable%ROWTYPE;
  v_out public.slot_paytable%ROWTYPE;
  v_payout bigint;
  v_id uuid := gen_random_uuid();
BEGIN
  PERFORM public.assert_user_active(p_user_id);
  v_limit := v_limit + public.bonus_chances_today(p_user_id, 'slots');
  PERFORM public.arcade_assert_enabled(v_rules);
  PERFORM public.arcade_assert_bet(v_rules, 'bet_options', p_bet);
  PERFORM public.arcade_lock_wallet(p_user_id);

  SELECT count(*) INTO v_used FROM public.slot_spins WHERE user_id = p_user_id AND play_date = v_today;
  IF v_used >= v_limit THEN
    RAISE EXCEPTION 'DAILY_CAP_REACHED: max % slot spins today', v_limit;
  END IF;

  SELECT COALESCE(sum(weight), 0) INTO v_total FROM public.slot_paytable WHERE is_active;
  IF v_total <= 0 THEN RAISE EXCEPTION 'INVALID_WEIGHT_CONFIG: no active slot outcomes'; END IF;

  IF p_bet > 0 THEN
    PERFORM public.rpc_wallet_debit(p_user_id, p_bet, 'slots', v_id::text, 'slots:' || v_id || ':bet',
      'Mega Slots bet', jsonb_build_object('bet', p_bet));
  END IF;

  v_roll := public.arcade_random_below(v_total);
  FOR r IN SELECT * FROM public.slot_paytable WHERE is_active ORDER BY sort_order, id LOOP
    v_acc := v_acc + r.weight;
    IF v_roll < v_acc THEN v_out := r; EXIT; END IF;
  END LOOP;

  v_payout := floor(p_bet * v_out.multiplier)::bigint;

  INSERT INTO public.slot_spins (id, user_id, play_date, outcome_id, outcome_label, symbol, match_count,
                                 bet_coins, multiplier, payout_coins)
  VALUES (v_id, p_user_id, v_today, v_out.id, v_out.label, v_out.symbol, v_out.match_count,
          p_bet, v_out.multiplier, v_payout);

  IF v_payout > 0 THEN
    PERFORM public.rpc_wallet_credit(p_user_id, v_payout, 'slots', v_id::text, 'slots:' || v_id || ':win',
      'Mega Slots win: ' || v_out.label, jsonb_build_object('multiplier', v_out.multiplier, 'bet', p_bet));
  END IF;

  PERFORM public.rpc_update_mission_progress(p_user_id, 'play_games'::public.mission_type_enum, 1);

  RETURN jsonb_build_object(
    'spin_id', v_id,
    'outcome_label', v_out.label,
    'symbol', v_out.symbol,
    'match_count', v_out.match_count,
    'multiplier', v_out.multiplier,
    'bet_coins', p_bet,
    'payout_coins', v_payout,
    'spins_remaining', GREATEST(0, v_limit - v_used - 1),
    'wallet', public.arcade_wallet_json(p_user_id));
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_cups_start(p_user_id uuid, p_bet bigint, p_rounds jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_rules jsonb := public.arcade_rules('cups_rules');
  v_limit int := COALESCE((v_rules->>'daily_limit')::int, 30);
  v_mult jsonb := COALESCE(v_rules->'multipliers', '[1.5, 2.5, 5]'::jsonb);
  v_today date := public.npt_date(now());
  v_used int;
  v_s public.cups_sessions%ROWTYPE;
  v_id uuid := gen_random_uuid();
BEGIN
  PERFORM public.assert_user_active(p_user_id);
  v_limit := v_limit + public.bonus_chances_today(p_user_id, 'cups');
  PERFORM public.arcade_assert_enabled(v_rules);
  PERFORM public.arcade_assert_bet(v_rules, 'bet_options', p_bet);
  IF jsonb_typeof(p_rounds) <> 'array' OR jsonb_array_length(p_rounds) <> jsonb_array_length(v_mult) THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: rounds do not match the multiplier ladder';
  END IF;
  PERFORM public.arcade_lock_wallet(p_user_id);

  SELECT count(*) INTO v_used FROM public.cups_sessions WHERE user_id = p_user_id AND play_date = v_today;
  IF v_used >= v_limit THEN
    RAISE EXCEPTION 'DAILY_CAP_REACHED: max % Three Cups games today', v_limit;
  END IF;

  -- Close any unfinished game first (banked rounds are paid out, open picks are lost).
  PERFORM public.cups_close_open(p_user_id, interval '0');

  IF p_bet > 0 THEN
    PERFORM public.rpc_wallet_debit(p_user_id, p_bet, 'cups', v_id::text, 'cups:' || v_id || ':bet',
      'Three Cups bet', jsonb_build_object('bet', p_bet));
  END IF;

  INSERT INTO public.cups_sessions (id, user_id, play_date, bet_coins, total_rounds, rounds, multipliers)
  VALUES (v_id, p_user_id, v_today, p_bet, jsonb_array_length(p_rounds), p_rounds, v_mult)
  RETURNING * INTO v_s;

  PERFORM public.rpc_update_mission_progress(p_user_id, 'play_games'::public.mission_type_enum, 1);

  RETURN public.cups_public_round(v_s)
    || jsonb_build_object('plays_remaining', GREATEST(0, v_limit - v_used - 1),
                          'wallet', public.arcade_wallet_json(p_user_id));
END;
$$;
