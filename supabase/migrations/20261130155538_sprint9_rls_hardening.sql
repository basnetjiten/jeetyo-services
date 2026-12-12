-- Sprint 9 security audit fixes (found by the RLS probe in tests/database/11_security_audit.test.sql):
-- 1. app_config was readable in full by any signed-in user, exposing fraud_config weights/thresholds,
--    ops thresholds and referral economics. Clients may now read only display-safe keys.
-- 2. users: a signed-in user could read their own password_hash, review flags and fraud score.
--    Column-level grant limits authenticated to profile columns; the profiles view keeps its
--    shape but returns NULL for internal risk fields.
ALTER POLICY app_config_read_authenticated ON public.app_config
  USING (key IN ('economy', 'legal', 'spin_rules', 'withdrawal_config'));

REVOKE SELECT ON public.users FROM authenticated;
GRANT SELECT (id, email, full_name, phone, phone_verified, email_verified, auth_provider, profile_image,
  locale, role, status, referral_code, referred_by, kyc_status, last_logged_in_at, deletion_requested_at,
  is_deleted, deleted_at, created_at, updated_at) ON public.users TO authenticated;

CREATE OR REPLACE VIEW public.profiles
WITH (security_invoker = true) AS
SELECT
  id, email, full_name, phone, phone_verified, email_verified, auth_provider, profile_image, locale,
  role, status, referral_code, referred_by, kyc_status,
  NULL::integer AS fraud_score,
  last_logged_in_at, deletion_requested_at, is_deleted, deleted_at, created_at, updated_at,
  NULL::boolean AS needs_review,
  NULL::text AS review_reason,
  NULL::bigint AS negative_adjustment_coins
FROM public.users;
