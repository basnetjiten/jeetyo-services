-- Fix: rpc_claim_spin_v2 returned `segment_index` = the day's spin count
-- (1, 2, 3…) instead of the winning segment's position, so the app could not
-- land the wheel on the prize the server actually credited.
--
-- `segment_index` is now the 0-based position of the winning segment among
-- active spin_configs ordered by sort_order (the same order GET /v1/spin
-- returns `segments`). Also returns `segment_id` and `spin_index` (the old
-- per-day counter). Odds, limits and crediting are unchanged.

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
    'wallet', to_jsonb(v_wallet)
  );
END;
$$;
