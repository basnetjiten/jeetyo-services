-- Ads & tracking permission, asked once per account after sign-in / sign-up
-- (the app's "Ads & privacy" page, before the dashboard).
--
-- * ads_personalization: may the ad networks (Google AdMob and its mediation
--   partners: Unity Ads, ironSource LevelPlay, AppLovin, Meta, Liftoff) show
--   personalised ads. Denied = non-personalised ads only.
-- * tracking: the app-tracking answer. On iOS it is the App Tracking
--   Transparency result; Android has no system prompt, so it is the in-app choice.
-- user_ad_consents holds the current choice; user_ad_consent_events keeps every
-- change (append-only) as the consent record.

CREATE TABLE IF NOT EXISTS public.user_ad_consents (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  ads_personalization text NOT NULL CHECK (ads_personalization IN ('allowed', 'denied')),
  tracking text NOT NULL CHECK (tracking IN ('allowed', 'denied', 'restricted', 'not_determined')),
  consent_version int NOT NULL DEFAULT 1 CHECK (consent_version > 0),
  platform text NOT NULL DEFAULT 'other' CHECK (platform IN ('android', 'ios', 'other')),
  app_version text,
  decided_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.user_ad_consents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_ad_consents FROM anon, authenticated;

CREATE TABLE IF NOT EXISTS public.user_ad_consent_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  ads_personalization text NOT NULL CHECK (ads_personalization IN ('allowed', 'denied')),
  tracking text NOT NULL CHECK (tracking IN ('allowed', 'denied', 'restricted', 'not_determined')),
  consent_version int NOT NULL,
  platform text NOT NULL,
  app_version text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_user_ad_consent_events_user ON public.user_ad_consent_events (user_id, created_at DESC);
ALTER TABLE public.user_ad_consent_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_ad_consent_events FROM anon, authenticated;

-- Saves the choice and logs it, atomically. Returns the current row.
CREATE OR REPLACE FUNCTION public.rpc_ad_consent_save(
  p_user_id uuid,
  p_ads_personalization text,
  p_tracking text,
  p_consent_version int,
  p_platform text,
  p_app_version text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.user_ad_consents%ROWTYPE;
BEGIN
  PERFORM public.assert_user_active(p_user_id);
  INSERT INTO public.user_ad_consents AS c
    (user_id, ads_personalization, tracking, consent_version, platform, app_version, decided_at, updated_at)
  VALUES (p_user_id, p_ads_personalization, p_tracking, p_consent_version, p_platform, p_app_version, now(), now())
  ON CONFLICT (user_id) DO UPDATE
    SET ads_personalization = EXCLUDED.ads_personalization,
        tracking = EXCLUDED.tracking,
        consent_version = EXCLUDED.consent_version,
        platform = EXCLUDED.platform,
        app_version = EXCLUDED.app_version,
        decided_at = now(),
        updated_at = now()
  RETURNING * INTO v_row;

  INSERT INTO public.user_ad_consent_events (user_id, ads_personalization, tracking, consent_version, platform, app_version)
  VALUES (p_user_id, p_ads_personalization, p_tracking, p_consent_version, p_platform, p_app_version);

  RETURN to_jsonb(v_row);
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_ad_consent_save(uuid, text, text, int, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_ad_consent_save(uuid, text, text, int, text, text) TO service_role;
