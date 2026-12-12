-- 20261128123228_sprint1_auth_device_fraud_wallet.sql
-- Sprint 1: Auth trigger enhancements, device registry & fraud columns,
-- feature flags, edge function error logging, RLS optimizations, and
-- standalone wallet SQL functions (credit_wallet, debit_wallet, lock_coins, unlock_coins).

-- ─── 1. Extensions ──────────────────────────────────────────────────────────
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

-- ─── 2. Wallets: generated `balance` alias + strict client read-only grants ─
ALTER TABLE public.wallets
  ADD COLUMN IF NOT EXISTS balance bigint GENERATED ALWAYS AS (balance_cached) STORED;

REVOKE ALL ON public.wallets FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.wallets FROM authenticated;
GRANT SELECT ON public.wallets TO authenticated;

REVOKE ALL ON public.ledger_entries FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.ledger_entries FROM authenticated;
GRANT SELECT ON public.ledger_entries TO authenticated;

REVOKE ALL ON public.users FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.users FROM authenticated;
GRANT SELECT ON public.users TO authenticated;

-- ─── 3. Profiles Compatibility View (security_invoker = true, hides secrets) ─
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
  updated_at
FROM public.users;

REVOKE ALL ON public.profiles FROM anon;
GRANT SELECT ON public.profiles TO authenticated, service_role;

-- ─── 4. Device Registry Extensions on user_devices + Compatibility View ─────
ALTER TABLE public.user_devices
  ADD COLUMN IF NOT EXISTS model text,
  ADD COLUMN IF NOT EXISTS os_version text,
  ADD COLUMN IF NOT EXISTS is_emulator boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_rooted boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_vpn boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS ip_hash text,
  ADD COLUMN IF NOT EXISTS fraud_flags text[] NOT NULL DEFAULT ARRAY[]::text[];

CREATE INDEX IF NOT EXISTS idx_user_devices_user_id ON public.user_devices (user_id);
CREATE INDEX IF NOT EXISTS idx_user_devices_ip_hash ON public.user_devices (ip_hash) WHERE ip_hash IS NOT NULL;

REVOKE ALL ON public.user_devices FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.user_devices FROM authenticated;
GRANT SELECT ON public.user_devices TO authenticated;

DROP POLICY IF EXISTS user_devices_read_own ON public.user_devices;
CREATE POLICY user_devices_read_own ON public.user_devices
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

CREATE OR REPLACE VIEW public.device_registry
WITH (security_invoker = true) AS
SELECT
  id,
  user_id,
  device_id_hash,
  platform,
  COALESCE(model, device_model) AS model,
  device_model,
  os_version,
  app_version,
  is_emulator,
  is_rooted,
  is_vpn,
  ip_hash,
  fraud_flags,
  is_flagged,
  last_ip,
  last_seen_at,
  created_at
FROM public.user_devices;

REVOKE ALL ON public.device_registry FROM anon;
GRANT SELECT ON public.device_registry TO authenticated, service_role;

