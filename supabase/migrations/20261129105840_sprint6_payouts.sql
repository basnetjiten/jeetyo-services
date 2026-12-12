-- 20261129105840_sprint6_payouts.sql
-- Sprint 6: Withdrawals state machine + Fraud scoring v2 + KYC profiles + payout batches.
--
-- Money rules (enforced here, not in the API):
--   * Coins are LOCKED on request and SETTLED (debited from locked) only on mark_paid.
--   * Every unlock/settle uses a per-withdrawal idempotency key → at most once.
--   * Requests serialize on the wallet row (FOR UPDATE) → no double-spend under concurrency.
--   * Available balance = wallets.balance_cached (already excludes locked coins).
--
-- Naming: the existing withdrawals columns are kept (they're used by the API/mobile):
--   spec amount_coins → coins_amount, amount_npr → npr_amount, fraud_score → fraud_score_snapshot,
--   tx_ref → tx_reference, reject reason → rejection_reason. kyc_profiles document_*_url columns
--   are *_path (private Storage object paths; only signed URLs are ever handed out).
--
-- Encryption: bank account and document numbers are encrypted in the API (AES-256-GCM, key in env
-- KYC_ENCRYPTION_KEY), never in the database. *_hash columns are HMAC-SHA256 (KYC_HASH_KEY) of the
-- normalized identifier, used to detect one payout account shared by several users.
--
-- Supersedes (left in place, unused, empty): kyc_submissions, payout_accounts,
-- app_config.withdrawal_rules, rpc_request_withdrawal, rpc_transition_withdrawal.

-- ─── 1. Enums ──────────────────────────────────────────────────────────────────
-- 'pending' → 'requested' (table is empty). New values are only used inside plpgsql bodies,
-- so ADD VALUE is safe inside this transaction.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
             WHERE t.typname = 'withdrawal_status' AND e.enumlabel = 'pending') THEN
    ALTER TYPE public.withdrawal_status RENAME VALUE 'pending' TO 'requested';
  END IF;
END $$;
ALTER TYPE public.withdrawal_status ADD VALUE IF NOT EXISTS 'under_review';
ALTER TYPE public.withdrawal_status ADD VALUE IF NOT EXISTS 'processing';
ALTER TYPE public.withdrawal_status ADD VALUE IF NOT EXISTS 'failed';

