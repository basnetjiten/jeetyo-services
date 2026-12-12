-- ════════════════════════════════════════════════════════════════════════════
-- Arcade: Scratch Card, Mega Slots, Three Cups, Tic-Tac-Toe (online, 2 players)
--
-- Every game is paid with earned coins (entry cost / bet / stake, defaults in app_config)
-- and settled here, in one transaction per action, through rpc_wallet_debit /
-- rpc_wallet_credit (ledger + idempotency keys). Random draws use gen_random_bytes, the
-- same method as rpc_claim_spin_v2; the app only animates the result it is sent.
-- Only service_role (the NestJS API) can execute these functions.
-- ════════════════════════════════════════════════════════════════════════════

-- ─── 0. Config (admin-editable; RPCs fall back to these defaults) ───────────
INSERT INTO public.app_config (key, value) VALUES
  ('scratch_rules', '{"enabled": true, "card_cost": 20, "daily_limit": 20}'::jsonb),
  ('slots_rules',   '{"enabled": true, "bet_options": [10, 25, 50, 100], "default_bet": 10, "daily_limit": 100}'::jsonb),
  ('cups_rules',    '{"enabled": true, "bet_options": [10, 25, 50, 100], "default_bet": 10, "daily_limit": 30,
                      "multipliers": [1.5, 2.5, 5],
                      "rounds": [{"swaps": 6, "swap_ms": 520}, {"swaps": 9, "swap_ms": 400}, {"swaps": 13, "swap_ms": 300}]}'::jsonb),
  ('ttt_rules',     '{"enabled": true, "stake_options": [10, 25, 50, 100], "default_stake": 10,
                      "turn_seconds": 20, "waiting_minutes": 10, "rake_percent": 0}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- ─── 1. Helpers ─────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.arcade_rules(p_key text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT COALESCE((SELECT value FROM public.app_config WHERE key = p_key), '{}'::jsonb);
$$;

-- Crypto-grade integer in [0, p_n): 56 random bits, negligible modulo bias for small n.
CREATE OR REPLACE FUNCTION public.arcade_random_below(p_n bigint)
RETURNS bigint LANGUAGE sql VOLATILE SET search_path = public AS $$
  SELECT (('x' || encode(extensions.gen_random_bytes(7), 'hex'))::bit(56)::bigint) % GREATEST(p_n, 1);
$$;

CREATE OR REPLACE FUNCTION public.arcade_assert_enabled(p_rules jsonb)
RETURNS void LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF COALESCE((p_rules->>'enabled')::boolean, true) = false THEN
    RAISE EXCEPTION 'PROVIDER_DISABLED: this game is turned off';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.arcade_assert_bet(p_rules jsonb, p_options_key text, p_bet bigint)
RETURNS void LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF p_bet IS NULL OR p_bet < 0 OR NOT COALESCE(p_rules->p_options_key, '[]'::jsonb) @> to_jsonb(p_bet) THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: % coins is not an allowed amount', p_bet;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.arcade_wallet_json(p_user_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object(
    'balance_cached', w.balance_cached,
    'locked_balance', w.locked_balance,
    'lifetime_earned', w.lifetime_earned,
    'lifetime_withdrawn', w.lifetime_withdrawn)
  FROM public.wallets w WHERE w.user_id = p_user_id;
$$;

