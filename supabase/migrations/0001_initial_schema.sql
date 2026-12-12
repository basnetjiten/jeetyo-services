-- 0001_initial_schema.sql
-- Jeetyo API-First Architecture with Supabase (Managed Postgres + Auth + Storage)
-- Monetary precision: all coin amounts are bigint (100 coins = 1 NPR).

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ─── Enums ──────────────────────────────────────────────────────────────────
DO $$ BEGIN
  CREATE TYPE public.user_role AS ENUM ('user', 'moderator', 'admin', 'super_admin');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE public.account_status AS ENUM ('active', 'suspended', 'banned', 'pending_deletion');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE public.kyc_status AS ENUM ('not_submitted', 'pending', 'verified', 'rejected');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE public.ledger_entry_type AS ENUM ('credit', 'debit', 'lock', 'unlock', 'settlement', 'reversal');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE public.ledger_source AS ENUM (
    'checkin',
    'spin',
    'mission',
    'offerwall',
    'ad_reward',
    'referral',
    'withdrawal',
    'withdrawal_refund',
    'store_order',
    'admin_adjustment',
    'bonus'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE public.withdrawal_method AS ENUM ('esewa', 'khalti', 'bank');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE public.withdrawal_status AS ENUM ('pending', 'approved', 'paid', 'rejected', 'cancelled');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ─── Users & Devices ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  full_name text,
  phone text,
  phone_verified boolean NOT NULL DEFAULT false,
  email_verified boolean NOT NULL DEFAULT false,
  auth_provider text NOT NULL DEFAULT 'email' CHECK (auth_provider IN ('email', 'google')),
  auth_provider_id text,
  password_hash text,
  profile_image text,
  locale text NOT NULL DEFAULT 'en' CHECK (locale IN ('en', 'ne')),
  role public.user_role NOT NULL DEFAULT 'user',
  status public.account_status NOT NULL DEFAULT 'active',
  referral_code text UNIQUE,
  referred_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  kyc_status public.kyc_status NOT NULL DEFAULT 'not_submitted',
  fraud_score integer NOT NULL DEFAULT 0,
  invalid_login_count integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_logged_in_at timestamptz,
  deletion_requested_at timestamptz,
  is_deleted boolean NOT NULL DEFAULT false,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_users_referral_code ON public.users (referral_code);
CREATE INDEX IF NOT EXISTS idx_users_status ON public.users (status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_auth_provider
  ON public.users (auth_provider, auth_provider_id)
  WHERE auth_provider_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.user_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  jti text NOT NULL,
  device_id text,
  auth_type text NOT NULL CHECK (auth_type IN ('email', 'email_otp', 'google')),
  token_type text NOT NULL CHECK (token_type IN ('access_token', 'refresh_token', 'biometric_token')),
  token_grant text NOT NULL DEFAULT 'all',
  ip_address inet,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_user_tokens_jti ON public.user_tokens (jti, token_type);
CREATE INDEX IF NOT EXISTS idx_user_tokens_user ON public.user_tokens (user_id, token_type);

CREATE TABLE IF NOT EXISTS public.otp_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  verification_code text NOT NULL,
  requested_for text NOT NULL,
  device_id text,
  ip_address inet,
  failed_attempts integer NOT NULL DEFAULT 0,
  expires_by integer NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_otp_requests_email ON public.otp_requests (email, requested_for, expires_at DESC);

CREATE TABLE IF NOT EXISTS public.user_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  device_id_hash text NOT NULL,
  platform text NOT NULL CHECK (platform IN ('android', 'ios', 'web')),
  device_model text,
  app_version text,
  last_ip inet,
  is_flagged boolean NOT NULL DEFAULT false,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, device_id_hash)
);

CREATE INDEX IF NOT EXISTS idx_user_devices_hash ON public.user_devices (device_id_hash);

