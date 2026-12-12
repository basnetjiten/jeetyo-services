-- 20261128123913_sprint2_ledger_and_postback_engine.sql
-- Sprint 2: Ledger & Postback Engine
-- - postback_events provider column, unique constraint, expanded status lifecycle, indexes
-- - ledger_entries indexes
-- - edge_function_logs level/message/context columns
-- - rate_limits table + atomic rpc_check_rate_limit
-- - user_flags + negative_adjustment reversal handling (rpc_process_postback_reversal)
-- - 8 offerwall/survey providers seeded with enabled=false + stub secrets + admob SSV config

-- ─── 1. Postback Events Enhancements & Constraints ──────────────────────────
ALTER TABLE public.postback_events
  ADD COLUMN IF NOT EXISTS provider text GENERATED ALWAYS AS (provider_code) STORED,
  ADD COLUMN IF NOT EXISTS rejection_reason text,
  ADD COLUMN IF NOT EXISTS ledger_entry_id uuid REFERENCES public.ledger_entries(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

DO $$
DECLARE
  v_conname text;
BEGIN
  -- Drop legacy inline CHECK constraint on status if present
  SELECT conname INTO v_conname
  FROM pg_constraint
  WHERE conrelid = 'public.postback_events'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) ILIKE '%status%';

  IF v_conname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.postback_events DROP CONSTRAINT %I', v_conname);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_postback_events_status'
      AND conrelid = 'public.postback_events'::regclass
  ) THEN
    ALTER TABLE public.postback_events
      ADD CONSTRAINT chk_postback_events_status
      CHECK (status IN ('received', 'credited', 'processed', 'rejected', 'reversed', 'duplicate', 'flagged_review'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_postback_events_provider_tx'
      AND conrelid = 'public.postback_events'::regclass
  ) THEN
    ALTER TABLE public.postback_events
      ADD CONSTRAINT uq_postback_events_provider_tx
      UNIQUE (provider, provider_tx_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_postback_events_provider_status_created
  ON public.postback_events (provider, status, created_at DESC);

-- ─── 2. Ledger Entries Indexes ──────────────────────────────────────────────
-- Note: idx_ledger_source_created ON public.ledger_entries (source, created_at DESC)
-- already exists from 0001_initial_schema.sql; add user_id + created_at DESC index.
CREATE INDEX IF NOT EXISTS idx_ledger_entries_user_created_desc
  ON public.ledger_entries (user_id, created_at DESC);

-- ─── 3. Edge Function Logs Unification (Sprint 1 + Sprint 2) ────────────────
ALTER TABLE public.edge_function_logs
  ALTER COLUMN method DROP NOT NULL,
  ALTER COLUMN path DROP NOT NULL,
  ALTER COLUMN status_code DROP NOT NULL,
  ALTER COLUMN error_message DROP NOT NULL;

ALTER TABLE public.edge_function_logs
  ADD COLUMN IF NOT EXISTS level text NOT NULL DEFAULT 'error',
  ADD COLUMN IF NOT EXISTS message text,
  ADD COLUMN IF NOT EXISTS context jsonb NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_edge_function_logs_level'
      AND conrelid = 'public.edge_function_logs'::regclass
  ) THEN
    ALTER TABLE public.edge_function_logs
      ADD CONSTRAINT chk_edge_function_logs_level
      CHECK (level IN ('debug', 'info', 'warn', 'error'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_edge_function_logs_level_created
  ON public.edge_function_logs (level, created_at DESC);

-- ─── 4. Rate Limits Table + Atomic Check/Increment Function ─────────────────
CREATE TABLE IF NOT EXISTS public.rate_limits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  action text NOT NULL,
  window_start timestamptz NOT NULL,
  count integer NOT NULL DEFAULT 0 CHECK (count >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, action, window_start)
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_user_action_window
  ON public.rate_limits (user_id, action, window_start DESC);

ALTER TABLE public.rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rate_limits FROM anon, authenticated;
GRANT ALL ON public.rate_limits TO service_role;

CREATE OR REPLACE FUNCTION public.rpc_check_rate_limit(
  p_user_id uuid,
  p_action text,
  p_window_seconds integer,
  p_max_count integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_window_start timestamptz;
  v_count integer;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: user_id is required for rate limit check';
  END IF;
  IF p_action IS NULL OR length(trim(p_action)) = 0 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: action is required for rate limit check';
  END IF;
  IF p_window_seconds IS NULL OR p_window_seconds <= 0 OR p_max_count IS NULL OR p_max_count <= 0 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: window_seconds and max_count must be positive';
  END IF;

  v_window_start := CASE
    WHEN p_window_seconds = 86400 THEN
      (date_trunc('day', now() AT TIME ZONE 'Asia/Kathmandu') AT TIME ZONE 'Asia/Kathmandu')
    ELSE
      to_timestamp(floor(extract(epoch FROM now()) / p_window_seconds) * p_window_seconds)
  END;

  INSERT INTO public.rate_limits (user_id, action, window_start, count)
  VALUES (p_user_id, trim(p_action), v_window_start, 0)
  ON CONFLICT (user_id, action, window_start) DO NOTHING;

  SELECT count INTO v_count
  FROM public.rate_limits
  WHERE user_id = p_user_id
    AND action = trim(p_action)
    AND window_start = v_window_start
  FOR UPDATE;

  IF v_count >= p_max_count THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'code', 'RATE_LIMITED',
      'count', v_count,
      'limit', p_max_count,
      'window_start', v_window_start
    );
  END IF;

  UPDATE public.rate_limits
  SET count = count + 1,
      updated_at = now()
  WHERE user_id = p_user_id
    AND action = trim(p_action)
    AND window_start = v_window_start
  RETURNING count INTO v_count;

  RETURN jsonb_build_object(
    'allowed', true,
    'code', 'OK',
    'count', v_count,
    'limit', p_max_count,
    'window_start', v_window_start
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_check_rate_limit(uuid, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_check_rate_limit(uuid, text, integer, integer) TO service_role;

-- ─── 5. Negative Adjustment & Review Flagging for Reversals ──────────────────
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS needs_review boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS review_reason text,
  ADD COLUMN IF NOT EXISTS negative_adjustment_coins bigint NOT NULL DEFAULT 0 CHECK (negative_adjustment_coins >= 0);

CREATE OR REPLACE VIEW public.profiles
WITH (security_invoker = true) AS
SELECT
  id,
  email,
  full_name,
  phone,
  phone_verified,
  email_verified,
  auth_provider,
  profile_image,
  locale,
  role,
  status,
  referral_code,
  referred_by,
  kyc_status,
  fraud_score,
  last_logged_in_at,
  deletion_requested_at,
  is_deleted,
  deleted_at,
  created_at,
  updated_at,
  needs_review,
  review_reason,
  negative_adjustment_coins
FROM public.users;

REVOKE ALL ON public.profiles FROM anon;
GRANT SELECT ON public.profiles TO authenticated, service_role;

CREATE TABLE IF NOT EXISTS public.user_flags (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  flag_type text NOT NULL,
  amount_coins bigint NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  reference_id text,
  reason text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_user_flags_user_status
  ON public.user_flags (user_id, status, created_at DESC);

ALTER TABLE public.user_flags ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_flags FROM anon, authenticated;
GRANT ALL ON public.user_flags TO service_role;

CREATE OR REPLACE FUNCTION public.rpc_process_postback_reversal(
  p_user_id uuid,
  p_amount bigint,
  p_source public.ledger_source DEFAULT 'offerwall',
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
  v_flag public.user_flags%ROWTYPE;
  v_debit bigint;
  v_shortfall bigint;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: reversal amount must be positive';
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
        'wallet', to_jsonb(v_wallet),
        'debited_coins', v_existing.amount,
        'shortfall_coins', 0,
        'negative_adjustment_flagged', false
      );
    END IF;
  END IF;

  v_debit := LEAST(v_wallet.balance_cached, p_amount);
  v_shortfall := GREATEST(0, p_amount - v_wallet.balance_cached);

  IF v_debit > 0 THEN
    UPDATE public.wallets
    SET balance_cached = balance_cached - v_debit,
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
      p_user_id, 'reversal', p_source, v_debit,
      v_wallet.balance_cached + v_debit, v_wallet.balance_cached,
      v_wallet.locked_balance, v_wallet.locked_balance,
      p_reference_id, p_idempotency_key,
      COALESCE(p_description, 'Postback reversal'),
      COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object(
        'requested_reversal_coins', p_amount,
        'debited_coins', v_debit,
        'shortfall_coins', v_shortfall,
        'negative_adjustment', (v_shortfall > 0)
      )
    )
    RETURNING * INTO v_ledger;
  END IF;

  IF v_shortfall > 0 THEN
    UPDATE public.users
    SET needs_review = true,
        review_reason = COALESCE(review_reason, 'negative_adjustment: insufficient balance on postback reversal'),
        negative_adjustment_coins = negative_adjustment_coins + v_shortfall,
        updated_at = now()
    WHERE id = p_user_id;

    INSERT INTO public.user_flags (
      user_id, flag_type, amount_coins, reference_id, reason, metadata
    )
    VALUES (
      p_user_id,
      'negative_adjustment',
      v_shortfall,
      p_reference_id,
      'Insufficient balance during postback reversal; wallet floored at 0',
      COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object(
        'requested_reversal_coins', p_amount,
        'debited_coins', v_debit,
        'shortfall_coins', v_shortfall,
        'source', p_source
      )
    )
    RETURNING * INTO v_flag;
  END IF;

  RETURN jsonb_build_object(
    'replayed', false,
    'ledger_entry', CASE WHEN v_ledger.id IS NOT NULL THEN to_jsonb(v_ledger) ELSE NULL END,
    'wallet', to_jsonb(v_wallet),
    'user_flag', CASE WHEN v_flag.id IS NOT NULL THEN to_jsonb(v_flag) ELSE NULL END,
    'debited_coins', v_debit,
    'shortfall_coins', v_shortfall,
    'negative_adjustment_flagged', (v_shortfall > 0)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_process_postback_reversal(uuid, bigint, public.ledger_source, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_process_postback_reversal(uuid, bigint, public.ledger_source, text, text, text, jsonb) TO service_role;

-- ─── 6. Providers Registry Seed (8 providers disabled + stub secrets + AdMob) ─
ALTER TABLE public.providers
  ADD COLUMN IF NOT EXISTS enabled boolean GENERATED ALWAYS AS (is_enabled) STORED;

INSERT INTO public.providers (code, name, type, secret_key, is_enabled, config) VALUES
  ('cpx_research', 'CPX Research', 'survey', 'stub-secret-cpx-research', false, '{"conversion":{"mode":"multiplier","multiplier":1,"currency":"COINS"},"currency_name":"Coins"}'::jsonb),
  ('timewall', 'TimeWall', 'offerwall', 'stub-secret-timewall', false, '{"conversion":{"mode":"usd_to_coins","coins_per_usd":1000,"currency":"USD"}}'::jsonb),
  ('monlix', 'Monlix', 'offerwall', 'stub-secret-monlix', false, '{"conversion":{"mode":"multiplier","multiplier":1,"currency":"COINS"}}'::jsonb),
  ('pubscale', 'PubScale', 'offerwall', 'stub-secret-pubscale', false, '{"conversion":{"mode":"multiplier","multiplier":1,"currency":"COINS"}}'::jsonb),
  ('notik', 'Notik', 'offerwall', 'stub-secret-notik', false, '{"conversion":{"mode":"multiplier","multiplier":1,"currency":"COINS"}}'::jsonb),
  ('growdeck', 'GrowDeck', 'offerwall', 'stub-secret-growdeck', false, '{"conversion":{"mode":"multiplier","multiplier":1,"currency":"COINS"}}'::jsonb),
  ('spawntap', 'SpawnTap', 'offerwall', 'stub-secret-spawntap', false, '{"conversion":{"mode":"multiplier","multiplier":1,"currency":"COINS"}}'::jsonb),
  ('klink', 'Klink', 'offerwall', 'stub-secret-klink', false, '{"conversion":{"mode":"multiplier","multiplier":1,"currency":"COINS"}}'::jsonb),
  ('admob', 'Google AdMob SSV', 'ads', 'stub-secret-admob', true, '{"conversion":{"mode":"multiplier","multiplier":1,"currency":"COINS"},"stub_ssv":true}'::jsonb)
ON CONFLICT (code) DO UPDATE SET
  name = EXCLUDED.name,
  type = EXCLUDED.type,
  secret_key = EXCLUDED.secret_key,
  is_enabled = EXCLUDED.is_enabled,
  config = EXCLUDED.config;

INSERT INTO public.app_config (key, value) VALUES
  ('ad_reward_rules', '{"hourly_limit": 10, "daily_limit": 50}'::jsonb),
  ('postback_rate_limits', '{"hourly_limit": 100, "daily_limit": 500}'::jsonb)
ON CONFLICT (key) DO NOTHING;