-- Locks the wallet row: serializes every coin action of one user.
CREATE OR REPLACE FUNCTION public.arcade_lock_wallet(p_user_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM 1 FROM public.wallets WHERE user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: wallet not found'; END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.arcade_display_name(p_user_id uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(NULLIF(split_part(trim(COALESCE(full_name, '')), ' ', 1), ''), 'Player')
  FROM public.users WHERE id = p_user_id;
$$;

-- ─── 2. Tables ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.scratch_prizes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label text NOT NULL,
  symbol text NOT NULL,                        -- shown 3× on a winning card; 'none' = no prize
  reward_coins bigint NOT NULL CHECK (reward_coins >= 0),
  weight integer NOT NULL CHECK (weight > 0),
  is_active boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.scratch_plays (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  play_date date NOT NULL,
  prize_id uuid REFERENCES public.scratch_prizes(id) ON DELETE SET NULL,
  prize_label text NOT NULL,
  symbol text NOT NULL,
  cost_coins bigint NOT NULL CHECK (cost_coins >= 0),
  reward_coins bigint NOT NULL CHECK (reward_coins >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_scratch_plays_user_date ON public.scratch_plays (user_id, play_date);

-- Outcome table: one row per paying combination on the middle payline (N of a kind from
-- reel 1) plus one no-win row (symbol NULL). The draw picks a row by weight, so the
-- published odds are exactly these weights.
CREATE TABLE IF NOT EXISTS public.slot_paytable (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label text NOT NULL,
  symbol text,
  match_count integer CHECK (match_count IS NULL OR match_count BETWEEN 3 AND 5),
  multiplier numeric(10, 2) NOT NULL CHECK (multiplier >= 0),
  weight integer NOT NULL CHECK (weight > 0),
  is_active boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((symbol IS NULL) = (match_count IS NULL))
);

CREATE TABLE IF NOT EXISTS public.slot_spins (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  play_date date NOT NULL,
  outcome_id uuid REFERENCES public.slot_paytable(id) ON DELETE SET NULL,
  outcome_label text NOT NULL,
  symbol text,
  match_count integer,
  bet_coins bigint NOT NULL CHECK (bet_coins >= 0),
  multiplier numeric(10, 2) NOT NULL,
  payout_coins bigint NOT NULL CHECK (payout_coins >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_slot_spins_user_date ON public.slot_spins (user_id, play_date);

-- rounds (secret until picked): [{start_cup, swaps: [[a,b],…], swap_ms, pearl_cup}]
CREATE TABLE IF NOT EXISTS public.cups_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  play_date date NOT NULL,
  bet_coins bigint NOT NULL CHECK (bet_coins >= 0),
  status text NOT NULL DEFAULT 'playing'
    CHECK (status IN ('playing', 'cleared', 'cashed_out', 'lost', 'expired')),
  current_round integer NOT NULL DEFAULT 1,
  total_rounds integer NOT NULL,
  rounds jsonb NOT NULL,
  multipliers jsonb NOT NULL,
  round_issued_at timestamptz NOT NULL DEFAULT now(),
  last_pick integer,
  payout_coins bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_cups_sessions_user_date ON public.cups_sessions (user_id, play_date);
CREATE INDEX IF NOT EXISTS idx_cups_sessions_open ON public.cups_sessions (status, updated_at)
  WHERE status IN ('playing', 'cleared');

CREATE TABLE IF NOT EXISTS public.ttt_matches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stake_coins bigint NOT NULL CHECK (stake_coins >= 0),
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'active', 'finished', 'cancelled')),
  is_private boolean NOT NULL DEFAULT false,
  invite_code text UNIQUE,
  player_x uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  player_o uuid REFERENCES public.users(id) ON DELETE CASCADE,
  player_x_name text NOT NULL DEFAULT 'Player',
  player_o_name text,
  board text NOT NULL DEFAULT '---------' CHECK (board ~ '^[-XO]{9}$'),
  next_turn text NOT NULL DEFAULT 'X' CHECK (next_turn IN ('X', 'O')),
  move_count integer NOT NULL DEFAULT 0,
  turn_seconds integer NOT NULL DEFAULT 20,
  turn_deadline timestamptz,
  winner_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  end_reason text CHECK (end_reason IN ('line', 'draw', 'forfeit', 'timeout', 'cancelled', 'expired')),
  winning_line integer[],
  payout_coins bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CHECK (player_o IS NULL OR player_o <> player_x)
);
CREATE INDEX IF NOT EXISTS idx_ttt_waiting ON public.ttt_matches (stake_coins, created_at)
  WHERE status = 'waiting' AND NOT is_private;
CREATE INDEX IF NOT EXISTS idx_ttt_player_x ON public.ttt_matches (player_x, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ttt_player_o ON public.ttt_matches (player_o, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ttt_active_deadline ON public.ttt_matches (turn_deadline) WHERE status = 'active';

-- RLS: clients read only their own rows (Realtime needs SELECT on ttt_matches for both
-- players); every write goes through the RPCs below as service_role.
ALTER TABLE public.scratch_prizes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scratch_plays ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.slot_paytable ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.slot_spins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cups_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ttt_matches ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS scratch_plays_read_own ON public.scratch_plays;
CREATE POLICY scratch_plays_read_own ON public.scratch_plays FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);
DROP POLICY IF EXISTS slot_spins_read_own ON public.slot_spins;
CREATE POLICY slot_spins_read_own ON public.slot_spins FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);
DROP POLICY IF EXISTS ttt_matches_read_players ON public.ttt_matches;
CREATE POLICY ttt_matches_read_players ON public.ttt_matches FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) IN (player_x, player_o));
-- cups_sessions.rounds holds the answers: no client read policy at all.

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.ttt_matches;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
  END IF;
