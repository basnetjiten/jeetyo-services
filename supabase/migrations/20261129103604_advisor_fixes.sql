-- 20261129103604_advisor_fixes.sql
-- Fixes from Supabase security/performance advisors after Sprints 3-5.

-- Security: rls_auto_enable() (created outside migrations) is SECURITY DEFINER and was
-- callable by anon/authenticated via /rest/v1/rpc. It is an internal helper only.
DO $$ BEGIN
  IF to_regprocedure('public.rls_auto_enable()') IS NOT NULL THEN
    REVOKE EXECUTE ON FUNCTION public.rls_auto_enable() FROM PUBLIC, anon, authenticated;
  END IF;
END $$;

-- Performance: cover foreign keys used on hot paths
CREATE INDEX IF NOT EXISTS idx_offer_clicks_offer_id ON public.offer_clicks (offer_id);
CREATE INDEX IF NOT EXISTS idx_offer_clicks_postback_event_id ON public.offer_clicks (postback_event_id);
CREATE INDEX IF NOT EXISTS idx_referral_commissions_referred_id ON public.referral_commissions (referred_id);
CREATE INDEX IF NOT EXISTS idx_users_referred_by ON public.users (referred_by);
CREATE INDEX IF NOT EXISTS idx_postback_events_user_id ON public.postback_events (user_id);