-- ─── 5. Feature Flags & App Config Read Access ──────────────────────────────
CREATE TABLE IF NOT EXISTS public.feature_flags (
  key text PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT true,
  description text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.feature_flags ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.feature_flags FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.feature_flags FROM authenticated;
GRANT SELECT ON public.feature_flags TO authenticated, service_role;

DROP POLICY IF EXISTS feature_flags_read_authenticated ON public.feature_flags;
CREATE POLICY feature_flags_read_authenticated ON public.feature_flags
  FOR SELECT TO authenticated
  USING (true);

INSERT INTO public.feature_flags (key, enabled, description) VALUES
  ('daily_checkin_enabled', true, 'Enable daily check-in streak rewards'),
  ('spin_wheel_enabled', true, 'Enable daily spin wheel'),
  ('missions_enabled', true, 'Enable missions and achievements'),
  ('offerwall_enabled', true, 'Enable external offerwall and survey lanes'),
  ('withdrawals_enabled', true, 'Enable user withdrawal requests'),
  ('kyc_required_for_withdrawal', true, 'Require verified KYC before withdrawal'),
  ('referrals_enabled', true, 'Enable referral signup codes and commissions'),
  ('maintenance_mode', false, 'Global maintenance mode toggle')
ON CONFLICT (key) DO NOTHING;

REVOKE INSERT, UPDATE, DELETE ON public.app_config FROM anon, authenticated;
GRANT SELECT ON public.app_config TO authenticated, service_role;

DROP POLICY IF EXISTS app_config_read_authenticated ON public.app_config;
CREATE POLICY app_config_read_authenticated ON public.app_config
  FOR SELECT TO authenticated
  USING (true);

-- ─── 6. Edge Function Error Logs Table (service_role only) ──────────────────
CREATE TABLE IF NOT EXISTS public.edge_function_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  function_name text NOT NULL,
  method text NOT NULL,
  path text NOT NULL,
  status_code integer NOT NULL,
  error_code text,
  error_message text NOT NULL,
  error_stack text,
  user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  request_id text,
  request_payload jsonb,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_edge_function_logs_fn_created
  ON public.edge_function_logs (function_name, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_edge_function_logs_created
  ON public.edge_function_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_edge_function_logs_user
  ON public.edge_function_logs (user_id, created_at DESC)
  WHERE user_id IS NOT NULL;

ALTER TABLE public.edge_function_logs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.edge_function_logs FROM anon, authenticated;
GRANT ALL ON public.edge_function_logs TO service_role;

-- ─── 7. Optimize Existing RLS Policies (auth_rls_initplan) ───────────────────
DROP POLICY IF EXISTS users_read_own ON public.users;
CREATE POLICY users_read_own ON public.users
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = id);

DROP POLICY IF EXISTS wallets_read_own ON public.wallets;
CREATE POLICY wallets_read_own ON public.wallets
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS ledger_read_own ON public.ledger_entries;
CREATE POLICY ledger_read_own ON public.ledger_entries
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS withdrawals_read_own ON public.withdrawals;
CREATE POLICY withdrawals_read_own ON public.withdrawals
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS kyc_read_own ON public.kyc_submissions;
CREATE POLICY kyc_read_own ON public.kyc_submissions
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS payout_accounts_read_own ON public.payout_accounts;
CREATE POLICY payout_accounts_read_own ON public.payout_accounts
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- Fix mutable search_path on prevent_ledger_mutation
CREATE OR REPLACE FUNCTION public.prevent_ledger_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only and cannot be modified or deleted';
END;
$$;

-- ─── 8. Enhanced Auth Trigger: unique 8-char referral_code + referred_by ─────
CREATE OR REPLACE FUNCTION public.handle_new_auth_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_bytes bytea;
  v_ref_code text;
  v_i int;
  v_raw_ref text;
  v_referrer_id uuid;
  v_full_name text;
  v_phone text;
  v_avatar text;
  v_provider text;
  v_locale text;
BEGIN
  -- Generate unique 8-char uppercase alphanumeric referral code
  LOOP
    v_bytes := extensions.gen_random_bytes(8);
    v_ref_code := '';
    FOR v_i IN 0..7 LOOP
      v_ref_code := v_ref_code || substr(v_alphabet, (get_byte(v_bytes, v_i) % length(v_alphabet)) + 1, 1);
    END LOOP;
    EXIT WHEN NOT EXISTS (
      SELECT 1 FROM public.users WHERE referral_code = v_ref_code
    );
  END LOOP;

  -- Resolve referred_by from user_metadata (referral code or referrer UUID)
  v_raw_ref := NULLIF(
    trim(
      COALESCE(
        new.raw_user_meta_data->>'referred_by',
        new.raw_user_meta_data->>'referred_by_code',
        new.raw_user_meta_data->>'referral_code',
        ''
      )
    ),
    ''
  );

  IF v_raw_ref IS NOT NULL THEN
    IF v_raw_ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      SELECT id INTO v_referrer_id
      FROM public.users
      WHERE id = v_raw_ref::uuid
        AND id <> new.id
      LIMIT 1;
    ELSE
      SELECT id INTO v_referrer_id
      FROM public.users
      WHERE referral_code = upper(v_raw_ref)
        AND id <> new.id
      LIMIT 1;
    END IF;
  END IF;

  v_full_name := NULLIF(
    trim(COALESCE(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name', '')),
    ''
  );
  v_phone := COALESCE(
    NULLIF(trim(COALESCE(new.phone, '')), ''),
    NULLIF(trim(COALESCE(new.raw_user_meta_data->>'phone', '')), '')
  );
  v_avatar := NULLIF(
    trim(COALESCE(new.raw_user_meta_data->>'avatar_url', new.raw_user_meta_data->>'picture', '')),
    ''
  );
  v_provider := CASE
    WHEN COALESCE(new.raw_app_meta_data->>'provider', 'email') = 'google' THEN 'google'
    ELSE 'email'
  END;
  v_locale := CASE
    WHEN lower(COALESCE(new.raw_user_meta_data->>'locale', 'en')) = 'ne' THEN 'ne'
    ELSE 'en'
  END;

  INSERT INTO public.users (
    id,
    email,
    full_name,
    phone,
    email_verified,
    auth_provider,
    profile_image,
    locale,
    referral_code,
    referred_by
  )
  VALUES (
    new.id,
    lower(COALESCE(new.email, new.id::text || '@placeholder.local')),
    v_full_name,
    v_phone,
    (new.email_confirmed_at IS NOT NULL),
    v_provider,
    v_avatar,
    v_locale,
    v_ref_code,
    v_referrer_id
  )
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.wallets (user_id, balance_cached, locked_balance)
  VALUES (new.id, 0, 0)
  ON CONFLICT (user_id) DO NOTHING;

  RETURN new;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_auth_user();

REVOKE ALL ON FUNCTION public.handle_new_auth_user() FROM PUBLIC, anon, authenticated;

-- ─── 9. Standalone Wallet SQL Functions (credit / debit / lock / unlock) ──────
CREATE OR REPLACE FUNCTION public.credit_wallet(
  p_user_id uuid,
  p_amount bigint,
  p_source public.ledger_source DEFAULT 'bonus',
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
BEGIN
  RETURN public.rpc_wallet_credit(
    p_user_id,
    p_amount,
    p_source,
    p_reference_id,
    p_idempotency_key,
    p_description,
    p_metadata
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.debit_wallet(
  p_user_id uuid,
  p_amount bigint,
  p_source public.ledger_source DEFAULT 'admin_adjustment',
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
BEGIN
  RETURN public.rpc_wallet_debit(
    p_user_id,
    p_amount,
    p_source,
    p_reference_id,
    p_idempotency_key,
    p_description,
    p_metadata
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.lock_coins(
  p_user_id uuid,
  p_amount bigint,
  p_source public.ledger_source DEFAULT 'withdrawal',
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
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: lock amount must be positive';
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

  IF v_wallet.balance_cached < p_amount THEN
    RAISE EXCEPTION 'INSUFFICIENT_BALANCE: available % < required %', v_wallet.balance_cached, p_amount;
  END IF;

  UPDATE public.wallets
  SET balance_cached = balance_cached - p_amount,
      locked_balance = locked_balance + p_amount,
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
    p_user_id, 'lock', p_source, p_amount,
    v_wallet.balance_cached + p_amount, v_wallet.balance_cached,
    v_wallet.locked_balance - p_amount, v_wallet.locked_balance,
    p_reference_id, p_idempotency_key,
    COALESCE(p_description, 'Coins locked'),
    COALESCE(p_metadata, '{}'::jsonb)
  )
  RETURNING * INTO v_ledger;

  RETURN jsonb_build_object(
    'replayed', false,
    'ledger_entry', to_jsonb(v_ledger),
    'wallet', to_jsonb(v_wallet)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.unlock_coins(
  p_user_id uuid,
  p_amount bigint,
  p_source public.ledger_source DEFAULT 'withdrawal_refund',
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
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: unlock amount must be positive';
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

  IF v_wallet.locked_balance < p_amount THEN
    RAISE EXCEPTION 'INSUFFICIENT_BALANCE: locked balance % < required %', v_wallet.locked_balance, p_amount;
  END IF;

  UPDATE public.wallets
  SET balance_cached = balance_cached + p_amount,
      locked_balance = locked_balance - p_amount,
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
    p_user_id, 'unlock', p_source, p_amount,
    v_wallet.balance_cached - p_amount, v_wallet.balance_cached,
    v_wallet.locked_balance + p_amount, v_wallet.locked_balance,
    p_reference_id, p_idempotency_key,
    COALESCE(p_description, 'Coins unlocked'),
    COALESCE(p_metadata, '{}'::jsonb)
  )
  RETURNING * INTO v_ledger;

  RETURN jsonb_build_object(
    'replayed', false,
    'ledger_entry', to_jsonb(v_ledger),
    'wallet', to_jsonb(v_wallet)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.credit_wallet(uuid, bigint, public.ledger_source, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.debit_wallet(uuid, bigint, public.ledger_source, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.lock_coins(uuid, bigint, public.ledger_source, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.unlock_coins(uuid, bigint, public.ledger_source, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.credit_wallet(uuid, bigint, public.ledger_source, text, text, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.debit_wallet(uuid, bigint, public.ledger_source, text, text, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.lock_coins(uuid, bigint, public.ledger_source, text, text, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.unlock_coins(uuid, bigint, public.ledger_source, text, text, text, jsonb) TO service_role;