DO $$ BEGIN
  CREATE TYPE public.kyc_level AS ENUM ('none', 'basic', 'verified');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE public.kyc_document_type AS ENUM ('citizenship', 'passport', 'driving_license');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE public.fraud_severity AS ENUM ('low', 'medium', 'high', 'critical');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE public.payout_batch_status AS ENUM ('draft', 'exported', 'paid');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ─── 2. KYC profiles ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.kyc_profiles (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  level public.kyc_level NOT NULL DEFAULT 'none',          -- maintained by trigger
  phone text,
  phone_verified boolean NOT NULL DEFAULT false,
  wallet_esewa_id text,
  wallet_esewa_hash text,
  wallet_khalti_id text,
  wallet_khalti_hash text,
  bank_name text,
  bank_account_name text,
  bank_account_number_encrypted text,
  bank_account_last4 text,
  bank_account_hash text,
  full_name text,
  dob date,
  document_type public.kyc_document_type,
  document_number_encrypted text,
  document_front_path text,
  document_back_path text,
  review_status public.kyc_status NOT NULL DEFAULT 'not_submitted',
  submitted_at timestamptz,
  verified_at timestamptz,
  verified_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  reject_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- One verified phone per account (multi-account control)
CREATE UNIQUE INDEX IF NOT EXISTS uq_kyc_profiles_verified_phone
  ON public.kyc_profiles (phone) WHERE phone_verified;
CREATE INDEX IF NOT EXISTS idx_kyc_profiles_review ON public.kyc_profiles (review_status, submitted_at);
CREATE INDEX IF NOT EXISTS idx_kyc_profiles_esewa_hash ON public.kyc_profiles (wallet_esewa_hash) WHERE wallet_esewa_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_kyc_profiles_khalti_hash ON public.kyc_profiles (wallet_khalti_hash) WHERE wallet_khalti_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_kyc_profiles_bank_hash ON public.kyc_profiles (bank_account_hash) WHERE bank_account_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_kyc_profiles_verified_by ON public.kyc_profiles (verified_by);

-- Phone OTP (SMS vendor stubbed in the API)
CREATE TABLE IF NOT EXISTS public.phone_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  phone text NOT NULL,
  code_hash text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_phone_verifications_user_created ON public.phone_verifications (user_id, created_at DESC);

-- level: none → basic (phone verified + a payout account) → verified (documents approved).
-- Also mirrors review status / phone onto users (single source of truth here).
CREATE OR REPLACE FUNCTION public.trg_kyc_profiles_level()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_basic boolean;
BEGIN
  v_basic := NEW.phone_verified AND (
    NEW.wallet_esewa_id IS NOT NULL OR NEW.wallet_khalti_id IS NOT NULL
    OR NEW.bank_account_number_encrypted IS NOT NULL
  );
  NEW.level := CASE
    WHEN v_basic AND NEW.review_status = 'verified' THEN 'verified'::public.kyc_level
    WHEN v_basic THEN 'basic'::public.kyc_level
    ELSE 'none'::public.kyc_level
  END;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER trg_kyc_profiles_level
  BEFORE INSERT OR UPDATE ON public.kyc_profiles
  FOR EACH ROW EXECUTE FUNCTION public.trg_kyc_profiles_level();

CREATE OR REPLACE FUNCTION public.trg_kyc_profiles_sync_user()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE public.users
  SET kyc_status = NEW.review_status,
      phone = CASE WHEN NEW.phone_verified THEN NEW.phone ELSE phone END,
      phone_verified = NEW.phone_verified,
      updated_at = now()
  WHERE id = NEW.user_id
    AND (kyc_status IS DISTINCT FROM NEW.review_status
         OR phone_verified IS DISTINCT FROM NEW.phone_verified
         OR (NEW.phone_verified AND phone IS DISTINCT FROM NEW.phone));
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER trg_kyc_profiles_sync_user
  AFTER INSERT OR UPDATE ON public.kyc_profiles
  FOR EACH ROW EXECUTE FUNCTION public.trg_kyc_profiles_sync_user();

-- ─── 3. Withdrawals extensions, events, fraud flags, payout batches ────────────
CREATE TABLE IF NOT EXISTS public.payout_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  method public.withdrawal_method NOT NULL,
  total_npr numeric(12,2) NOT NULL DEFAULT 0,
  count integer NOT NULL DEFAULT 0,
  status public.payout_batch_status NOT NULL DEFAULT 'draft',
  tx_reference text,
  created_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_payout_batches_created ON public.payout_batches (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payout_batches_created_by ON public.payout_batches (created_by);

ALTER TABLE public.withdrawals
  ADD COLUMN IF NOT EXISTS account_id_hash text,
  ADD COLUMN IF NOT EXISTS account_last4 text,
  ADD COLUMN IF NOT EXISTS account_name text,
  ADD COLUMN IF NOT EXISTS bonus_coins integer NOT NULL DEFAULT 0 CHECK (bonus_coins >= 0),
  ADD COLUMN IF NOT EXISTS fraud_reasons jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS idempotency_key text,
  ADD COLUMN IF NOT EXISTS requested_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS approved_at timestamptz,
  ADD COLUMN IF NOT EXISTS processing_at timestamptz,
  ADD COLUMN IF NOT EXISTS rejected_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS failed_at timestamptz,
  ADD COLUMN IF NOT EXISTS admin_notes text,
  ADD COLUMN IF NOT EXISTS user_reason text,
  ADD COLUMN IF NOT EXISTS batch_id uuid REFERENCES public.payout_batches(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_withdrawals_user_idempotency
  ON public.withdrawals (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_withdrawals_user_status ON public.withdrawals (user_id, status);
CREATE INDEX IF NOT EXISTS idx_withdrawals_method_status ON public.withdrawals (method, status, approved_at);
CREATE INDEX IF NOT EXISTS idx_withdrawals_batch ON public.withdrawals (batch_id);
CREATE INDEX IF NOT EXISTS idx_withdrawals_account_hash ON public.withdrawals (account_id_hash);
CREATE INDEX IF NOT EXISTS idx_withdrawals_reviewed_by ON public.withdrawals (reviewed_by);

CREATE TABLE IF NOT EXISTS public.withdrawal_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_id uuid NOT NULL REFERENCES public.withdrawals(id) ON DELETE CASCADE,
  from_status public.withdrawal_status,
  to_status public.withdrawal_status NOT NULL,
  actor_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  actor_role text NOT NULL,                  -- user | admin | super_admin | system
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_withdrawal_events_withdrawal ON public.withdrawal_events (withdrawal_id, created_at);
CREATE INDEX IF NOT EXISTS idx_withdrawal_events_actor ON public.withdrawal_events (actor_id);

CREATE TABLE IF NOT EXISTS public.fraud_flags (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  flag_type text NOT NULL,
  severity public.fraud_severity NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  resolved boolean NOT NULL DEFAULT false,
  resolved_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fraud_flags_user_open ON public.fraud_flags (user_id, resolved, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_fraud_flags_open_severity ON public.fraud_flags (severity, created_at DESC) WHERE NOT resolved;
CREATE INDEX IF NOT EXISTS idx_fraud_flags_resolved_by ON public.fraud_flags (resolved_by);

-- ─── 4. Config ─────────────────────────────────────────────────────────────────
-- Tiers: the only allowed amounts. bonus_coins is credited when the withdrawal is paid.
INSERT INTO public.app_config (key, value) VALUES (
  'withdrawal_config',
  '{
    "tiers": [
      {"coins": 5000,  "bonus_coins": 0,    "methods": ["esewa", "khalti"]},
      {"coins": 10000, "bonus_coins": 0,    "methods": ["esewa", "khalti", "bank"]},
      {"coins": 25000, "bonus_coins": 500,  "methods": ["esewa", "khalti", "bank"]},
      {"coins": 50000, "bonus_coins": 1500, "methods": ["esewa", "khalti", "bank"]}
    ],
    "max_open_requests": 1,
    "max_requests_per_day": 1
  }'::jsonb
) ON CONFLICT (key) DO NOTHING;

INSERT INTO public.app_config (key, value) VALUES (
  'fraud_config',
  '{
    "weights": {
      "emulator": 30, "root": 20, "vpn": 15, "multi_account": 40, "velocity": 15,
      "new_account": 5, "chargeback": 25, "referral_abuse": 20,
      "playtime_anomaly": 15, "offer_conversion_anomaly": 10
    },
    "velocity_credits_per_hour": 20,
    "new_account_hours": 72,
    "referral_abuse_per_day": 5,
    "referral_abuse_min_total": 10,
    "referral_abuse_min_qualified_ratio": 0.2,
    "playtime_max_minutes_per_day": 960,
    "offer_min_clicks": 5,
    "offer_max_conversion_ratio": 0.8,
    "review_score": 70,
    "reject_score": 90
  }'::jsonb
) ON CONFLICT (key) DO NOTHING;

-- ─── 5. Fraud scoring v2 ───────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fraud_severity_for(p_score int)
RETURNS public.fraud_severity LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_score >= 90 THEN 'critical'::public.fraud_severity
    WHEN p_score >= 70 THEN 'high'::public.fraud_severity
    WHEN p_score >= 40 THEN 'medium'::public.fraud_severity
    ELSE 'low'::public.fraud_severity
  END;
$$;

-- Returns {score, raw_score, severity, reasons[], signals{}}; updates users.fraud_score.
CREATE OR REPLACE FUNCTION public.rpc_compute_fraud_score(p_user_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_cfg jsonb;
  v_w jsonb;
  v_user public.users%ROWTYPE;
  v_kyc public.kyc_profiles%ROWTYPE;
  v_raw int := 0;
  v_score int;
  v_reasons text[] := ARRAY[]::text[];
  v_signals jsonb := '{}'::jsonb;
  v_hit boolean;
  v_n numeric;
  v_n2 numeric;
BEGIN
  SELECT * INTO v_user FROM public.users WHERE id = p_user_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: user not found';
  END IF;
  SELECT value INTO v_cfg FROM public.app_config WHERE key = 'fraud_config';
  v_cfg := COALESCE(v_cfg, '{}'::jsonb);
  v_w := COALESCE(v_cfg->'weights', '{}'::jsonb);
  SELECT * INTO v_kyc FROM public.kyc_profiles WHERE user_id = p_user_id;

  -- emulator / root / vpn (any registered device)
  SELECT EXISTS (SELECT 1 FROM public.user_devices d WHERE d.user_id = p_user_id
                 AND (d.is_emulator OR 'emulator' = ANY (d.fraud_flags))) INTO v_hit;
  v_signals := v_signals || jsonb_build_object('emulator', v_hit);
  IF v_hit THEN v_raw := v_raw + COALESCE((v_w->>'emulator')::int, 30); v_reasons := array_append(v_reasons, 'emulator'); END IF;

  SELECT EXISTS (SELECT 1 FROM public.user_devices d WHERE d.user_id = p_user_id
                 AND (d.is_rooted OR 'rooted' = ANY (d.fraud_flags))) INTO v_hit;
  v_signals := v_signals || jsonb_build_object('root', v_hit);
  IF v_hit THEN v_raw := v_raw + COALESCE((v_w->>'root')::int, 20); v_reasons := array_append(v_reasons, 'root'); END IF;

  SELECT EXISTS (SELECT 1 FROM public.user_devices d WHERE d.user_id = p_user_id
                 AND (d.is_vpn OR 'vpn' = ANY (d.fraud_flags))) INTO v_hit;
  v_signals := v_signals || jsonb_build_object('vpn', v_hit);
  IF v_hit THEN v_raw := v_raw + COALESCE((v_w->>'vpn')::int, 15); v_reasons := array_append(v_reasons, 'vpn'); END IF;

  -- multi-account: a device or a payout account shared with another user
  SELECT count(DISTINCT o.user_id) INTO v_n
  FROM public.user_devices me JOIN public.user_devices o
    ON o.device_id_hash = me.device_id_hash AND o.user_id <> me.user_id
  WHERE me.user_id = p_user_id;
  SELECT count(*) INTO v_n2 FROM public.kyc_profiles o
  WHERE o.user_id <> p_user_id AND (
    (v_kyc.wallet_esewa_hash IS NOT NULL AND o.wallet_esewa_hash = v_kyc.wallet_esewa_hash)
    OR (v_kyc.wallet_khalti_hash IS NOT NULL AND o.wallet_khalti_hash = v_kyc.wallet_khalti_hash)
    OR (v_kyc.bank_account_hash IS NOT NULL AND o.bank_account_hash = v_kyc.bank_account_hash));
  v_hit := v_n > 0 OR v_n2 > 0;
  v_signals := v_signals || jsonb_build_object('multi_account', jsonb_build_object(
    'triggered', v_hit, 'shared_device_accounts', v_n, 'shared_payout_accounts', v_n2));
  IF v_hit THEN v_raw := v_raw + COALESCE((v_w->>'multi_account')::int, 40); v_reasons := array_append(v_reasons, 'multi_account'); END IF;

  -- velocity: credits in the last hour
  SELECT count(*) INTO v_n FROM public.ledger_entries
  WHERE user_id = p_user_id AND entry_type = 'credit' AND created_at > now() - interval '1 hour';
  v_hit := v_n > COALESCE((v_cfg->>'velocity_credits_per_hour')::int, 20);
  v_signals := v_signals || jsonb_build_object('velocity', jsonb_build_object('triggered', v_hit, 'credits_last_hour', v_n));
  IF v_hit THEN v_raw := v_raw + COALESCE((v_w->>'velocity')::int, 15); v_reasons := array_append(v_reasons, 'velocity'); END IF;

  -- new account
  v_hit := v_user.created_at > now() - make_interval(hours => COALESCE((v_cfg->>'new_account_hours')::int, 72));
  v_signals := v_signals || jsonb_build_object('new_account', v_hit);
  IF v_hit THEN v_raw := v_raw + COALESCE((v_w->>'new_account')::int, 5); v_reasons := array_append(v_reasons, 'new_account'); END IF;

  -- chargeback history: provider reversals or negative adjustments
  SELECT EXISTS (SELECT 1 FROM public.ledger_entries WHERE user_id = p_user_id AND entry_type = 'reversal' AND source <> 'referral')
      OR EXISTS (SELECT 1 FROM public.user_flags WHERE user_id = p_user_id AND flag_type = 'negative_adjustment')
    INTO v_hit;
  v_signals := v_signals || jsonb_build_object('chargeback', v_hit);
  IF v_hit THEN v_raw := v_raw + COALESCE((v_w->>'chargeback')::int, 25); v_reasons := array_append(v_reasons, 'chargeback'); END IF;

  -- referral abuse: burst of referrals, or many referrals that never qualify
  DECLARE
    v_day int; v_total int; v_qualified int;
  BEGIN
    SELECT count(*) FILTER (WHERE created_at > now() - interval '24 hours'),
           count(*),
           count(*) FILTER (WHERE status IN ('qualified', 'rewarded'))
    INTO v_day, v_total, v_qualified
    FROM public.referrals WHERE referrer_id = p_user_id;
    v_hit := v_day >= COALESCE((v_cfg->>'referral_abuse_per_day')::int, 5)
      OR (v_total >= COALESCE((v_cfg->>'referral_abuse_min_total')::int, 10)
          AND v_qualified::numeric / NULLIF(v_total, 0) < COALESCE((v_cfg->>'referral_abuse_min_qualified_ratio')::numeric, 0.2));
    v_signals := v_signals || jsonb_build_object('referral_abuse', jsonb_build_object(
      'triggered', v_hit, 'referrals_24h', v_day, 'referrals_total', v_total, 'qualified', v_qualified));
  END;
  IF v_hit THEN v_raw := v_raw + COALESCE((v_w->>'referral_abuse')::int, 20); v_reasons := array_append(v_reasons, 'referral_abuse'); END IF;

  -- playtime anomaly: daily playtime progress beyond what's humanly plausible
  SELECT COALESCE(max(mp.progress_count), 0) INTO v_n
  FROM public.mission_progress mp JOIN public.missions_v2 m ON m.id = mp.mission_id
  WHERE mp.user_id = p_user_id AND m.type = 'playtime_minutes'
    AND mp.updated_at > now() - interval '24 hours';
  v_hit := v_n > COALESCE((v_cfg->>'playtime_max_minutes_per_day')::int, 960);
  v_signals := v_signals || jsonb_build_object('playtime_anomaly', jsonb_build_object('triggered', v_hit, 'minutes_24h', v_n));
  IF v_hit THEN v_raw := v_raw + COALESCE((v_w->>'playtime_anomaly')::int, 15); v_reasons := array_append(v_reasons, 'playtime_anomaly'); END IF;

  -- offer conversion anomaly: implausibly high conversion rate over the last 7 days
  SELECT count(*), count(*) FILTER (WHERE status = 'converted') INTO v_n, v_n2
  FROM public.offer_clicks WHERE user_id = p_user_id AND created_at > now() - interval '7 days';
  v_hit := v_n >= COALESCE((v_cfg->>'offer_min_clicks')::int, 5)
    AND v_n2 / NULLIF(v_n, 0) >= COALESCE((v_cfg->>'offer_max_conversion_ratio')::numeric, 0.8);
  v_signals := v_signals || jsonb_build_object('offer_conversion_anomaly', jsonb_build_object(
    'triggered', v_hit, 'clicks_7d', v_n, 'conversions_7d', v_n2));
  IF v_hit THEN v_raw := v_raw + COALESCE((v_w->>'offer_conversion_anomaly')::int, 10); v_reasons := array_append(v_reasons, 'offer_conversion_anomaly'); END IF;

  v_score := LEAST(100, GREATEST(0, v_raw));
  UPDATE public.users SET fraud_score = v_score, updated_at = now()
  WHERE id = p_user_id AND fraud_score IS DISTINCT FROM v_score;

  RETURN jsonb_build_object(
    'score', v_score,
    'raw_score', v_raw,
    'severity', public.fraud_severity_for(v_score),
    'reasons', to_jsonb(v_reasons),
    'signals', v_signals
  );
END;
$$;

-- ─── 6. Withdrawal helpers ─────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.withdrawal_log_event(
  p_withdrawal_id uuid, p_from public.withdrawal_status, p_to public.withdrawal_status,
  p_actor_id uuid, p_actor_role text, p_notes text DEFAULT NULL
) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  INSERT INTO public.withdrawal_events (withdrawal_id, from_status, to_status, actor_id, actor_role, notes)
  VALUES (p_withdrawal_id, p_from, p_to, p_actor_id, p_actor_role, p_notes);
$$;

-- Unlock exactly once per withdrawal (idempotency key), returning coins to available balance.
CREATE OR REPLACE FUNCTION public.withdrawal_unlock(p_w public.withdrawals, p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  RETURN public.unlock_coins(
    p_w.user_id, p_w.coins_amount, 'withdrawal_refund', p_w.id::text,
    'withdrawal_unlock:' || p_w.id::text,
    'Withdrawal ' || p_reason || ': coins returned',
    jsonb_build_object('withdrawal_id', p_w.id, 'reason', p_reason)
  );
END;
$$;

-- ─── 7. Request ────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.rpc_withdrawal_request(
  p_user_id uuid,
  p_method public.withdrawal_method,
  p_coins bigint,
  p_idempotency_key text DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user public.users%ROWTYPE;
  v_kyc public.kyc_profiles%ROWTYPE;
  v_wallet public.wallets%ROWTYPE;
  v_w public.withdrawals%ROWTYPE;
  v_cfg jsonb;
  v_fcfg jsonb;
  v_tier jsonb;
  v_fraud jsonb;
  v_score int;
  v_review int;
  v_reject int;
  v_open int;
  v_today int;
  v_rate numeric;
  v_snapshot jsonb;
  v_hash text;
  v_last4 text;
  v_name text;
BEGIN
  IF EXISTS (SELECT 1 FROM public.feature_flags WHERE key = 'withdrawals_enabled' AND NOT enabled)
     OR EXISTS (SELECT 1 FROM public.feature_flags WHERE key = 'maintenance_mode' AND enabled) THEN
    RAISE EXCEPTION 'FORBIDDEN: withdrawals are temporarily unavailable';
  END IF;

  SELECT * INTO v_user FROM public.users WHERE id = p_user_id AND NOT is_deleted;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: user not found';
  END IF;
  IF v_user.status = 'banned' THEN RAISE EXCEPTION 'ACCOUNT_BANNED: account is banned';
  ELSIF v_user.status = 'suspended' THEN RAISE EXCEPTION 'ACCOUNT_SUSPENDED: account is suspended';
  ELSIF v_user.status = 'pending_deletion' THEN RAISE EXCEPTION 'ACCOUNT_PENDING_DELETION: cancel account deletion before withdrawing';
  END IF;

  -- Serialize every request for this user on the wallet row (double-spend guard)
  SELECT * INTO v_wallet FROM public.wallets WHERE user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: wallet not found';
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_w FROM public.withdrawals WHERE user_id = p_user_id AND idempotency_key = p_idempotency_key;
    IF FOUND THEN
      RETURN jsonb_build_object('replayed', true, 'withdrawal', to_jsonb(v_w), 'wallet', to_jsonb(v_wallet));
    END IF;
  END IF;

  -- KYC: basic = phone verified + payout account for the chosen method
  SELECT * INTO v_kyc FROM public.kyc_profiles WHERE user_id = p_user_id;
  IF NOT FOUND OR v_kyc.level = 'none' THEN
    RAISE EXCEPTION 'KYC_REQUIRED: verify your phone and add a payout account first';
  END IF;
  IF p_method = 'esewa' AND v_kyc.wallet_esewa_id IS NOT NULL THEN
    v_hash := v_kyc.wallet_esewa_hash; v_last4 := right(v_kyc.wallet_esewa_id, 4); v_name := v_kyc.full_name;
    v_snapshot := jsonb_build_object('method', 'esewa', 'account_id', v_kyc.wallet_esewa_id);
  ELSIF p_method = 'khalti' AND v_kyc.wallet_khalti_id IS NOT NULL THEN
    v_hash := v_kyc.wallet_khalti_hash; v_last4 := right(v_kyc.wallet_khalti_id, 4); v_name := v_kyc.full_name;
    v_snapshot := jsonb_build_object('method', 'khalti', 'account_id', v_kyc.wallet_khalti_id);
  ELSIF p_method = 'bank' AND v_kyc.bank_account_number_encrypted IS NOT NULL THEN
    v_hash := v_kyc.bank_account_hash; v_last4 := v_kyc.bank_account_last4; v_name := v_kyc.bank_account_name;
    v_snapshot := jsonb_build_object('method', 'bank', 'bank_name', v_kyc.bank_name,
      'account_name', v_kyc.bank_account_name,
      'account_number_encrypted', v_kyc.bank_account_number_encrypted);
  ELSE
    RAISE EXCEPTION 'KYC_REQUIRED: add a % payout account first', p_method;
  END IF;

  -- Amount must be an allowed tier for this method
  SELECT value INTO v_cfg FROM public.app_config WHERE key = 'withdrawal_config';
  v_cfg := COALESCE(v_cfg, '{}'::jsonb);
  SELECT t.value INTO v_tier FROM jsonb_array_elements(COALESCE(v_cfg->'tiers', '[]'::jsonb)) AS t(value)
  WHERE (t.value->>'coins')::bigint = p_coins
    AND (t.value->'methods' IS NULL OR t.value->'methods' ? p_method::text)
  LIMIT 1;
  IF v_tier IS NULL THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: % coins is not an available % withdrawal amount', p_coins, p_method;
  END IF;

  -- Limits
  SELECT count(*) FILTER (WHERE status IN ('requested', 'under_review', 'approved', 'processing')),
         count(*) FILTER (WHERE (requested_at AT TIME ZONE 'Asia/Kathmandu')::date = (now() AT TIME ZONE 'Asia/Kathmandu')::date
                            AND status NOT IN ('cancelled'))
  INTO v_open, v_today
  FROM public.withdrawals WHERE user_id = p_user_id;
  IF v_open >= COALESCE((v_cfg->>'max_open_requests')::int, 1) THEN
    RAISE EXCEPTION 'WITHDRAWAL_IN_PROGRESS: you already have a withdrawal in progress';
  END IF;
  IF v_today >= COALESCE((v_cfg->>'max_requests_per_day')::int, 1) THEN
    RAISE EXCEPTION 'DAILY_CAP_REACHED: daily withdrawal limit reached';
  END IF;

  -- Available balance (locked coins never count)
  IF v_wallet.balance_cached < p_coins THEN
    RAISE EXCEPTION 'INSUFFICIENT_BALANCE: available % < required %', v_wallet.balance_cached, p_coins;
  END IF;

  v_fraud := public.rpc_compute_fraud_score(p_user_id);
  v_score := (v_fraud->>'score')::int;
  SELECT value INTO v_fcfg FROM public.app_config WHERE key = 'fraud_config';
  v_review := COALESCE((v_fcfg->>'review_score')::int, 70);
  v_reject := COALESCE((v_fcfg->>'reject_score')::int, 90);

  SELECT COALESCE((value->>'coins_per_npr')::numeric, 100) INTO v_rate FROM public.app_config WHERE key = 'coin_rate';
  v_rate := COALESCE(v_rate, 100);

  INSERT INTO public.withdrawals (
    user_id, method, payout_account_snapshot, coins_amount, npr_amount, status,
    fraud_score_snapshot, fraud_reasons, account_id_hash, account_last4, account_name,
    bonus_coins, idempotency_key, requested_at
  ) VALUES (
    p_user_id, p_method, v_snapshot, p_coins, round(p_coins / v_rate, 2), 'requested',
    v_score, v_fraud->'reasons', v_hash, v_last4, v_name,
    COALESCE((v_tier->>'bonus_coins')::int, 0), p_idempotency_key, now()
  ) RETURNING * INTO v_w;

  PERFORM public.lock_coins(
    p_user_id, p_coins, 'withdrawal', v_w.id::text, 'withdrawal_lock:' || v_w.id::text,
    'Locked for ' || p_method::text || ' withdrawal',
    jsonb_build_object('withdrawal_id', v_w.id, 'npr_amount', v_w.npr_amount)
  );
  PERFORM public.withdrawal_log_event(v_w.id, NULL, 'requested', p_user_id, 'user', NULL);

  IF v_score >= v_reject THEN
    UPDATE public.withdrawals
    SET status = 'rejected', rejected_at = now(), updated_at = now(),
        rejection_reason = 'Automatically rejected by risk checks'
    WHERE id = v_w.id RETURNING * INTO v_w;
    PERFORM public.withdrawal_unlock(v_w, 'rejected');
    PERFORM public.withdrawal_log_event(v_w.id, 'requested', 'rejected', NULL, 'system',
      'auto-reject: fraud score ' || v_score);
    INSERT INTO public.fraud_flags (user_id, flag_type, severity, details)
    VALUES (p_user_id, 'withdrawal_auto_rejected', 'critical',
      jsonb_build_object('withdrawal_id', v_w.id, 'fraud', v_fraud));
  ELSIF v_score >= v_review THEN
    UPDATE public.withdrawals SET status = 'under_review', updated_at = now()
    WHERE id = v_w.id RETURNING * INTO v_w;
    PERFORM public.withdrawal_log_event(v_w.id, 'requested', 'under_review', NULL, 'system',
      'auto-review: fraud score ' || v_score);
    INSERT INTO public.fraud_flags (user_id, flag_type, severity, details)
    VALUES (p_user_id, 'withdrawal_review', public.fraud_severity_for(v_score),
      jsonb_build_object('withdrawal_id', v_w.id, 'fraud', v_fraud));
  END IF;

  SELECT * INTO v_wallet FROM public.wallets WHERE user_id = p_user_id;
  RETURN jsonb_build_object('replayed', false, 'withdrawal', to_jsonb(v_w), 'wallet', to_jsonb(v_wallet), 'fraud', v_fraud);
END;
$$;

-- ─── 8. State machine ──────────────────────────────────────────────────────────
--   requested ──approve──▶ approved ──process──▶ processing ──mark_paid──▶ paid
--   requested ──review───▶ under_review ──approve──▶ approved
--   approved ──mark_paid──▶ paid                (direct, no batch)
--   requested|under_review ──cancel (owner)──▶ cancelled     (unlock)
--   requested|under_review|approved ──reject──▶ rejected     (unlock, reason required)
--   processing ──mark_failed──▶ failed                       (unlock, reason required)
CREATE OR REPLACE FUNCTION public.rpc_withdrawal_transition(
  p_withdrawal_id uuid,
  p_action text,
  p_actor_id uuid,
  p_reason text DEFAULT NULL,
  p_tx_ref text DEFAULT NULL,
  p_notes text DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_w public.withdrawals%ROWTYPE;
  v_from public.withdrawal_status;
  v_to public.withdrawal_status;
  v_role text;
  v_allowed text[];
  v_wallet public.wallets%ROWTYPE;
BEGIN
  SELECT * INTO v_w FROM public.withdrawals WHERE id = p_withdrawal_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: withdrawal not found';
  END IF;
  v_from := v_w.status;

  IF p_actor_id IS NULL THEN
    v_role := 'system';
  ELSE
    SELECT role::text INTO v_role FROM public.users WHERE id = p_actor_id;
    IF v_role IS NULL THEN
      RAISE EXCEPTION 'FORBIDDEN: unknown actor';
    END IF;
  END IF;

  CASE p_action
    WHEN 'cancel' THEN v_allowed := ARRAY['requested', 'under_review']; v_to := 'cancelled';
    WHEN 'review' THEN v_allowed := ARRAY['requested']; v_to := 'under_review';
    WHEN 'approve' THEN v_allowed := ARRAY['requested', 'under_review']; v_to := 'approved';
    WHEN 'reject' THEN v_allowed := ARRAY['requested', 'under_review', 'approved']; v_to := 'rejected';
    WHEN 'process' THEN v_allowed := ARRAY['approved']; v_to := 'processing';
    WHEN 'mark_paid' THEN v_allowed := ARRAY['approved', 'processing']; v_to := 'paid';
    WHEN 'mark_failed' THEN v_allowed := ARRAY['processing']; v_to := 'failed';
    ELSE RAISE EXCEPTION 'VALIDATION_ERROR: unknown withdrawal action %', p_action;
  END CASE;

  -- Authorization: owner cancels; everything else is admin (or internal system)
  IF p_action = 'cancel' THEN
    IF p_actor_id IS DISTINCT FROM v_w.user_id THEN
      RAISE EXCEPTION 'FORBIDDEN: only the owner can cancel this withdrawal';
    END IF;
    v_role := 'user';
  ELSIF v_role NOT IN ('admin', 'super_admin', 'system') THEN
    RAISE EXCEPTION 'FORBIDDEN: admin role required';
  END IF;

  IF NOT (v_from::text = ANY (v_allowed)) THEN
    RAISE EXCEPTION 'INVALID_STATE_TRANSITION: cannot % a withdrawal in status %', p_action, v_from;
  END IF;
  IF p_action IN ('reject', 'mark_failed') AND (p_reason IS NULL OR length(trim(p_reason)) = 0) THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: a reason is required to %', p_action;
  END IF;
  IF p_action = 'mark_paid' AND (p_tx_ref IS NULL OR length(trim(p_tx_ref)) = 0) THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: tx_reference is required to mark paid';
  END IF;

  UPDATE public.withdrawals SET
    status = v_to,
    updated_at = now(),
    admin_notes = COALESCE(p_notes, admin_notes),
    reviewed_by = CASE WHEN p_action IN ('approve', 'reject', 'review') AND p_actor_id IS NOT NULL THEN p_actor_id ELSE reviewed_by END,
    reviewed_at = CASE WHEN p_action IN ('approve', 'reject', 'review') THEN now() ELSE reviewed_at END,
    approved_at = CASE WHEN p_action = 'approve' THEN now() ELSE approved_at END,
    processing_at = CASE WHEN p_action = 'process' THEN now() ELSE processing_at END,
    paid_at = CASE WHEN p_action = 'mark_paid' THEN now() ELSE paid_at END,
    tx_reference = CASE WHEN p_action = 'mark_paid' THEN trim(p_tx_ref) ELSE tx_reference END,
    rejected_at = CASE WHEN p_action = 'reject' THEN now() ELSE rejected_at END,
    rejection_reason = CASE WHEN p_action IN ('reject', 'mark_failed') THEN trim(p_reason) ELSE rejection_reason END,
    cancelled_at = CASE WHEN p_action = 'cancel' THEN now() ELSE cancelled_at END,
    user_reason = CASE WHEN p_action = 'cancel' THEN p_reason ELSE user_reason END,
    failed_at = CASE WHEN p_action = 'mark_failed' THEN now() ELSE failed_at END
  WHERE id = v_w.id
  RETURNING * INTO v_w;

  IF p_action IN ('cancel', 'reject', 'mark_failed') THEN
    PERFORM public.withdrawal_unlock(v_w, v_to::text);
  ELSIF p_action = 'mark_paid' THEN
    -- Settle: debit the locked coins (never touches available balance)
    SELECT * INTO v_wallet FROM public.wallets WHERE user_id = v_w.user_id FOR UPDATE;
    IF v_wallet.locked_balance < v_w.coins_amount THEN
      RAISE EXCEPTION 'INSUFFICIENT_BALANCE: locked % < withdrawal %', v_wallet.locked_balance, v_w.coins_amount;
    END IF;
    UPDATE public.wallets
    SET locked_balance = locked_balance - v_w.coins_amount,
        lifetime_withdrawn = lifetime_withdrawn + v_w.coins_amount,
        updated_at = now()
    WHERE user_id = v_w.user_id
    RETURNING * INTO v_wallet;
    INSERT INTO public.ledger_entries (
      user_id, entry_type, source, amount, balance_before, balance_after,
      locked_before, locked_after, reference_id, idempotency_key, description, metadata
    ) VALUES (
      v_w.user_id, 'settlement', 'withdrawal', v_w.coins_amount,
      v_wallet.balance_cached, v_wallet.balance_cached,
      v_wallet.locked_balance + v_w.coins_amount, v_wallet.locked_balance,
      v_w.id::text, 'withdrawal_settle:' || v_w.id::text,
      'Withdrawal paid ref ' || v_w.tx_reference,
      jsonb_build_object('withdrawal_id', v_w.id, 'tx_reference', v_w.tx_reference, 'npr_amount', v_w.npr_amount)
    );
    IF v_w.bonus_coins > 0 THEN
      PERFORM public.rpc_wallet_credit(
        v_w.user_id, v_w.bonus_coins, 'bonus', v_w.id::text, 'withdrawal_bonus:' || v_w.id::text,
        'Withdrawal tier bonus',
        jsonb_build_object('kind', 'withdrawal_bonus', 'withdrawal_id', v_w.id)
      );
    END IF;
  END IF;

  PERFORM public.withdrawal_log_event(v_w.id, v_from, v_to, p_actor_id, v_role,
    COALESCE(p_reason, p_notes, CASE WHEN p_action = 'mark_paid' THEN 'tx ' || v_w.tx_reference END));

  SELECT * INTO v_wallet FROM public.wallets WHERE user_id = v_w.user_id;
  RETURN jsonb_build_object('withdrawal', to_jsonb(v_w), 'wallet', to_jsonb(v_wallet), 'from_status', v_from);
END;
$$;

-- Old Sprint 1 functions: superseded, kept only so nothing calls them silently.
CREATE OR REPLACE FUNCTION public.rpc_request_withdrawal(
  p_user_id uuid, p_method public.withdrawal_method, p_payout_snapshot jsonb,
  p_coins_amount bigint, p_min_coins bigint, p_require_kyc boolean, p_idempotency_key text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  RAISE EXCEPTION 'FORBIDDEN: rpc_request_withdrawal is superseded by rpc_withdrawal_request';
END;
$$;
CREATE OR REPLACE FUNCTION public.rpc_transition_withdrawal(
  p_withdrawal_id uuid, p_actor_id uuid, p_action text, p_tx_ref text DEFAULT NULL, p_reason text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  RAISE EXCEPTION 'FORBIDDEN: rpc_transition_withdrawal is superseded by rpc_withdrawal_transition';
END;
$$;

-- ─── 9. Payout batches ─────────────────────────────────────────────────────────
-- Moves up to p_limit approved withdrawals of one method to 'processing' and returns the rows
-- for CSV export (bank numbers stay encrypted; the API decrypts for the admin download).
CREATE OR REPLACE FUNCTION public.rpc_create_payout_batch(
  p_method public.withdrawal_method,
  p_actor_id uuid,
  p_limit int DEFAULT 500
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_ids uuid[];
  v_id uuid;
  v_batch public.payout_batches%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = p_actor_id AND role IN ('admin', 'super_admin')) THEN
    RAISE EXCEPTION 'FORBIDDEN: admin role required';
  END IF;

  SELECT array_agg(id ORDER BY approved_at, created_at) INTO v_ids FROM (
    SELECT id, approved_at, created_at FROM public.withdrawals
    WHERE method = p_method AND status = 'approved'
    ORDER BY approved_at, created_at
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 500), 1), 2000)
    FOR UPDATE SKIP LOCKED
  ) s;
  IF v_ids IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND: no approved % withdrawals to export', p_method;
  END IF;

  INSERT INTO public.payout_batches (method, status, created_by) VALUES (p_method, 'draft', p_actor_id)
  RETURNING * INTO v_batch;

  FOREACH v_id IN ARRAY v_ids LOOP
    PERFORM public.rpc_withdrawal_transition(v_id, 'process', p_actor_id, NULL, NULL, 'batch ' || v_batch.id);
  END LOOP;
  UPDATE public.withdrawals SET batch_id = v_batch.id WHERE id = ANY (v_ids);

  UPDATE public.payout_batches
  SET status = 'exported',
      count = array_length(v_ids, 1),
      total_npr = (SELECT COALESCE(sum(npr_amount), 0) FROM public.withdrawals WHERE id = ANY (v_ids))
  WHERE id = v_batch.id RETURNING * INTO v_batch;

  RETURN jsonb_build_object('batch', to_jsonb(v_batch), 'items', public.payout_batch_items(v_batch.id));
END;
$$;

CREATE OR REPLACE FUNCTION public.payout_batch_items(p_batch_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'withdrawal_id', w.id,
    'user_email', u.email,
    'method', w.method,
    'account_id', w.payout_account_snapshot->>'account_id',
    'account_number_encrypted', w.payout_account_snapshot->>'account_number_encrypted',
    'bank_name', w.payout_account_snapshot->>'bank_name',
    'account_name', w.account_name,
    'amount_npr', w.npr_amount,
    'status', w.status
  ) ORDER BY w.approved_at, w.created_at), '[]'::jsonb)
  FROM public.withdrawals w JOIN public.users u ON u.id = w.user_id
  WHERE w.batch_id = p_batch_id;
$$;

-- Marks every still-processing withdrawal in the batch paid with the bulk transfer reference.
CREATE OR REPLACE FUNCTION public.rpc_mark_payout_batch_paid(p_batch_id uuid, p_actor_id uuid, p_tx_ref text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_batch public.payout_batches%ROWTYPE;
  v_id uuid;
  v_paid int := 0;
BEGIN
  SELECT * INTO v_batch FROM public.payout_batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: payout batch not found';
  END IF;
  IF v_batch.status = 'paid' THEN
    RAISE EXCEPTION 'INVALID_STATE_TRANSITION: batch already marked paid';
  END IF;
  FOR v_id IN SELECT id FROM public.withdrawals WHERE batch_id = p_batch_id AND status = 'processing' LOOP
    PERFORM public.rpc_withdrawal_transition(v_id, 'mark_paid', p_actor_id, NULL, p_tx_ref, 'batch ' || p_batch_id);
    v_paid := v_paid + 1;
  END LOOP;
  UPDATE public.payout_batches SET status = 'paid', paid_at = now(), tx_reference = trim(p_tx_ref)
  WHERE id = p_batch_id RETURNING * INTO v_batch;
  RETURN jsonb_build_object('batch', to_jsonb(v_batch), 'paid', v_paid);
END;
$$;

-- ─── 10. KYC review ────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.rpc_kyc_review(p_user_id uuid, p_actor_id uuid, p_approve boolean, p_reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_kyc public.kyc_profiles%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = p_actor_id AND role IN ('admin', 'super_admin')) THEN
    RAISE EXCEPTION 'FORBIDDEN: admin role required';
  END IF;
  SELECT * INTO v_kyc FROM public.kyc_profiles WHERE user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: KYC profile not found';
  END IF;
  IF v_kyc.review_status <> 'pending' THEN
    RAISE EXCEPTION 'INVALID_STATE_TRANSITION: KYC is % (only pending can be reviewed)', v_kyc.review_status;
  END IF;
  IF NOT p_approve AND (p_reason IS NULL OR length(trim(p_reason)) = 0) THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: a reason is required to reject KYC';
  END IF;

  UPDATE public.kyc_profiles SET
    review_status = CASE WHEN p_approve THEN 'verified'::public.kyc_status ELSE 'rejected'::public.kyc_status END,
    verified_at = CASE WHEN p_approve THEN now() ELSE NULL END,
    verified_by = p_actor_id,
    reject_reason = CASE WHEN p_approve THEN NULL ELSE trim(p_reason) END
  WHERE user_id = p_user_id RETURNING * INTO v_kyc;

  PERFORM public.queue_notification(
    p_user_id, 'system',
    CASE WHEN p_approve THEN 'Identity verified' ELSE 'Identity verification rejected' END,
    CASE WHEN p_approve THEN 'Your KYC documents were approved.'
         ELSE 'Your KYC documents were rejected: ' || trim(p_reason) || '. Please resubmit.' END,
    jsonb_build_object('kind', 'kyc', 'status', v_kyc.review_status),
    CASE WHEN p_approve THEN 'पहिचान प्रमाणित भयो' ELSE 'पहिचान प्रमाणीकरण अस्वीकृत' END,
    CASE WHEN p_approve THEN 'तपाईंको केवाईसी कागजात स्वीकृत भयो।'
         ELSE 'तपाईंको केवाईसी कागजात अस्वीकृत भयो: ' || trim(p_reason) || '। कृपया पुनः पेश गर्नुहोस्।' END,
    'kyc_review:' || p_user_id || ':' || extract(epoch FROM now())::bigint
  );

  RETURN jsonb_build_object('user_id', v_kyc.user_id, 'level', v_kyc.level, 'review_status', v_kyc.review_status,
    'verified_at', v_kyc.verified_at, 'reject_reason', v_kyc.reject_reason);
END;
$$;

-- ─── 11. Withdrawal notifications (replaces Sprint 5 trigger: all statuses + insert) ─
CREATE OR REPLACE FUNCTION public.trg_notify_withdrawal_status()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_title_en text; v_body_en text; v_title_ne text; v_body_ne text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;

  CASE NEW.status::text
    WHEN 'requested' THEN
      v_title_en := 'Withdrawal requested';
      v_body_en := 'We received your request for Rs ' || NEW.npr_amount || '. ' || NEW.coins_amount || ' coins are on hold.';
      v_title_ne := 'निकासी अनुरोध प्राप्त';
      v_body_ne := 'रु ' || NEW.npr_amount || ' को अनुरोध प्राप्त भयो। ' || NEW.coins_amount || ' सिक्का होल्डमा छन्।';
    WHEN 'under_review' THEN
      v_title_en := 'Withdrawal under review';
      v_body_en := 'Your withdrawal needs a quick manual review. This usually takes under 24 hours.';
      v_title_ne := 'निकासी समीक्षामा';
      v_body_ne := 'तपाईंको निकासीको छोटो समीक्षा हुँदैछ। सामान्यतया २४ घण्टाभित्र हुन्छ।';
    WHEN 'approved' THEN
      v_title_en := 'Withdrawal approved';
      v_body_en := 'Your withdrawal of Rs ' || NEW.npr_amount || ' was approved and will be paid soon.';
      v_title_ne := 'निकासी स्वीकृत';
      v_body_ne := 'तपाईंको रु ' || NEW.npr_amount || ' को निकासी स्वीकृत भयो र चाँडै भुक्तानी हुनेछ।';
    WHEN 'processing' THEN
      v_title_en := 'Payment on the way';
      v_body_en := 'Rs ' || NEW.npr_amount || ' is being sent to your ' || NEW.method || ' account.';
      v_title_ne := 'भुक्तानी प्रक्रियामा';
      v_body_ne := 'रु ' || NEW.npr_amount || ' तपाईंको ' || NEW.method || ' खातामा पठाइँदैछ।';
    WHEN 'paid' THEN
      v_title_en := 'Withdrawal paid';
      v_body_en := 'Rs ' || NEW.npr_amount || ' has been sent to your account.'
        || CASE WHEN NEW.bonus_coins > 0 THEN ' Bonus: ' || NEW.bonus_coins || ' coins!' ELSE '' END;
      v_title_ne := 'निकासी भुक्तानी भयो';
      v_body_ne := 'रु ' || NEW.npr_amount || ' तपाईंको खातामा पठाइयो।'
        || CASE WHEN NEW.bonus_coins > 0 THEN ' बोनस: ' || NEW.bonus_coins || ' सिक्का!' ELSE '' END;
    WHEN 'rejected' THEN
      v_title_en := 'Withdrawal rejected';
      v_body_en := 'Your withdrawal was rejected' || COALESCE(': ' || NEW.rejection_reason, '.') || ' Coins were returned to your wallet.';
      v_title_ne := 'निकासी अस्वीकृत';
      v_body_ne := 'तपाईंको निकासी अस्वीकृत भयो' || COALESCE(': ' || NEW.rejection_reason, '।') || ' सिक्का वालेटमा फिर्ता गरियो।';
    WHEN 'cancelled' THEN
      v_title_en := 'Withdrawal cancelled';
      v_body_en := 'Your withdrawal was cancelled and coins were returned to your wallet.';
      v_title_ne := 'निकासी रद्द';
      v_body_ne := 'तपाईंको निकासी रद्द भयो र सिक्का वालेटमा फिर्ता गरियो।';
    WHEN 'failed' THEN
      v_title_en := 'Payment failed';
      v_body_en := 'We could not send your payment' || COALESCE(': ' || NEW.rejection_reason, '.') || ' Coins were returned to your wallet.';
      v_title_ne := 'भुक्तानी असफल';
      v_body_ne := 'भुक्तानी पठाउन सकिएन' || COALESCE(': ' || NEW.rejection_reason, '।') || ' सिक्का वालेटमा फिर्ता गरियो।';
    ELSE
      RETURN NEW;
  END CASE;

  BEGIN
    PERFORM public.queue_notification(
      NEW.user_id, 'withdrawal_update', v_title_en, v_body_en,
      jsonb_build_object('withdrawal_id', NEW.id, 'status', NEW.status, 'coins_amount', NEW.coins_amount, 'npr_amount', NEW.npr_amount),
      v_title_ne, v_body_ne,
      'withdrawal:' || NEW.id || ':' || NEW.status
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'withdrawal notification failed for %: %', NEW.id, SQLERRM;
  END;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER trg_withdrawals_notify_status
  AFTER INSERT OR UPDATE OF status ON public.withdrawals
  FOR EACH ROW EXECUTE FUNCTION public.trg_notify_withdrawal_status();

-- ─── 12. RLS & privileges ──────────────────────────────────────────────────────
ALTER TABLE public.kyc_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.phone_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.withdrawal_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fraud_flags ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payout_batches ENABLE ROW LEVEL SECURITY;
-- Service-role (API) only: these hold PII, encrypted secrets or internal risk data.
REVOKE ALL ON public.kyc_profiles, public.phone_verifications, public.withdrawal_events,
  public.fraud_flags, public.payout_batches FROM anon, authenticated;

REVOKE ALL ON FUNCTION public.trg_kyc_profiles_level() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_kyc_profiles_sync_user() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fraud_severity_for(int) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_compute_fraud_score(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.withdrawal_log_event(uuid, public.withdrawal_status, public.withdrawal_status, uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.withdrawal_unlock(public.withdrawals, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_withdrawal_request(uuid, public.withdrawal_method, bigint, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_withdrawal_transition(uuid, text, uuid, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_create_payout_batch(public.withdrawal_method, uuid, int) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.payout_batch_items(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_mark_payout_batch_paid(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_kyc_review(uuid, uuid, boolean, text) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.rpc_compute_fraud_score(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_withdrawal_request(uuid, public.withdrawal_method, bigint, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_withdrawal_transition(uuid, text, uuid, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_create_payout_batch(public.withdrawal_method, uuid, int) TO service_role;
GRANT EXECUTE ON FUNCTION public.payout_batch_items(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_mark_payout_batch_paid(uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_kyc_review(uuid, uuid, boolean, text) TO service_role;