END $$;

-- ─── 3. Seeds (only into empty tables, so admin edits survive re-runs) ──────
-- Scratch, card cost 20: total weight 1000, expected win 17.58 coins (88% return).
INSERT INTO public.scratch_prizes (label, symbol, reward_coins, weight, sort_order)
SELECT * FROM (VALUES
  ('No match', 'none', 0::bigint, 500, 0),
  ('3 Coins', 'coin', 10::bigint, 220, 1),
  ('3 Clovers', 'clover', 20::bigint, 130, 2),
  ('3 Stars', 'star', 40::bigint, 92, 3),
  ('3 Gems', 'gem', 100::bigint, 45, 4),
  ('3 Crowns', 'crown', 300::bigint, 12, 5),
  ('Golden Pearl Jackpot', 'pearl', 1000::bigint, 1, 6)
) AS v(label, symbol, reward_coins, weight, sort_order)
WHERE NOT EXISTS (SELECT 1 FROM public.scratch_prizes);

-- Slots: total weight 10000, hit rate 21.2%, expected return 0.896 × bet.
INSERT INTO public.slot_paytable (label, symbol, match_count, multiplier, weight, sort_order)
SELECT * FROM (VALUES
  ('No win', NULL, NULL, 0.00, 7880, 0),
  ('3 Cherries', 'cherry', 3, 2.00, 900, 1),
  ('3 Lemons', 'lemon', 3, 3.00, 500, 2),
  ('3 Bells', 'bell', 3, 5.00, 350, 3),
  ('4 Cherries', 'cherry', 4, 6.00, 150, 4),
  ('3 Stars', 'star', 3, 8.00, 120, 5),
  ('4 Bells', 'bell', 4, 12.00, 50, 6),
  ('3 Sevens', 'seven', 3, 15.00, 30, 7),
  ('3 Diamonds', 'diamond', 3, 25.00, 12, 8),
  ('5 Stars', 'star', 5, 50.00, 5, 9),
  ('5 Sevens', 'seven', 5, 100.00, 2, 10),
  ('MEGA: 5 Diamonds', 'diamond', 5, 250.00, 1, 11)
) AS v(label, symbol, match_count, multiplier, weight, sort_order)
WHERE NOT EXISTS (SELECT 1 FROM public.slot_paytable);

-- ─── 4. Scratch Card ────────────────────────────────────────────────────────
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

-- ─── 5. Mega Slots ──────────────────────────────────────────────────────────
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

-- ─── 6. Three Cups (skill: track the cup hiding the golden pearl) ───────────
-- Bet once, clear up to N rounds (each faster), cash out after any cleared round at
-- bet × multipliers[round]. A wrong pick loses the bet. Rounds are generated by the API
-- (crypto RNG) and revealed one at a time; a pick faster than the shuffle is rejected.
CREATE OR REPLACE FUNCTION public.cups_public_round(s public.cups_sessions)
RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_object(
    'session_id', s.id,
    'status', s.status,
    'bet_coins', s.bet_coins,
    'round', s.current_round,
    'total_rounds', s.total_rounds,
    'multipliers', s.multipliers,
    'start_cup', (s.rounds->(s.current_round - 1)->>'start_cup')::int,
    'swaps', s.rounds->(s.current_round - 1)->'swaps',
    'swap_ms', (s.rounds->(s.current_round - 1)->>'swap_ms')::int);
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

-- Pays a cleared session at its current multiplier. Caller holds the row lock.
CREATE OR REPLACE FUNCTION public.cups_pay(p_session_id uuid)
RETURNS public.cups_sessions LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_s public.cups_sessions%ROWTYPE;
  v_payout bigint;
