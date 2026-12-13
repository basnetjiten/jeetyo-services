-- Free play, fixed coins per rewarded ad.
--
-- Product decision (2026-12-12, replaces "arcade games paid with coins"):
-- * Every game is free: no scratch card cost, no slots / cups bet, no
--   Tic-Tac-Toe stake.
-- * Every play earns the same fixed amount (app_config.game_ad_reward.coins_per_ad,
--   default 10), held as a pending reward. The app shows a rewarded ad straight
--   after the play; Google's verified SSV postback for that ad credits it
--   (rpc_reward_claim_settle). Nothing is credited for an ad that is not
--   watched to the end. Game results (prizes, multipliers) are display only.
-- * Tic-Tac-Toe: both players earn the play reward when a match finishes.
-- * In-app classic games (provider 'jeetyo') earn it per finished session;
--   partner catalog games keep paying per minute.
-- Daily play limits stay, extendable with an ad (20261212160000).

INSERT INTO public.app_config (key, value)
VALUES ('game_ad_reward', '{"coins_per_ad": 10}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- The app reads card_cost for its button label: free now.
UPDATE public.app_config SET value = value || '{"card_cost": 0}'::jsonb WHERE key = 'scratch_rules';

CREATE OR REPLACE FUNCTION public.game_ad_reward_coins()
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT GREATEST(COALESCE((SELECT (value->>'coins_per_ad')::bigint FROM public.app_config
                             WHERE key = 'game_ad_reward'), 10), 0);
$$;

-- Credits the fixed play reward for one play. The play sources are gated by
-- reward_requires_ad, so rpc_wallet_credit holds it as a pending reward.
-- Idempotent on p_idempotency_key. NULL when the reward is configured as 0.
CREATE OR REPLACE FUNCTION public.credit_play_reward(
  p_user_id uuid,
  p_source public.ledger_source,
  p_reference_id text,
  p_idempotency_key text,
  p_description text,
  p_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_coins bigint := public.game_ad_reward_coins();
BEGIN
  IF v_coins <= 0 THEN
    RETURN NULL;
  END IF;
  RETURN public.rpc_wallet_credit(p_user_id, v_coins, p_source, p_reference_id, p_idempotency_key, p_description,
    COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object('play_reward', true));
END;
$$;

REVOKE ALL ON FUNCTION public.game_ad_reward_coins() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.credit_play_reward(uuid, public.ledger_source, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.game_ad_reward_coins() TO service_role;
GRANT EXECUTE ON FUNCTION public.credit_play_reward(uuid, public.ledger_source, text, text, text, jsonb) TO service_role;

-- ─── Play functions: latest definitions with the coin changes above ─────────
-- spin/scratch/slots/cups: 20261212160000; ttt: 20261208150800;
-- rpc_game_session_end: 20261129155124.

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
  VALUES (p_user_id, v_today, v_spins_today, v_segment.label, public.game_ad_reward_coins())
  RETURNING * INTO v_claim;

  -- Every spin earns the fixed play reward, held until its rewarded ad is watched.
  v_credit := public.credit_play_reward(
    p_user_id, 'spin', v_claim.id::text, 'spin:' || v_claim.id::text,
    'Spin wheel: ' || v_segment.label,
    jsonb_build_object('segment_index', v_pos, 'segment_id', v_segment.id, 'label', v_segment.label));
  IF v_credit IS NOT NULL THEN
    v_wallet := jsonb_populate_record(NULL::public.wallets, v_credit->'wallet');
  END IF;

  -- Update mission progress for spin missions
  PERFORM public.rpc_update_mission_progress(p_user_id, 'spin'::public.mission_type_enum, 1);

  RETURN jsonb_build_object(
    'segment_index', v_pos,
    'segment_id', v_segment.id,
    'spin_index', v_spins_today,
    'segment_label', v_segment.label,
    'coins_awarded', public.game_ad_reward_coins(),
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

  -- Free to play: no card cost.
  v_cost := 0;

  v_roll := public.arcade_random_below(v_total);
  FOR r IN SELECT * FROM public.scratch_prizes WHERE is_active ORDER BY sort_order, id LOOP
    v_acc := v_acc + r.weight;
    IF v_roll < v_acc THEN v_prize := r; EXIT; END IF;
  END LOOP;

  INSERT INTO public.scratch_plays (id, user_id, play_date, prize_id, prize_label, symbol, cost_coins, reward_coins)
  VALUES (v_id, p_user_id, v_today, v_prize.id, v_prize.label, v_prize.symbol, 0, public.game_ad_reward_coins());

  -- Every card earns the fixed play reward (the prize symbol is for fun).
  PERFORM public.credit_play_reward(p_user_id, 'scratch', v_id::text, 'scratch:' || v_id || ':win',
    'Scratch card: ' || v_prize.label, jsonb_build_object('symbol', v_prize.symbol));

  PERFORM public.rpc_update_mission_progress(p_user_id, 'play_games'::public.mission_type_enum, 1);

  RETURN jsonb_build_object(
    'play_id', v_id,
    'prize_label', v_prize.label,
    'symbol', v_prize.symbol,
    'cost_coins', v_cost,
    'reward_coins', public.game_ad_reward_coins(),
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
  -- Free to play: p_bet is ignored (any value from any app version is accepted).
  PERFORM public.arcade_lock_wallet(p_user_id);

  SELECT count(*) INTO v_used FROM public.slot_spins WHERE user_id = p_user_id AND play_date = v_today;
  IF v_used >= v_limit THEN
    RAISE EXCEPTION 'DAILY_CAP_REACHED: max % slot spins today', v_limit;
  END IF;

  SELECT COALESCE(sum(weight), 0) INTO v_total FROM public.slot_paytable WHERE is_active;
  IF v_total <= 0 THEN RAISE EXCEPTION 'INVALID_WEIGHT_CONFIG: no active slot outcomes'; END IF;

  -- Free to play: the bet is not taken.

  v_roll := public.arcade_random_below(v_total);
  FOR r IN SELECT * FROM public.slot_paytable WHERE is_active ORDER BY sort_order, id LOOP
    v_acc := v_acc + r.weight;
    IF v_roll < v_acc THEN v_out := r; EXIT; END IF;
  END LOOP;

  -- Every spin earns the fixed play reward (reels and multiplier are for fun).
  v_payout := public.game_ad_reward_coins();

  INSERT INTO public.slot_spins (id, user_id, play_date, outcome_id, outcome_label, symbol, match_count,
                                 bet_coins, multiplier, payout_coins)
  VALUES (v_id, p_user_id, v_today, v_out.id, v_out.label, v_out.symbol, v_out.match_count,
          0, v_out.multiplier, v_payout);

  PERFORM public.credit_play_reward(p_user_id, 'slots', v_id::text, 'slots:' || v_id || ':win',
    'Mega Slots: ' || v_out.label, jsonb_build_object('multiplier', v_out.multiplier));

  PERFORM public.rpc_update_mission_progress(p_user_id, 'play_games'::public.mission_type_enum, 1);

  RETURN jsonb_build_object(
    'spin_id', v_id,
    'outcome_label', v_out.label,
    'symbol', v_out.symbol,
    'match_count', v_out.match_count,
    'multiplier', v_out.multiplier,
    'bet_coins', 0,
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
  -- Free to play: p_bet is ignored (any value from any app version is accepted).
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

  -- Free to play: no bet (bet 0, so cashing out pays nothing more). The game
  -- earns the fixed play reward, held until its rewarded ad is watched.
  INSERT INTO public.cups_sessions (id, user_id, play_date, bet_coins, total_rounds, rounds, multipliers)
  VALUES (v_id, p_user_id, v_today, 0, jsonb_array_length(p_rounds), p_rounds, v_mult)
  RETURNING * INTO v_s;

  PERFORM public.credit_play_reward(p_user_id, 'cups', v_id::text, 'cups:' || v_id || ':play',
    'Three Cups game', '{}'::jsonb);

  PERFORM public.rpc_update_mission_progress(p_user_id, 'play_games'::public.mission_type_enum, 1);

  RETURN public.cups_public_round(v_s)
    || jsonb_build_object('plays_remaining', GREATEST(0, v_limit - v_used - 1),
                          'wallet', public.arcade_wallet_json(p_user_id));
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_ttt_quick_join(p_user_id uuid, p_stake bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_rules jsonb := public.arcade_rules('ttt_rules');
  m public.ttt_matches%ROWTYPE;
BEGIN
  PERFORM public.assert_user_active(p_user_id);
  PERFORM public.arcade_assert_enabled(v_rules);
  -- Free to play: the stake is ignored. Both players earn the fixed play reward when the match ends.
  p_stake := 0;
  PERFORM public.arcade_lock_wallet(p_user_id);
  PERFORM public.ttt_assert_no_open(p_user_id);

  SELECT * INTO m FROM public.ttt_matches
  WHERE status = 'waiting' AND NOT is_private AND stake_coins = p_stake AND player_x <> p_user_id
  ORDER BY created_at
  LIMIT 1
  FOR UPDATE SKIP LOCKED;

  IF FOUND THEN
    m := public.ttt_activate(m.id, p_user_id);
  ELSE
    m := public.ttt_create(p_user_id, p_stake, false);
  END IF;
  PERFORM public.rpc_update_mission_progress(p_user_id, 'play_games'::public.mission_type_enum, 1);
  RETURN public.ttt_match_json(m, p_user_id) || jsonb_build_object('wallet', public.arcade_wallet_json(p_user_id));
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_ttt_create_private(p_user_id uuid, p_stake bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_rules jsonb := public.arcade_rules('ttt_rules');
  m public.ttt_matches%ROWTYPE;
BEGIN
  PERFORM public.assert_user_active(p_user_id);
  PERFORM public.arcade_assert_enabled(v_rules);
  -- Free to play: the stake is ignored. Both players earn the fixed play reward when the match ends.
  p_stake := 0;
  PERFORM public.arcade_lock_wallet(p_user_id);
  PERFORM public.ttt_assert_no_open(p_user_id);
  m := public.ttt_create(p_user_id, p_stake, true);
  PERFORM public.rpc_update_mission_progress(p_user_id, 'play_games'::public.mission_type_enum, 1);
  RETURN public.ttt_match_json(m, p_user_id) || jsonb_build_object('wallet', public.arcade_wallet_json(p_user_id));
END;
$$;

CREATE OR REPLACE FUNCTION public.ttt_settle(p_match_id uuid, p_winner uuid, p_reason text, p_line int[] DEFAULT NULL)
RETURNS public.ttt_matches LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  m public.ttt_matches%ROWTYPE;
  v_rake numeric := COALESCE((public.arcade_rules('ttt_rules')->>'rake_percent')::numeric, 0);
  v_payout bigint := 0;
BEGIN
  SELECT * INTO m FROM public.ttt_matches WHERE id = p_match_id;
  IF m.status <> 'active' THEN RETURN m; END IF;

  IF p_winner IS NOT NULL THEN
    v_payout := floor(m.stake_coins * 2 * (1 - LEAST(GREATEST(v_rake, 0), 100) / 100.0))::bigint;
    IF v_payout > 0 THEN
      PERFORM public.rpc_wallet_credit(p_winner, v_payout, 'tic_tac_toe', m.id::text, 'ttt:' || m.id || ':payout',
        'Tic-Tac-Toe win (' || p_reason || ')', jsonb_build_object('stake', m.stake_coins, 'reason', p_reason));
    END IF;
  ELSIF m.stake_coins > 0 THEN
    PERFORM public.rpc_wallet_credit(m.player_x, m.stake_coins, 'tic_tac_toe', m.id::text,
      'ttt:' || m.id || ':refund:' || m.player_x, 'Tic-Tac-Toe draw refund', '{}'::jsonb);
    PERFORM public.rpc_wallet_credit(m.player_o, m.stake_coins, 'tic_tac_toe', m.id::text,
      'ttt:' || m.id || ':refund:' || m.player_o, 'Tic-Tac-Toe draw refund', '{}'::jsonb);
  END IF;

  UPDATE public.ttt_matches
  SET status = 'finished', winner_id = p_winner, end_reason = p_reason, winning_line = p_line,
      payout_coins = v_payout, turn_deadline = NULL, finished_at = now(), updated_at = now()
  WHERE id = p_match_id
  RETURNING * INTO m;

  -- Both players earn the fixed play reward (held until each watches the ad).
  PERFORM public.credit_play_reward(m.player_x, 'tic_tac_toe', m.id::text, 'ttt:' || m.id || ':play:' || m.player_x,
    'Tic-Tac-Toe match', jsonb_build_object('reason', p_reason));
  IF m.player_o IS NOT NULL THEN
    PERFORM public.credit_play_reward(m.player_o, 'tic_tac_toe', m.id::text, 'ttt:' || m.id || ':play:' || m.player_o,
      'Tic-Tac-Toe match', jsonb_build_object('reason', p_reason));
  END IF;
  RETURN m;
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_game_session_end(
  p_user_id uuid,
  p_session_id uuid,
  p_duration_seconds int,
  p_ad_impressions int DEFAULT 0
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_rules jsonb;
  v_s public.game_sessions%ROWTYPE;
  v_game public.game_catalog%ROWTYPE;
  v_min int; v_max int; v_skew int; v_cap int; v_cpm int;
  v_elapsed numeric;
  v_reason text;
  v_coins int := 0;
  v_earned_today int;
  v_mission jsonb := NULL;
  v_capped boolean := false;
BEGIN
  PERFORM public.assert_user_active(p_user_id);
  IF p_duration_seconds IS NULL OR p_duration_seconds < 0 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: duration_seconds must be a non-negative integer';
  END IF;
  IF p_ad_impressions IS NULL OR p_ad_impressions < 0 OR p_ad_impressions > 1000 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: ad_impressions must be between 0 and 1000';
  END IF;

  SELECT * INTO v_s FROM public.game_sessions WHERE id = p_session_id FOR UPDATE;
  IF NOT FOUND OR v_s.user_id <> p_user_id THEN
    RAISE EXCEPTION 'NOT_FOUND: game session not found';
  END IF;

  -- Idempotent replay of an already-closed session
  IF v_s.status <> 'active' THEN
    RETURN jsonb_build_object('session_id', v_s.id, 'status', v_s.status, 'replayed', true,
      'duration_seconds', v_s.duration_seconds, 'coins_credited', v_s.coins_credited,
      'reason', v_s.reject_reason);
  END IF;

  SELECT value INTO v_rules FROM public.app_config WHERE key = 'game_rules';
  v_rules := COALESCE(v_rules, '{}'::jsonb);
  v_min := COALESCE((v_rules->>'min_duration_seconds')::int, 30);
  v_max := COALESCE((v_rules->>'max_duration_seconds')::int, 3600);
  v_skew := COALESCE((v_rules->>'elapsed_skew_seconds')::int, 15);
  v_cap := COALESCE((v_rules->>'daily_coin_cap')::int, 300);
  SELECT * INTO v_game FROM public.game_catalog WHERE id = v_s.game_id;
  v_cpm := COALESCE(v_game.coins_per_minute, (v_rules->>'coins_per_minute')::int, 2);

  v_elapsed := extract(epoch FROM (clock_timestamp() - v_s.started_at));

  IF p_duration_seconds < v_min THEN
    v_reason := 'duration_too_short';
  ELSIF p_duration_seconds > v_max THEN
    v_reason := 'duration_too_long';
  ELSIF p_duration_seconds > v_elapsed + v_skew THEN
    v_reason := 'duration_exceeds_elapsed';
  END IF;

  IF v_reason IS NOT NULL THEN
    UPDATE public.game_sessions
       SET status = 'rejected', ended_at = now(), duration_seconds = p_duration_seconds,
           ad_impressions = p_ad_impressions, reject_reason = v_reason
     WHERE id = v_s.id;
    RETURN jsonb_build_object('session_id', v_s.id, 'status', 'rejected', 'reason', v_reason,
      'duration_seconds', p_duration_seconds, 'coins_credited', 0);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('game_session:' || p_user_id::text, 0));
  SELECT COALESCE(sum(coins_credited), 0) INTO v_earned_today FROM public.game_sessions
   WHERE user_id = p_user_id AND status = 'completed'
     AND public.npt_date(started_at) = public.npt_date(now());

  -- In-app games earn the fixed play reward per finished session; partner
  -- catalog games keep paying per minute.
  IF v_game.provider_id = 'jeetyo' THEN
    v_coins := public.game_ad_reward_coins()::int;
  ELSE
    v_coins := floor(p_duration_seconds / 60.0 * v_cpm)::int;
  END IF;
  IF v_coins > v_cap - v_earned_today THEN
    v_coins := GREATEST(v_cap - v_earned_today, 0);
    v_capped := true;
  END IF;

  UPDATE public.game_sessions
     SET status = 'completed', ended_at = now(), duration_seconds = p_duration_seconds,
         ad_impressions = p_ad_impressions, coins_credited = v_coins,
         reject_reason = CASE WHEN v_capped THEN 'daily_coin_cap' END
   WHERE id = v_s.id;

  IF v_coins > 0 THEN
    PERFORM public.rpc_wallet_credit(
      p_user_id, v_coins::bigint, 'game', v_s.id::text, 'game_session:' || v_s.id::text,
      format('Game: %s (%s s)', v_game.title, p_duration_seconds),
      jsonb_build_object('game_id', v_game.id, 'duration_seconds', p_duration_seconds,
                         'ad_impressions', p_ad_impressions));
  END IF;

  v_mission := public.rpc_update_mission_progress(p_user_id, 'play_games', 1);

  RETURN jsonb_build_object('session_id', v_s.id, 'status', 'completed',
    'duration_seconds', p_duration_seconds, 'coins_credited', v_coins, 'capped', v_capped,
    'mission', v_mission,
    'wallet', (SELECT jsonb_build_object('balance_cached', balance_cached, 'locked_balance', locked_balance)
                 FROM public.wallets WHERE user_id = p_user_id));
END;
$$;
