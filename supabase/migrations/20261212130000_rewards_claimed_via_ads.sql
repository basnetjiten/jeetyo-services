-- Rewards are claimed by watching a rewarded ad.
--
-- Product decision (2026-12-12): coins won in games and in-app rewards are NOT
-- credited when won. They are held as an `unclaimed` pending reward. The user
-- taps Claim, watches a rewarded ad, and only Google's signed SSV postback for
-- that ad (ad-reward-callback, custom_data `claim:<nonce>`) credits the wallet.
-- An unclaimed reward never expires.
--
-- Held (gated) ledger sources: checkin, spin, mission, quest, game (classic
-- games), scratch, slots, cups, tic_tac_toe. Arcade refunds (ttt draw /
-- cancel / no opponent: idempotency key contains ':refund:') are NOT held: they
-- return the player's own stake. Partner payouts (offerwall, survey, playtime,
-- video), referral, leaderboard, withdrawal bonus and store refunds are not held.
--
-- The gate lives in rpc_wallet_credit itself, so every code path that credits a
-- gated source is held, including future ones. rpc_reward_claim_settle is the
-- only way to credit a gated source: it sets the transaction-local flag
-- `jeetyo.reward_claim = on` around its own rpc_wallet_credit call.

-- ─── 1. Pending rewards ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.pending_rewards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  source public.ledger_source NOT NULL,
  amount bigint NOT NULL CHECK (amount > 0),
  reference_id text,
  idempotency_key text NOT NULL,
  description text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'unclaimed' CHECK (status IN ('unclaimed', 'claimed')),
  ledger_entry_id uuid,
  ad_transaction_id text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  CONSTRAINT pending_rewards_user_source_key UNIQUE (user_id, source, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_pending_rewards_user_status_created
  ON public.pending_rewards (user_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pending_rewards_user_reference
  ON public.pending_rewards (user_id, source, reference_id);
ALTER TABLE public.pending_rewards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pending_rewards FROM anon, authenticated;

-- One row per Claim tap: the nonce travels to AdMob as SSV custom_data.
-- Any verified attempt claims the reward (a user may tap again before an
-- earlier ad's postback arrives); the reward is credited once.
CREATE TABLE IF NOT EXISTS public.reward_claim_attempts (
  nonce uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reward_id uuid NOT NULL REFERENCES public.pending_rewards(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'verified')),
  ad_transaction_id text UNIQUE,
  ad_network text,
  created_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_reward_claim_attempts_reward ON public.reward_claim_attempts (reward_id);
ALTER TABLE public.reward_claim_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reward_claim_attempts FROM anon, authenticated;

-- ─── 2. Which credits are held ──────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.reward_requires_ad(p_source public.ledger_source, p_idempotency_key text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT p_source::text IN ('checkin', 'spin', 'mission', 'quest', 'game', 'scratch', 'slots', 'cups', 'tic_tac_toe')
     AND COALESCE(p_idempotency_key, '') NOT LIKE '%:refund:%';
$$;

-- ─── 3. Central credit: held unless settling a claim ────────────────────────
-- Same as 20261129000003 (sprint 5) plus the gate before the balance update.
-- Held: returns {held: true, pending_reward, wallet (unchanged), ledger_entry: null}.
CREATE OR REPLACE FUNCTION public.rpc_wallet_credit(
  p_user_id uuid,
  p_amount bigint,
  p_source public.ledger_source,
  p_reference_id text DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL,
  p_description text DEFAULT NULL,
  p_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_wallet public.wallets%ROWTYPE;
  v_existing public.ledger_entries%ROWTYPE;
  v_ledger public.ledger_entries%ROWTYPE;
  v_pending public.pending_rewards%ROWTYPE;
  v_key text;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: credit amount must be positive';
  END IF;

  SELECT * INTO v_wallet
  FROM public.wallets
  WHERE user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: wallet not found for user %', p_user_id;
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_existing
    FROM public.ledger_entries
    WHERE user_id = p_user_id
      AND source = p_source
      AND idempotency_key = p_idempotency_key
    LIMIT 1;

    IF FOUND THEN
      RETURN jsonb_build_object(
        'replayed', true,
        'ledger_entry', to_jsonb(v_existing),
        'wallet', to_jsonb(v_wallet)
      );
    END IF;
  END IF;

  -- Gate: game wins and in-app rewards wait for a claim with a completed ad.
  IF public.reward_requires_ad(p_source, p_idempotency_key)
     AND COALESCE(current_setting('jeetyo.reward_claim', true), '') <> 'on' THEN
    v_key := COALESCE(p_idempotency_key, p_source::text || ':' || COALESCE(p_reference_id, '') || ':' || gen_random_uuid());
    INSERT INTO public.pending_rewards (user_id, source, amount, reference_id, idempotency_key, description, metadata)
    VALUES (p_user_id, p_source, p_amount, p_reference_id, v_key, p_description, COALESCE(p_metadata, '{}'::jsonb))
    ON CONFLICT (user_id, source, idempotency_key) DO NOTHING;
    SELECT * INTO v_pending FROM public.pending_rewards
    WHERE user_id = p_user_id AND source = p_source AND idempotency_key = v_key;
    RETURN jsonb_build_object(
      'replayed', false,
      'held', true,
      'pending_reward', to_jsonb(v_pending),
      'ledger_entry', NULL,
      'wallet', to_jsonb(v_wallet)
    );
  END IF;

  UPDATE public.wallets
  SET balance_cached = balance_cached + p_amount,
      lifetime_earned = lifetime_earned + p_amount,
      updated_at = now()
  WHERE user_id = p_user_id
  RETURNING * INTO v_wallet;

  INSERT INTO public.ledger_entries (
    user_id, entry_type, source, amount,
    balance_before, balance_after,
    locked_before, locked_after,
    reference_id, idempotency_key, description, metadata
  )
  VALUES (
    p_user_id, 'credit', p_source, p_amount,
    v_wallet.balance_cached - p_amount, v_wallet.balance_cached,
    v_wallet.locked_balance, v_wallet.locked_balance,
    p_reference_id, p_idempotency_key, p_description, COALESCE(p_metadata, '{}'::jsonb)
  )
  RETURNING * INTO v_ledger;

  -- Sprint 5: referral qualification + commission. Never fails the credit itself.
  IF p_source <> 'referral' THEN
    BEGIN
      PERFORM public.process_referral_on_credit(v_ledger);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'process_referral_on_credit failed for ledger %: %', v_ledger.id, SQLERRM;
    END;
  END IF;

  RETURN jsonb_build_object(
    'replayed', false,
    'ledger_entry', to_jsonb(v_ledger),
    'wallet', to_jsonb(v_wallet)
  );
END;
$$;

-- ─── 4. Claim: start (issue nonce) and settle (credit) ──────────────────────
CREATE OR REPLACE FUNCTION public.rpc_reward_claim_start(p_user_id uuid, p_reward_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_reward public.pending_rewards%ROWTYPE;
  v_attempt public.reward_claim_attempts%ROWTYPE;
BEGIN
  PERFORM public.assert_user_active(p_user_id);
  SELECT * INTO v_reward FROM public.pending_rewards WHERE id = p_reward_id AND user_id = p_user_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: reward not found';
  END IF;
  IF v_reward.status = 'claimed' THEN
    RAISE EXCEPTION 'ALREADY_CLAIMED: reward already claimed';
  END IF;

  INSERT INTO public.reward_claim_attempts (reward_id, user_id)
  VALUES (v_reward.id, p_user_id)
  RETURNING * INTO v_attempt;

  RETURN jsonb_build_object('nonce', v_attempt.nonce, 'reward', to_jsonb(v_reward));
END;
$$;

-- Called by ad-reward-callback after Google's SSV signature is verified (and by
-- the API only when REWARD_CLAIM_TRUST_CLIENT is enabled outside production).
-- Idempotent: a replayed postback or a second verified attempt returns the
-- already-claimed reward without crediting again.
CREATE OR REPLACE FUNCTION public.rpc_reward_claim_settle(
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
  v_attempt public.reward_claim_attempts%ROWTYPE;
  v_reward public.pending_rewards%ROWTYPE;
  v_credit jsonb;
BEGIN
  IF p_ad_transaction_id IS NULL OR length(trim(p_ad_transaction_id)) = 0 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: ad transaction id is required';
  END IF;

  SELECT * INTO v_attempt FROM public.reward_claim_attempts WHERE nonce = p_nonce AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: claim attempt not found';
  END IF;

  SELECT * INTO v_reward FROM public.pending_rewards WHERE id = v_attempt.reward_id FOR UPDATE;

  IF v_attempt.status = 'issued' THEN
    UPDATE public.reward_claim_attempts
       SET status = 'verified', ad_transaction_id = p_ad_transaction_id, ad_network = p_ad_network, verified_at = now()
     WHERE nonce = p_nonce;
  END IF;

  IF v_reward.status = 'claimed' THEN
    RETURN jsonb_build_object('claimed', true, 'replayed', true, 'reward', to_jsonb(v_reward),
      'wallet', (SELECT to_jsonb(w) FROM public.wallets w WHERE w.user_id = p_user_id));
  END IF;

  PERFORM set_config('jeetyo.reward_claim', 'on', true);
  v_credit := public.rpc_wallet_credit(
    v_reward.user_id, v_reward.amount, v_reward.source, v_reward.reference_id, v_reward.idempotency_key,
    v_reward.description,
    v_reward.metadata || jsonb_build_object('claimed_via_ad', true, 'reward_id', v_reward.id,
                                            'ad_transaction_id', p_ad_transaction_id));
  PERFORM set_config('jeetyo.reward_claim', 'off', true);

  UPDATE public.pending_rewards
     SET status = 'claimed', claimed_at = now(), ad_transaction_id = p_ad_transaction_id,
         ledger_entry_id = NULLIF(v_credit->'ledger_entry'->>'id', '')::uuid
   WHERE id = v_reward.id
  RETURNING * INTO v_reward;

  -- Quest progress kept the ledger id; fill it now that the reward is paid.
  IF v_reward.source = 'quest' THEN
    UPDATE public.quest_progress
       SET ledger_entry_id = v_reward.ledger_entry_id, updated_at = now()
     WHERE user_id = v_reward.user_id AND quest_id::text = v_reward.reference_id;
  END IF;

  RETURN jsonb_build_object('claimed', true, 'replayed', false, 'reward', to_jsonb(v_reward),
    'wallet', v_credit->'wallet', 'ledger_entry', v_credit->'ledger_entry');
END;
$$;

REVOKE ALL ON FUNCTION public.reward_requires_ad(public.ledger_source, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_reward_claim_start(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_reward_claim_settle(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_reward_claim_start(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_reward_claim_settle(uuid, uuid, text, text) TO service_role;

-- ─── 5. Built-in (in-app) games get server sessions ─────────────────────────
-- The six classic games run in the app; a session (start → end with duration)
-- earns coins per minute like catalog games, held for claim. provider 'jeetyo'
-- rows are excluded from the Fun Zone catalog (GET /v1/games).
INSERT INTO public.game_catalog (provider_id, external_game_id, title, game_url, category, active, sort_order)
SELECT 'jeetyo', g.code, g.title, 'https://jeetyo.app/games/' || g.code, g.category, true, 1000 + g.ord
FROM (VALUES
  ('crossword', 'Crossword', 'word', 1),
  ('word_search', 'Word Search', 'word', 2),
  ('trivia_quiz', 'Trivia Quiz', 'trivia', 3),
  ('sudoku', 'Sudoku', 'puzzle', 4),
  ('memory_match', 'Memory Match', 'puzzle', 5),
  ('game_2048', '2048', 'arcade', 6)
) AS g(code, title, category, ord)
WHERE NOT EXISTS (
  SELECT 1 FROM public.game_catalog c WHERE c.provider_id = 'jeetyo' AND c.external_game_id = g.code
);

-- ─── 6. Responses of claim RPCs carry the held reward ───────────────────────
-- Unchanged bodies except the RETURN gains 'pending_reward' (and spin/checkin
-- their claim id), so the app can show the Claim button right away.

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
  v_missed int := 0;
  v_shields_used int := 0;
BEGIN
  IF EXISTS (SELECT 1 FROM public.users WHERE id = p_user_id AND status <> 'active') THEN
    RAISE EXCEPTION 'ACCOUNT_NOT_ACTIVE: user account is not active';
  END IF;

  SELECT * INTO v_existing
  FROM public.checkin_claims_v2
  WHERE user_id = p_user_id AND claim_date = v_today;
  IF FOUND THEN
    RAISE EXCEPTION 'ALREADY_CLAIMED: today (%) check-in already claimed', v_today;
  END IF;

  SELECT COALESCE(MAX(day_number), 7) INTO v_max_day FROM public.checkin_configs;

  SELECT * INTO v_streak FROM public.user_streaks WHERE user_id = p_user_id FOR UPDATE;
  IF FOUND AND v_streak.last_checkin_date IS NOT NULL AND v_streak.current_streak > 0 THEN
    v_missed := GREATEST((v_today - v_streak.last_checkin_date) - 1, 0);
  END IF;

  IF FOUND AND v_streak.last_checkin_date = v_yesterday THEN
    v_current_streak := v_streak.current_streak + 1;
  ELSIF FOUND AND v_missed > 0 AND v_missed <= COALESCE(v_streak.streak_shields, 0) THEN
    v_shields_used := v_missed;
    v_current_streak := v_streak.current_streak + 1;
  ELSE
    v_current_streak := 1;
  END IF;
  v_streak_day := ((v_current_streak - 1) % v_max_day) + 1;

  SELECT reward_coins INTO v_reward FROM public.checkin_configs WHERE day_number = v_streak_day;
  IF v_reward IS NULL THEN
    v_reward := 10;
  END IF;

  SELECT reward_coins INTO v_next_reward
  FROM public.checkin_configs
  WHERE day_number = CASE WHEN v_streak_day >= v_max_day THEN 1 ELSE v_streak_day + 1 END;
  IF v_next_reward IS NULL THEN
    v_next_reward := 10;
  END IF;

  INSERT INTO public.checkin_claims_v2 (user_id, claim_date, streak_day, coins_awarded)
  VALUES (p_user_id, v_today, v_streak_day, v_reward)
  RETURNING * INTO v_claim;

  v_credit := public.rpc_wallet_credit(
    p_user_id,
    v_reward,
    'checkin',
    v_claim.id::text,
    'checkin:' || v_today::text,
    'Daily check-in streak day ' || v_streak_day,
    jsonb_build_object('streak_day', v_streak_day, 'claim_date', v_today, 'shields_used', v_shields_used)
  );

  INSERT INTO public.user_streaks (user_id, current_streak, longest_streak, last_checkin_date, streak_shields, updated_at)
  VALUES (p_user_id, v_current_streak, v_current_streak, v_today, 0, now())
  ON CONFLICT (user_id) DO UPDATE SET
    current_streak = EXCLUDED.current_streak,
    longest_streak = GREATEST(user_streaks.longest_streak, EXCLUDED.current_streak),
    last_checkin_date = EXCLUDED.last_checkin_date,
    streak_shields = GREATEST(user_streaks.streak_shields - v_shields_used, 0),
    updated_at = now()
  RETURNING * INTO v_streak;

  PERFORM public.rpc_update_mission_progress(p_user_id, 'checkin_streak'::public.mission_type_enum, 1, v_current_streak);

  RETURN jsonb_build_object(
    'streak_day', v_streak_day,
    'current_streak', v_current_streak,
    'coins_awarded', v_reward,
    'next_reward', v_next_reward,
    'shields_used', v_shields_used,
    'streak_shields', v_streak.streak_shields,
    'wallet', v_credit->'wallet',
    'ledger_entry', v_credit->'ledger_entry',
    'claim_id', v_claim.id,
    'pending_reward', v_credit->'pending_reward'
  );
END;
$$;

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
    'wallet', to_jsonb(v_wallet),
    'claim_id', v_claim.id,
    'pending_reward', v_credit->'pending_reward'
  );
END;
$$;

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
    'ledger_entry', v_credit->'ledger_entry',
    'pending_reward', v_credit->'pending_reward'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_quest_claim(p_user_id uuid, p_quest_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_today date := public.npt_date(now());
  v_q public.quest_chains%ROWTYPE;
  v_p public.quest_progress%ROWTYPE;
  v_eval jsonb;
  v_credit jsonb;
BEGIN
  PERFORM public.assert_user_active(p_user_id);
  SELECT * INTO v_q FROM public.quest_chains WHERE id = p_quest_id AND active;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: quest not found'; END IF;
  IF v_q.start_date > v_today THEN RAISE EXCEPTION 'NOT_STARTED: quest has not started'; END IF;
  IF v_q.end_date IS NOT NULL AND v_q.end_date < v_today THEN RAISE EXCEPTION 'MISSION_EXPIRED: quest has ended'; END IF;

  INSERT INTO public.quest_progress (user_id, quest_id) VALUES (p_user_id, p_quest_id)
  ON CONFLICT (user_id, quest_id) DO NOTHING;
  SELECT * INTO v_p FROM public.quest_progress WHERE user_id = p_user_id AND quest_id = p_quest_id FOR UPDATE;
  IF v_p.claimed THEN RAISE EXCEPTION 'ALREADY_CLAIMED: quest reward already claimed'; END IF;

  v_eval := public.quest_evaluate(p_user_id, v_q);
  IF NOT (v_eval->>'completed')::boolean THEN
    RAISE EXCEPTION 'NOT_COMPLETED: step % of % is not complete',
      (v_eval->>'current_step')::int + 1, (v_eval->>'total_steps')::int;
  END IF;

  v_credit := public.rpc_wallet_credit(
    p_user_id, v_q.reward_coins::bigint, 'quest', v_q.id::text, 'quest:' || v_q.id::text,
    'Quest reward: ' || v_q.title_en, jsonb_build_object('quest_id', v_q.id));

  UPDATE public.quest_progress
     SET current_step = (v_eval->>'current_step')::int, completed = true, claimed = true,
         claimed_at = now(), ledger_entry_id = NULLIF(v_credit->'ledger_entry'->>'id', '')::uuid, updated_at = now()
   WHERE id = v_p.id;

  PERFORM public.queue_notification(
    p_user_id, 'quest_complete', 'Quest complete!',
    format('%s — claim your %s coins.', v_q.title_en, v_q.reward_coins),
    jsonb_build_object('quest_id', v_q.id, 'coins', v_q.reward_coins),
    'क्वेस्ट पूरा भयो!', format('%s — आफ्नो %s सिक्का दाबी गर्नुहोस्।', COALESCE(v_q.title_ne, v_q.title_en), v_q.reward_coins),
    'quest_complete:' || v_q.id || ':' || p_user_id);

  RETURN jsonb_build_object('quest_id', v_q.id, 'reward_coins', v_q.reward_coins,
    'wallet', v_credit->'wallet', 'ledger_entry_id', v_credit->'ledger_entry'->>'id',
    'pending_reward', v_credit->'pending_reward') || v_eval;
END;
$$;