BEGIN
  SELECT * INTO v_s FROM public.cups_sessions WHERE id = p_session_id;
  v_payout := floor(v_s.bet_coins * (v_s.multipliers->>(v_s.current_round - 1))::numeric)::bigint;
  IF v_payout > 0 THEN
    PERFORM public.rpc_wallet_credit(v_s.user_id, v_payout, 'cups', v_s.id::text, 'cups:' || v_s.id || ':win',
      'Three Cups win (round ' || v_s.current_round || ')',
      jsonb_build_object('round', v_s.current_round, 'bet', v_s.bet_coins));
  END IF;
  UPDATE public.cups_sessions
  SET status = 'cashed_out', payout_coins = v_payout, finished_at = now(), updated_at = now()
  WHERE id = p_session_id
  RETURNING * INTO v_s;
  RETURN v_s;
END;
$$;

-- Settles a user's open sessions idle for longer than p_idle (cleared → paid, playing → lost).
CREATE OR REPLACE FUNCTION public.cups_close_open(p_user_id uuid, p_idle interval)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_s public.cups_sessions%ROWTYPE;
  v_n int := 0;
BEGIN
  FOR v_s IN
    SELECT * FROM public.cups_sessions
    WHERE (p_user_id IS NULL OR user_id = p_user_id)
      AND status IN ('playing', 'cleared')
      AND updated_at <= now() - p_idle
    FOR UPDATE SKIP LOCKED
  LOOP
    IF v_s.status = 'cleared' THEN
      PERFORM public.cups_pay(v_s.id);
    ELSE
      UPDATE public.cups_sessions SET status = 'expired', finished_at = now(), updated_at = now() WHERE id = v_s.id;
    END IF;
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_cups_pick(p_user_id uuid, p_session_id uuid, p_cup int)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_s public.cups_sessions%ROWTYPE;
  v_round jsonb;
  v_pearl int;
  v_min_ms numeric;
  v_correct boolean;
  v_is_last boolean;