-- ─── Wallets & Append-Only Ledger ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.wallets (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  balance_cached bigint NOT NULL DEFAULT 0 CHECK (balance_cached >= 0),
  locked_balance bigint NOT NULL DEFAULT 0 CHECK (locked_balance >= 0),
  lifetime_earned bigint NOT NULL DEFAULT 0 CHECK (lifetime_earned >= 0),
  lifetime_withdrawn bigint NOT NULL DEFAULT 0 CHECK (lifetime_withdrawn >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.ledger_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  entry_type public.ledger_entry_type NOT NULL,
  source public.ledger_source NOT NULL,
  amount bigint NOT NULL CHECK (amount > 0),
  balance_before bigint NOT NULL,
  balance_after bigint NOT NULL,
  locked_before bigint NOT NULL DEFAULT 0,
  locked_after bigint NOT NULL DEFAULT 0,
  reference_id text,
  idempotency_key text,
  description text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ledger_user_created ON public.ledger_entries (user_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_source_created ON public.ledger_entries (source, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_user_source_idem
  ON public.ledger_entries (user_id, source, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE OR REPLACE FUNCTION public.prevent_ledger_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only and cannot be modified or deleted';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_ledger_mutation ON public.ledger_entries;
CREATE TRIGGER trg_prevent_ledger_mutation
  BEFORE UPDATE OR DELETE ON public.ledger_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_ledger_mutation();

-- ─── HTTP Idempotency Keys ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.idempotency_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  endpoint text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  status_code integer NOT NULL DEFAULT 200,
  response_body jsonb,
  is_processing boolean NOT NULL DEFAULT true,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, endpoint, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_idempotency_expires_at ON public.idempotency_keys (expires_at);

-- ─── Engagement: Check-in, Spin, Missions ───────────────────────────────────
CREATE TABLE IF NOT EXISTS public.checkin_configs (
  day_number integer PRIMARY KEY CHECK (day_number BETWEEN 1 AND 30),
  reward_coins bigint NOT NULL CHECK (reward_coins > 0),
  is_bonus boolean NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS public.checkin_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  claim_date date NOT NULL,
  streak_day integer NOT NULL,
  reward_coins bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, claim_date)
);

CREATE INDEX IF NOT EXISTS idx_checkin_user_date ON public.checkin_claims (user_id, claim_date DESC);

CREATE TABLE IF NOT EXISTS public.spin_configs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label text NOT NULL,
  reward_coins bigint NOT NULL CHECK (reward_coins >= 0),
  weight integer NOT NULL CHECK (weight > 0),
  color_hex text NOT NULL DEFAULT '#4F46E5',
  is_active boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS public.spin_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  claim_date date NOT NULL,
  segment_id uuid NOT NULL REFERENCES public.spin_configs(id) ON DELETE RESTRICT,
  reward_coins bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_spin_claims_user_date ON public.spin_claims (user_id, claim_date);

CREATE TABLE IF NOT EXISTS public.missions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  title text NOT NULL,
  title_ne text,
  description text,
  mission_type text NOT NULL CHECK (mission_type IN ('daily', 'weekly', 'one_time')),
  target_count integer NOT NULL DEFAULT 1,
  reward_coins bigint NOT NULL CHECK (reward_coins > 0),
  is_active boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  is_deleted boolean NOT NULL DEFAULT false,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.mission_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  mission_id uuid NOT NULL REFERENCES public.missions(id) ON DELETE CASCADE,
  claim_period text NOT NULL,
  reward_coins bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, mission_id, claim_period)
);

-- ─── Earning Lanes: Providers, Offers, Clicks, Postbacks ────────────────────
CREATE TABLE IF NOT EXISTS public.providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  type text NOT NULL CHECK (type IN ('offerwall', 'survey', 'video', 'ads')),
  secret_key text,
  ip_allowlist text[],
  is_enabled boolean NOT NULL DEFAULT true,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_deleted boolean NOT NULL DEFAULT false,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES public.providers(id) ON DELETE CASCADE,
  external_offer_id text NOT NULL,
  title text NOT NULL,
  description text,
  reward_coins bigint NOT NULL CHECK (reward_coins > 0),
  payout_usd numeric(10, 4),
  countries text[] NOT NULL DEFAULT ARRAY['NP']::text[],
  click_url_template text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  is_deleted boolean NOT NULL DEFAULT false,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider_id, external_offer_id)
);

CREATE TABLE IF NOT EXISTS public.offer_clicks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  offer_id uuid REFERENCES public.offers(id) ON DELETE SET NULL,
  provider_code text NOT NULL,
  ip inet,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.postback_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_code text NOT NULL,
  provider_tx_id text NOT NULL,
  user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  offer_id text,
  payout_coins bigint NOT NULL,
  raw_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  signature_valid boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'processed' CHECK (status IN ('processed', 'rejected', 'reversed', 'duplicate')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider_code, provider_tx_id)
);

