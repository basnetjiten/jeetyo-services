-- Rewarded ads grant NON-CASH perks only: one streak shield per verified ad.
--
-- Why: AdMob policy forbids rewards that are "direct monetary items" or redeemable outside
-- the app (support.google.com/admob/answer/7313578). Jeetyo coins are withdrawable
-- (eSewa / Khalti / bank), so ad rewards must never credit the wallet.
-- A streak shield covers one missed check-in day so the streak survives; it is never
-- converted to coins. Cash earning stays with offerwalls / surveys / games.
--
-- Also: AdMob is the only rewarded-ad layer (Unity, Meta, AppLovin serve through AdMob
-- mediation, rewards arrive via AdMob SSV → ad-reward-callback). The standalone 'unity'
-- provider (20261204043210) stays disabled.

-- ─── 1. Shield balance (per user, on the streak row) ─────────────────────────
ALTER TABLE public.user_streaks
  ADD COLUMN IF NOT EXISTS streak_shields int NOT NULL DEFAULT 0;
ALTER TABLE public.user_streaks
  DROP CONSTRAINT IF EXISTS user_streaks_streak_shields_check;
ALTER TABLE public.user_streaks
  ADD CONSTRAINT user_streaks_streak_shields_check CHECK (streak_shields BETWEEN 0 AND 50);

-- ─── 2. Grant log: one row per AdMob transaction (idempotent, auditable) ─────
CREATE TABLE IF NOT EXISTS public.ad_perk_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  transaction_id text NOT NULL UNIQUE,
  ad_network text,
  perk text NOT NULL DEFAULT 'streak_shield' CHECK (perk IN ('streak_shield')),
  amount int NOT NULL CHECK (amount >= 0),
  status text NOT NULL CHECK (status IN ('granted', 'capped')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ad_perk_grants_user_created ON public.ad_perk_grants (user_id, created_at DESC);
ALTER TABLE public.ad_perk_grants ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ad_perk_grants FROM anon, authenticated;

-- ─── 3. Config ───────────────────────────────────────────────────────────────
INSERT INTO public.app_config (key, value)
VALUES ('ad_config', '{}'::jsonb)
ON CONFLICT (key) DO NOTHING;
UPDATE public.app_config
SET value = value || jsonb_build_object(
      'mediation', COALESCE(value->>'mediation', 'admob'),
      'reward_type', 'streak_shield',
      'max_streak_shields', COALESCE((value->>'max_streak_shields')::int, 3)
    ),
    updated_at = now()
WHERE key = 'ad_config';

UPDATE public.providers SET is_enabled = false WHERE code = 'unity';

-- ─── 4. Grant RPC (called by ad-reward-callback after SSV verification) ──────
CREATE OR REPLACE FUNCTION public.rpc_grant_ad_streak_shield(
  p_user_id uuid,
  p_transaction_id text,
  p_ad_network text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_max int;
  v_shields int;
  v_status text;
  v_amount int;
  v_existing public.ad_perk_grants%ROWTYPE;
BEGIN
  IF p_transaction_id IS NULL OR length(trim(p_transaction_id)) = 0 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: transaction_id is required';
  END IF;

  SELECT COALESCE((value->>'max_streak_shields')::int, 3) INTO v_max
  FROM public.app_config WHERE key = 'ad_config';
  v_max := LEAST(GREATEST(COALESCE(v_max, 3), 0), 50);

  -- Lock (or create) the user's streak row so concurrent grants serialise.
  INSERT INTO public.user_streaks (user_id, current_streak, longest_streak, streak_shields, updated_at)
  VALUES (p_user_id, 0, 0, 0, now())
  ON CONFLICT (user_id) DO NOTHING;
  SELECT streak_shields INTO v_shields FROM public.user_streaks WHERE user_id = p_user_id FOR UPDATE;

  -- Replay (Google retries SSV up to 5 times): return the original outcome.
  SELECT * INTO v_existing FROM public.ad_perk_grants WHERE transaction_id = p_transaction_id;
  IF FOUND THEN
    RETURN jsonb_build_object('perk', 'streak_shield', 'granted', v_existing.amount, 'status', v_existing.status,
                              'streak_shields', v_shields, 'max_streak_shields', v_max, 'replayed', true);
  END IF;

  IF v_shields >= v_max THEN
    v_status := 'capped';
    v_amount := 0;
  ELSE
    v_status := 'granted';
    v_amount := 1;
    UPDATE public.user_streaks SET streak_shields = streak_shields + 1, updated_at = now()
    WHERE user_id = p_user_id RETURNING streak_shields INTO v_shields;
  END IF;

  INSERT INTO public.ad_perk_grants (user_id, transaction_id, ad_network, perk, amount, status)
  VALUES (p_user_id, p_transaction_id, p_ad_network, 'streak_shield', v_amount, v_status);

  RETURN jsonb_build_object('perk', 'streak_shield', 'granted', v_amount, 'status', v_status,
                            'streak_shields', v_shields, 'max_streak_shields', v_max, 'replayed', false);
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_grant_ad_streak_shield(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_grant_ad_streak_shield(uuid, text, text) TO service_role;

-- ─── 5. Check-in: shields cover missed days ──────────────────────────────────
-- Same as 20261129000001 except: when days were missed and the user holds at least
-- that many shields, the shields are spent and the streak continues. Rewards unchanged.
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
    'ledger_entry', v_credit->'ledger_entry'
  );
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_claim_checkin_v2(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_claim_checkin_v2(uuid) TO service_role;

-- ─── 6. Legal: 18+ wording + new Official Rules document (legal-content.ts) ───
UPDATE public.app_config
SET value = value || jsonb_build_object(
      'privacy_version', '2026-12-04',
      'terms_version', '2026-12-04',
      'rules_version', '2026-12-04'
    ),
    updated_at = now()
WHERE key = 'legal';
