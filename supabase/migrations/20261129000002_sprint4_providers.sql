-- 20261129000002_sprint4_providers.sql (was 0004_providers.sql; renumbered to sort after applied sprint1/2 migrations)
-- Sprint 4: Provider Registry + Offer Feed + Click Tracking + Postback Integration

-- ─── 1. New Enums ───────────────────────────────────────────────────────────────
DO $$ BEGIN
  CREATE TYPE public.offer_type_enum AS ENUM (
    'cpi', 'cpe', 'cpl', 'cpa', 'survey', 'video'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE public.click_status_enum AS ENUM (
    'clicked', 'started', 'converted', 'rejected', 'reversed'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ─── 2. Enhanced providers table ────────────────────────────────────────────────
-- Add rev_share_bps to providers.config JSONB (already supported via JSONB)
-- No schema changes needed for providers, config handles rev_share_bps

-- ─── 3. Enhanced offers table ───────────────────────────────────────────────────
-- Add new columns to existing offers table
ALTER TABLE public.offers
  ADD COLUMN IF NOT EXISTS type public.offer_type_enum,
  ADD COLUMN IF NOT EXISTS payout_coins bigint,
  ADD COLUMN IF NOT EXISTS payout_usd numeric(10,4),
  ADD COLUMN IF NOT EXISTS geo_targeting text[] DEFAULT ARRAY['NP']::text[],
  ADD COLUMN IF NOT EXISTS device_targeting text[],
  ADD COLUMN IF NOT EXISTS icon_url text,
  ADD COLUMN IF NOT EXISTS categories text[],
  ADD COLUMN IF NOT EXISTS sort_order integer DEFAULT 0;

-- Migrate existing data: reward_coins -> payout_coins, countries -> geo_targeting
UPDATE public.offers
SET payout_coins = reward_coins,
    type = CASE
      WHEN providers.type = 'survey' THEN 'survey'::public.offer_type_enum
      WHEN providers.type = 'video' THEN 'video'::public.offer_type_enum
      WHEN providers.type = 'ads' THEN 'video'::public.offer_type_enum
      ELSE 'cpi'::public.offer_type_enum
    END
FROM public.providers
WHERE offers.provider_id = providers.id
  AND offers.payout_coins IS NULL;

-- Make payout_coins NOT NULL after migration
ALTER TABLE public.offers ALTER COLUMN payout_coins SET NOT NULL;
ALTER TABLE public.offers ADD CONSTRAINT offers_payout_coins_positive CHECK (payout_coins > 0);

-- Ensure unique constraint on (provider_id, external_offer_id) exists
-- (already exists from 0001_initial_schema.sql)

-- Indexes for filtering
CREATE INDEX IF NOT EXISTS idx_offers_provider_type ON public.offers (provider_id, type);
CREATE INDEX IF NOT EXISTS idx_offers_geo_active ON public.offers (geo_targeting, is_active, is_deleted);
CREATE INDEX IF NOT EXISTS idx_offers_sort_order ON public.offers (sort_order, payout_coins DESC);

-- ─── 4. Enhanced offer_clicks table ─────────────────────────────────────────────
ALTER TABLE public.offer_clicks
  ADD COLUMN IF NOT EXISTS click_id text UNIQUE,
  ADD COLUMN IF NOT EXISTS status public.click_status_enum DEFAULT 'clicked',
  ADD COLUMN IF NOT EXISTS tracking_url text,
  ADD COLUMN IF NOT EXISTS converted_at timestamptz,
  ADD COLUMN IF NOT EXISTS postback_event_id uuid REFERENCES public.postback_events(id);

-- Generate click_id for existing rows
UPDATE public.offer_clicks
SET click_id = gen_random_uuid()::text
WHERE click_id IS NULL;

-- Make click_id NOT NULL after migration
ALTER TABLE public.offer_clicks ALTER COLUMN click_id SET NOT NULL;

-- Indexes
CREATE INDEX IF NOT EXISTS idx_offer_clicks_click_id ON public.offer_clicks (click_id);
CREATE INDEX IF NOT EXISTS idx_offer_clicks_status ON public.offer_clicks (status);
CREATE INDEX IF NOT EXISTS idx_offer_clicks_user_provider_offer ON public.offer_clicks (user_id, provider_code, offer_id);

-- ─── 5. New provider_stats_daily table ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.provider_stats_daily (
  provider_id uuid NOT NULL REFERENCES public.providers(id) ON DELETE CASCADE,
  date date NOT NULL,
  impressions bigint NOT NULL DEFAULT 0,
  clicks bigint NOT NULL DEFAULT 0,
  conversions bigint NOT NULL DEFAULT 0,
  revenue_usd numeric(12,4) NOT NULL DEFAULT 0,
  coins_paid bigint NOT NULL DEFAULT 0,
  margin_usd numeric(12,4) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_id, date)
);

CREATE INDEX IF NOT EXISTS idx_provider_stats_date ON public.provider_stats_daily (date DESC);

-- ─── 6. RPC: Update offer_clicks status and link to postback ────────────────────
-- Match order: p_click_id (echoed back by provider) → offer (our uuid, or provider's
-- external_offer_id) + most recent open click for user/provider.
CREATE OR REPLACE FUNCTION public.rpc_link_postback_to_click(
  p_user_id uuid,
  p_provider_code text,
  p_offer_id text,
  p_postback_event_id uuid,
  p_payout_coins bigint,
  p_payout_usd numeric(10,4) DEFAULT NULL,
  p_click_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_click public.offer_clicks%ROWTYPE;
  v_provider public.providers%ROWTYPE;
  v_offer public.offers%ROWTYPE;
  v_offer_found boolean := false;
  v_rev_share_bps integer := 0;
  v_revenue_usd numeric(12,4);
  v_margin_usd numeric(12,4);
  v_today date := (now() AT TIME ZONE 'Asia/Kathmandu')::date;
BEGIN
  SELECT * INTO v_provider FROM public.providers WHERE code = p_provider_code;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('linked', false, 'reason', 'unknown_provider');
  END IF;

  -- Resolve offer: our uuid first, then provider's external id
  IF p_offer_id IS NOT NULL THEN
    IF p_offer_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      SELECT * INTO v_offer FROM public.offers WHERE id = p_offer_id::uuid AND provider_id = v_provider.id;
      v_offer_found := FOUND;
    END IF;
    IF NOT v_offer_found THEN
      SELECT * INTO v_offer FROM public.offers
      WHERE provider_id = v_provider.id AND external_offer_id = p_offer_id;
      v_offer_found := FOUND;
    END IF;
  END IF;

  IF p_click_id IS NOT NULL THEN
    SELECT * INTO v_click FROM public.offer_clicks
    WHERE click_id = p_click_id AND user_id = p_user_id
      AND status IN ('clicked', 'started')
    FOR UPDATE;
  END IF;

  IF v_click.id IS NULL AND v_offer_found THEN
    SELECT * INTO v_click FROM public.offer_clicks
    WHERE user_id = p_user_id
      AND provider_code = p_provider_code
      AND offer_id = v_offer.id
      AND status IN ('clicked', 'started')
    ORDER BY created_at DESC
    LIMIT 1
    FOR UPDATE;
  END IF;

  IF v_click.id IS NULL THEN
    RETURN jsonb_build_object('linked', false, 'reason', 'no_matching_click');
  END IF;

  IF NOT v_offer_found AND v_click.offer_id IS NOT NULL THEN
    SELECT * INTO v_offer FROM public.offers WHERE id = v_click.offer_id;
    v_offer_found := FOUND;
  END IF;

  IF v_provider.config ? 'rev_share_bps' THEN
    v_rev_share_bps := (v_provider.config->>'rev_share_bps')::integer;
  END IF;

  v_revenue_usd := COALESCE(p_payout_usd, CASE WHEN v_offer_found THEN v_offer.payout_usd END, 0);
  -- Margin = revenue - (revenue * rev_share / 10000)
  v_margin_usd := v_revenue_usd * (10000 - v_rev_share_bps) / 10000;

  UPDATE public.offer_clicks
  SET status = 'converted',
      converted_at = now(),
      postback_event_id = p_postback_event_id
  WHERE id = v_click.id;

  INSERT INTO public.provider_stats_daily (provider_id, date, clicks, conversions, revenue_usd, coins_paid, margin_usd)
  VALUES (v_provider.id, v_today, 0, 1, v_revenue_usd, p_payout_coins, v_margin_usd)
  ON CONFLICT (provider_id, date) DO UPDATE SET
    conversions = provider_stats_daily.conversions + 1,
    revenue_usd = provider_stats_daily.revenue_usd + EXCLUDED.revenue_usd,
    coins_paid = provider_stats_daily.coins_paid + EXCLUDED.coins_paid,
    margin_usd = provider_stats_daily.margin_usd + EXCLUDED.margin_usd,
    updated_at = now();

  RETURN jsonb_build_object(
    'linked', true,
    'click_id', v_click.click_id,
    'revenue_usd', v_revenue_usd,
    'margin_usd', v_margin_usd
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_link_postback_to_click(uuid, text, text, uuid, bigint, numeric, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_link_postback_to_click(uuid, text, text, uuid, bigint, numeric, text) TO service_role;

-- ─── 7. RPC: Increment click count for provider stats ───────────────────────────
CREATE OR REPLACE FUNCTION public.rpc_increment_provider_click(
  p_provider_id uuid,
  p_click_count int DEFAULT 1
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Kathmandu')::date;
BEGIN
  INSERT INTO public.provider_stats_daily (provider_id, date, clicks)
  VALUES (p_provider_id, v_today, p_click_count)
  ON CONFLICT (provider_id, date) DO UPDATE SET
    clicks = provider_stats_daily.clicks + p_click_count,
    updated_at = now();
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_increment_provider_click(uuid, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_increment_provider_click(uuid, int) TO service_role;

-- ─── 8. App Config: ad_config for rewarded video settings ──────────────────────
INSERT INTO public.app_config (key, value)
VALUES (
  'ad_config',
  jsonb_build_object(
    'rewarded_coins', 5,
    'per_hour', 10,
    'per_day', 50,
    'interstitial_every_n_games', 3,
    'banner_enabled', false
  )
)
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

-- ─── 9. Mock providers/offers ───────────────────────────────────────────────────
-- Moved to supabase/seed.sql (dev/local only) so production starts with no mock data.
-- Already applied on Jeetyo Dev before the move.

-- ─── 10. RLS Policies for New Tables ────────────────────────────────────────────
ALTER TABLE public.provider_stats_daily ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.provider_stats_daily FROM anon;

DROP POLICY IF EXISTS provider_stats_daily_admin ON public.provider_stats_daily;
-- Admin access only (service_role bypasses RLS)
CREATE POLICY provider_stats_daily_admin ON public.provider_stats_daily
  FOR ALL TO service_role USING (true) WITH CHECK (true);

-- ─── 11. Grant Execute on New RPCs ────────────────────────────────────────────--
-- Already granted in function definitions above