CREATE INDEX IF NOT EXISTS idx_postbacks_created ON public.postback_events (created_at DESC);

-- ─── KYC, Payout Accounts & Withdrawals ─────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.kyc_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES public.users(id) ON DELETE CASCADE,
  full_name text NOT NULL,
  document_type text NOT NULL CHECK (document_type IN ('citizenship', 'license', 'passport', 'national_id')),
  document_number_masked text NOT NULL,
  front_doc_path text NOT NULL,
  back_doc_path text,
  selfie_path text,
  status public.kyc_status NOT NULL DEFAULT 'pending',
  rejection_reason text,
  reviewed_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  submitted_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_kyc_status ON public.kyc_submissions (status, submitted_at ASC);

CREATE TABLE IF NOT EXISTS public.payout_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  method public.withdrawal_method NOT NULL,
  account_label text,
  account_identifier text NOT NULL,
  bank_name text,
  branch_name text,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, method, account_identifier)
);

CREATE TABLE IF NOT EXISTS public.withdrawals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  method public.withdrawal_method NOT NULL,
  payout_account_snapshot jsonb NOT NULL,
  coins_amount bigint NOT NULL CHECK (coins_amount > 0),
  npr_amount numeric(12, 2) NOT NULL CHECK (npr_amount > 0),
  fee_coins bigint NOT NULL DEFAULT 0 CHECK (fee_coins >= 0),
  status public.withdrawal_status NOT NULL DEFAULT 'pending',
  fraud_score_snapshot integer NOT NULL DEFAULT 0,
  tx_reference text,
  rejection_reason text,
  reviewed_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_withdrawals_user_created ON public.withdrawals (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_withdrawals_status_created ON public.withdrawals (status, created_at ASC);

-- ─── Audit & Config ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL,
  action text NOT NULL,
  resource_type text NOT NULL,
  resource_id text,
  before_state jsonb,
  after_state jsonb,
  ip inet,
  request_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON public.audit_logs (created_at DESC);

CREATE TABLE IF NOT EXISTS public.app_config (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ─── Supabase Auth Sync Trigger ──────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.handle_new_auth_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ref_code text;
BEGIN
  v_ref_code := upper(substr(replace(new.id::text, '-', ''), 1, 8));

  INSERT INTO public.users (id, email, full_name, referral_code)
  VALUES (
    new.id,
    COALESCE(new.email, new.id::text || '@placeholder.local'),
    COALESCE(new.raw_user_meta_data->>'full_name', NULL),
    v_ref_code
  )
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.wallets (user_id)
  VALUES (new.id)
  ON CONFLICT (user_id) DO NOTHING;

  RETURN new;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_auth_user();

-- ─── Storage Bucket for Private KYC Documents ────────────────────────────────
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'kyc-documents',
  'kyc-documents',
  false,
  10485760,
  ARRAY['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
)
ON CONFLICT (id) DO NOTHING;

-- ─── Defense-in-Depth RLS (API uses service_role; zero anon access) ─────────
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.otp_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ledger_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.checkin_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.checkin_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.spin_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.spin_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.missions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mission_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.providers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.offer_clicks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.postback_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.kyc_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payout_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.withdrawals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_config ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon;

DROP POLICY IF EXISTS users_read_own ON public.users;
CREATE POLICY users_read_own ON public.users FOR SELECT TO authenticated USING (auth.uid() = id);

DROP POLICY IF EXISTS wallets_read_own ON public.wallets;
CREATE POLICY wallets_read_own ON public.wallets FOR SELECT TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS ledger_read_own ON public.ledger_entries;
CREATE POLICY ledger_read_own ON public.ledger_entries FOR SELECT TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS withdrawals_read_own ON public.withdrawals;
CREATE POLICY withdrawals_read_own ON public.withdrawals FOR SELECT TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS kyc_read_own ON public.kyc_submissions;
CREATE POLICY kyc_read_own ON public.kyc_submissions FOR SELECT TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS payout_accounts_read_own ON public.payout_accounts;
CREATE POLICY payout_accounts_read_own ON public.payout_accounts FOR SELECT TO authenticated USING (auth.uid() = user_id);