BEGIN
  PERFORM public.arcade_lock_wallet(p_user_id);
  SELECT * INTO v_s FROM public.cups_sessions WHERE id = p_session_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: game not found'; END IF;
  IF v_s.status <> 'playing' THEN
    RAISE EXCEPTION 'INVALID_STATE_TRANSITION: this round is already decided';
  END IF;
  IF p_cup IS NULL OR p_cup NOT BETWEEN 0 AND 2 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: cup must be 0, 1 or 2';
  END IF;

  v_round := v_s.rounds->(v_s.current_round - 1);
  v_pearl := (v_round->>'pearl_cup')::int;
  -- The shuffle must have finished on screen (70% of its length allows for latency).
  v_min_ms := jsonb_array_length(v_round->'swaps') * (v_round->>'swap_ms')::int * 0.7;
  IF now() < v_s.round_issued_at + make_interval(secs => v_min_ms / 1000.0) THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: wait for the cups to stop moving';
  END IF;

  v_correct := p_cup = v_pearl;
  v_is_last := v_s.current_round >= v_s.total_rounds;

  IF NOT v_correct THEN
    UPDATE public.cups_sessions
    SET status = 'lost', last_pick = p_cup, finished_at = now(), updated_at = now()
    WHERE id = v_s.id RETURNING * INTO v_s;
  ELSE
    UPDATE public.cups_sessions SET status = 'cleared', last_pick = p_cup, updated_at = now()
    WHERE id = v_s.id RETURNING * INTO v_s;
    IF v_is_last THEN
      v_s := public.cups_pay(v_s.id);
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'session_id', v_s.id,
    'status', v_s.status,
    'correct', v_correct,
    'pearl_cup', v_pearl,
    'round', v_s.current_round,
    'total_rounds', v_s.total_rounds,
    'bet_coins', v_s.bet_coins,
    'banked_coins', CASE WHEN v_correct
      THEN floor(v_s.bet_coins * (v_s.multipliers->>(v_s.current_round - 1))::numeric)::bigint ELSE 0 END,
    'next_coins', CASE WHEN v_correct AND NOT v_is_last
      THEN floor(v_s.bet_coins * (v_s.multipliers->>(v_s.current_round))::numeric)::bigint END,
    'payout_coins', v_s.payout_coins,
    'wallet', public.arcade_wallet_json(p_user_id));
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_cups_next(p_user_id uuid, p_session_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_s public.cups_sessions%ROWTYPE;
BEGIN
  SELECT * INTO v_s FROM public.cups_sessions WHERE id = p_session_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: game not found'; END IF;
  IF v_s.status <> 'cleared' OR v_s.current_round >= v_s.total_rounds THEN
    RAISE EXCEPTION 'INVALID_STATE_TRANSITION: no next round to play';
  END IF;
  UPDATE public.cups_sessions
  SET status = 'playing', current_round = current_round + 1, round_issued_at = now(), updated_at = now()
  WHERE id = v_s.id RETURNING * INTO v_s;
  RETURN public.cups_public_round(v_s);
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_cups_cashout(p_user_id uuid, p_session_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_s public.cups_sessions%ROWTYPE;
BEGIN
  PERFORM public.arcade_lock_wallet(p_user_id);
  SELECT * INTO v_s FROM public.cups_sessions WHERE id = p_session_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: game not found'; END IF;
  IF v_s.status <> 'cleared' THEN
    RAISE EXCEPTION 'INVALID_STATE_TRANSITION: nothing to cash out';
  END IF;
  v_s := public.cups_pay(v_s.id);
  RETURN jsonb_build_object(
    'session_id', v_s.id,
    'status', v_s.status,
    'round', v_s.current_round,
    'bet_coins', v_s.bet_coins,
    'payout_coins', v_s.payout_coins,
    'wallet', public.arcade_wallet_json(p_user_id));
END;
$$;

-- ─── 7. Tic-Tac-Toe online ──────────────────────────────────────────────────
-- Both players pay the stake on joining; winner takes the pot (minus rake_percent, 0 by
-- default), a draw refunds both, a cancelled waiting match refunds its creator.
-- Missing the turn deadline loses the match (resolved lazily on any read/move and by cron).
CREATE OR REPLACE FUNCTION public.ttt_match_json(m public.ttt_matches, p_user_id uuid)
RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT (to_jsonb(m) - 'invite_code') || jsonb_build_object(
    'invite_code', CASE WHEN m.player_x = p_user_id THEN m.invite_code END,
    'my_symbol', CASE WHEN m.player_x = p_user_id THEN 'X' WHEN m.player_o = p_user_id THEN 'O' END,
    'server_time', now());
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
  RETURN m;
END;
$$;

-- Caller holds the match row lock.
CREATE OR REPLACE FUNCTION public.ttt_resolve_timeout(p_match_id uuid)
RETURNS public.ttt_matches LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  m public.ttt_matches%ROWTYPE;
BEGIN
  SELECT * INTO m FROM public.ttt_matches WHERE id = p_match_id;
  IF m.status = 'active' AND m.turn_deadline IS NOT NULL AND m.turn_deadline + interval '3 seconds' < now() THEN
    m := public.ttt_settle(m.id, CASE WHEN m.next_turn = 'X' THEN m.player_o ELSE m.player_x END, 'timeout');
  END IF;
  RETURN m;
END;
$$;

CREATE OR REPLACE FUNCTION public.ttt_assert_no_open(p_user_id uuid)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.ttt_matches
             WHERE status IN ('waiting', 'active') AND p_user_id IN (player_x, player_o)) THEN
    RAISE EXCEPTION 'INVALID_STATE_TRANSITION: finish or cancel your current match first';
  END IF;
END;
$$;

-- Activates a waiting match with p_user_id as O. Caller holds the row lock.
CREATE OR REPLACE FUNCTION public.ttt_activate(p_match_id uuid, p_user_id uuid)
RETURNS public.ttt_matches LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  m public.ttt_matches%ROWTYPE;
BEGIN
  SELECT * INTO m FROM public.ttt_matches WHERE id = p_match_id;
  IF m.stake_coins > 0 THEN
    PERFORM public.rpc_wallet_debit(p_user_id, m.stake_coins, 'tic_tac_toe', m.id::text,
      'ttt:' || m.id || ':stake:' || p_user_id, 'Tic-Tac-Toe stake', jsonb_build_object('stake', m.stake_coins));
  END IF;
  UPDATE public.ttt_matches
  SET player_o = p_user_id,
      player_o_name = public.arcade_display_name(p_user_id),
      status = 'active',
      -- Coin flip for the first move.
      next_turn = CASE WHEN public.arcade_random_below(2) = 0 THEN 'X' ELSE 'O' END,
      turn_deadline = now() + make_interval(secs => turn_seconds),
      updated_at = now()
  WHERE id = p_match_id
  RETURNING * INTO m;
  RETURN m;
END;
$$;

CREATE OR REPLACE FUNCTION public.ttt_create(p_user_id uuid, p_stake bigint, p_private boolean)
RETURNS public.ttt_matches LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_rules jsonb := public.arcade_rules('ttt_rules');
  v_id uuid := gen_random_uuid();
  v_code text;
  m public.ttt_matches%ROWTYPE;
BEGIN
  IF p_private THEN
    LOOP
      v_code := upper(substr(encode(extensions.gen_random_bytes(4), 'hex'), 1, 6));
      EXIT WHEN NOT EXISTS (SELECT 1 FROM public.ttt_matches WHERE invite_code = v_code);
    END LOOP;
  END IF;
  IF p_stake > 0 THEN
    PERFORM public.rpc_wallet_debit(p_user_id, p_stake, 'tic_tac_toe', v_id::text,
      'ttt:' || v_id || ':stake:' || p_user_id, 'Tic-Tac-Toe stake', jsonb_build_object('stake', p_stake));
  END IF;
  INSERT INTO public.ttt_matches (id, stake_coins, is_private, invite_code, player_x, player_x_name, turn_seconds)
  VALUES (v_id, p_stake, p_private, v_code, p_user_id, public.arcade_display_name(p_user_id),
          COALESCE((v_rules->>'turn_seconds')::int, 20))
  RETURNING * INTO m;
  RETURN m;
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
  PERFORM public.arcade_assert_bet(v_rules, 'stake_options', p_stake);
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
  PERFORM public.arcade_assert_bet(v_rules, 'stake_options', p_stake);
  PERFORM public.arcade_lock_wallet(p_user_id);
  PERFORM public.ttt_assert_no_open(p_user_id);
  m := public.ttt_create(p_user_id, p_stake, true);
  PERFORM public.rpc_update_mission_progress(p_user_id, 'play_games'::public.mission_type_enum, 1);
  RETURN public.ttt_match_json(m, p_user_id) || jsonb_build_object('wallet', public.arcade_wallet_json(p_user_id));
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_ttt_join_code(p_user_id uuid, p_code text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_rules jsonb := public.arcade_rules('ttt_rules');
  m public.ttt_matches%ROWTYPE;
BEGIN
  PERFORM public.assert_user_active(p_user_id);
  PERFORM public.arcade_assert_enabled(v_rules);
  PERFORM public.arcade_lock_wallet(p_user_id);
  PERFORM public.ttt_assert_no_open(p_user_id);

  SELECT * INTO m FROM public.ttt_matches
  WHERE invite_code = upper(trim(p_code)) AND status = 'waiting'
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: no open match with this code'; END IF;
  IF m.player_x = p_user_id THEN RAISE EXCEPTION 'FORBIDDEN: you cannot join your own match'; END IF;

  m := public.ttt_activate(m.id, p_user_id);
  PERFORM public.rpc_update_mission_progress(p_user_id, 'play_games'::public.mission_type_enum, 1);
  RETURN public.ttt_match_json(m, p_user_id) || jsonb_build_object('wallet', public.arcade_wallet_json(p_user_id));
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_ttt_get(p_user_id uuid, p_match_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  m public.ttt_matches%ROWTYPE;
BEGIN
  SELECT * INTO m FROM public.ttt_matches WHERE id = p_match_id FOR UPDATE;
  IF NOT FOUND OR p_user_id NOT IN (m.player_x, COALESCE(m.player_o, m.player_x)) THEN
    RAISE EXCEPTION 'NOT_FOUND: match not found';
  END IF;
  m := public.ttt_resolve_timeout(m.id);
  RETURN public.ttt_match_json(m, p_user_id) || jsonb_build_object('wallet', public.arcade_wallet_json(p_user_id));
END;
$$;

-- Most recent waiting/active match of the user (resume after app restart), or NULL.
CREATE OR REPLACE FUNCTION public.rpc_ttt_current(p_user_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_id uuid;
BEGIN
  SELECT id INTO v_id FROM public.ttt_matches
  WHERE status IN ('waiting', 'active') AND p_user_id IN (player_x, player_o)
  ORDER BY created_at DESC LIMIT 1;
  IF v_id IS NULL THEN RETURN NULL; END IF;
  RETURN public.rpc_ttt_get(p_user_id, v_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_ttt_move(p_user_id uuid, p_match_id uuid, p_cell int, p_move_no int)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  m public.ttt_matches%ROWTYPE;
  v_me text;
  v_board text;
  v_lines int[] := ARRAY[[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
  v_line int[];
  i int;
BEGIN
  SELECT * INTO m FROM public.ttt_matches WHERE id = p_match_id FOR UPDATE;
  IF NOT FOUND OR p_user_id NOT IN (m.player_x, COALESCE(m.player_o, m.player_x)) THEN
    RAISE EXCEPTION 'NOT_FOUND: match not found';
  END IF;

  m := public.ttt_resolve_timeout(m.id);
  IF m.status <> 'active' THEN
    RETURN public.ttt_match_json(m, p_user_id) || jsonb_build_object('wallet', public.arcade_wallet_json(p_user_id));
  END IF;

  v_me := CASE WHEN m.player_x = p_user_id THEN 'X' ELSE 'O' END;
  IF m.next_turn <> v_me THEN RAISE EXCEPTION 'INVALID_STATE_TRANSITION: not your turn'; END IF;
  IF p_move_no IS DISTINCT FROM m.move_count THEN
    RAISE EXCEPTION 'INVALID_STATE_TRANSITION: board changed, refresh and try again';
  END IF;
  IF p_cell IS NULL OR p_cell NOT BETWEEN 0 AND 8 OR substr(m.board, p_cell + 1, 1) <> '-' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: that square is not free';
  END IF;

  v_board := overlay(m.board PLACING v_me FROM p_cell + 1 FOR 1);
  FOR i IN 1..8 LOOP
    IF substr(v_board, v_lines[i][1] + 1, 1) = v_me
       AND substr(v_board, v_lines[i][2] + 1, 1) = v_me
       AND substr(v_board, v_lines[i][3] + 1, 1) = v_me THEN
      v_line := ARRAY[v_lines[i][1], v_lines[i][2], v_lines[i][3]];
      EXIT;
    END IF;
  END LOOP;

  UPDATE public.ttt_matches
  SET board = v_board,
      move_count = move_count + 1,
      next_turn = CASE WHEN v_me = 'X' THEN 'O' ELSE 'X' END,
      turn_deadline = now() + make_interval(secs => turn_seconds),
      updated_at = now()
  WHERE id = m.id
  RETURNING * INTO m;

  IF v_line IS NOT NULL THEN
    m := public.ttt_settle(m.id, p_user_id, 'line', v_line);
  ELSIF m.move_count >= 9 THEN
    m := public.ttt_settle(m.id, NULL, 'draw');
  END IF;

  RETURN public.ttt_match_json(m, p_user_id) || jsonb_build_object('wallet', public.arcade_wallet_json(p_user_id));
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_ttt_cancel(p_user_id uuid, p_match_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  m public.ttt_matches%ROWTYPE;
BEGIN
  SELECT * INTO m FROM public.ttt_matches WHERE id = p_match_id AND player_x = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: match not found'; END IF;
  IF m.status <> 'waiting' THEN RAISE EXCEPTION 'INVALID_STATE_TRANSITION: opponent already joined'; END IF;
  IF m.stake_coins > 0 THEN
    PERFORM public.rpc_wallet_credit(m.player_x, m.stake_coins, 'tic_tac_toe', m.id::text,
      'ttt:' || m.id || ':refund:' || m.player_x, 'Tic-Tac-Toe match cancelled', '{}'::jsonb);
  END IF;
  UPDATE public.ttt_matches
  SET status = 'cancelled', end_reason = 'cancelled', finished_at = now(), updated_at = now()
  WHERE id = m.id RETURNING * INTO m;
  RETURN public.ttt_match_json(m, p_user_id) || jsonb_build_object('wallet', public.arcade_wallet_json(p_user_id));
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_ttt_forfeit(p_user_id uuid, p_match_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  m public.ttt_matches%ROWTYPE;
BEGIN
  SELECT * INTO m FROM public.ttt_matches WHERE id = p_match_id FOR UPDATE;
  IF NOT FOUND OR p_user_id NOT IN (m.player_x, COALESCE(m.player_o, m.player_x)) THEN
    RAISE EXCEPTION 'NOT_FOUND: match not found';
  END IF;
  IF m.status <> 'active' THEN RAISE EXCEPTION 'INVALID_STATE_TRANSITION: match is not in progress'; END IF;
  m := public.ttt_settle(m.id, CASE WHEN m.player_x = p_user_id THEN m.player_o ELSE m.player_x END, 'forfeit');
  RETURN public.ttt_match_json(m, p_user_id) || jsonb_build_object('wallet', public.arcade_wallet_json(p_user_id));
END;
$$;

-- ─── 8. Cron: expire idle matches and games ─────────────────────────────────
CREATE OR REPLACE FUNCTION public.rpc_arcade_expire()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_wait_min int := COALESCE((public.arcade_rules('ttt_rules')->>'waiting_minutes')::int, 10);
  m public.ttt_matches%ROWTYPE;
  v_cancelled int := 0;
  v_timeouts int := 0;
  v_cups int;
BEGIN
  FOR m IN
    SELECT * FROM public.ttt_matches
    WHERE status = 'waiting' AND created_at < now() - make_interval(mins => v_wait_min)
    FOR UPDATE SKIP LOCKED
  LOOP
    IF m.stake_coins > 0 THEN
      PERFORM public.rpc_wallet_credit(m.player_x, m.stake_coins, 'tic_tac_toe', m.id::text,
        'ttt:' || m.id || ':refund:' || m.player_x, 'Tic-Tac-Toe: no opponent found', '{}'::jsonb);
    END IF;
    UPDATE public.ttt_matches
    SET status = 'cancelled', end_reason = 'expired', finished_at = now(), updated_at = now()
    WHERE id = m.id;
    v_cancelled := v_cancelled + 1;
  END LOOP;

  FOR m IN
    SELECT * FROM public.ttt_matches
    WHERE status = 'active' AND turn_deadline + interval '3 seconds' < now()
    FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM public.ttt_resolve_timeout(m.id);
    v_timeouts := v_timeouts + 1;
  END LOOP;

  v_cups := public.cups_close_open(NULL, interval '30 minutes');

  RETURN jsonb_build_object('ttt_cancelled', v_cancelled, 'ttt_timeouts', v_timeouts, 'cups_closed', v_cups);
END;
$$;

-- ─── 9. Grants: service_role only ───────────────────────────────────────────
DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.arcade_rules(text)',
    'public.arcade_random_below(bigint)',
    'public.arcade_assert_enabled(jsonb)',
    'public.arcade_assert_bet(jsonb, text, bigint)',
    'public.arcade_wallet_json(uuid)',
    'public.arcade_lock_wallet(uuid)',
    'public.arcade_display_name(uuid)',
    'public.rpc_scratch_buy(uuid)',
    'public.rpc_slots_spin(uuid, bigint)',
    'public.cups_public_round(public.cups_sessions)',
    'public.rpc_cups_start(uuid, bigint, jsonb)',
    'public.cups_pay(uuid)',
    'public.cups_close_open(uuid, interval)',
    'public.rpc_cups_pick(uuid, uuid, int)',
    'public.rpc_cups_next(uuid, uuid)',
    'public.rpc_cups_cashout(uuid, uuid)',
    'public.ttt_match_json(public.ttt_matches, uuid)',
    'public.ttt_settle(uuid, uuid, text, int[])',
    'public.ttt_resolve_timeout(uuid)',
    'public.ttt_assert_no_open(uuid)',
    'public.ttt_activate(uuid, uuid)',
    'public.ttt_create(uuid, bigint, boolean)',
    'public.rpc_ttt_quick_join(uuid, bigint)',
    'public.rpc_ttt_create_private(uuid, bigint)',
    'public.rpc_ttt_join_code(uuid, text)',
    'public.rpc_ttt_get(uuid, uuid)',
    'public.rpc_ttt_current(uuid)',
    'public.rpc_ttt_move(uuid, uuid, int, int)',
    'public.rpc_ttt_cancel(uuid, uuid)',
    'public.rpc_ttt_forfeit(uuid, uuid)',
    'public.rpc_arcade_expire()'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;
