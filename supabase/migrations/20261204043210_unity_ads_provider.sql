-- Unity Ads rewarded video: S2S redeem callbacks → /functions/v1/unity-ads-callback
--
-- The provider starts DISABLED with no secret. To go live (MANUAL_SETUP.md → Unity Ads):
--   UPDATE public.providers SET secret_key = '<secret from Unity support>' WHERE code = 'unity';
--   UPDATE public.providers SET is_enabled = true WHERE code = 'unity';
-- (the providers_secret_to_vault trigger moves the secret into Vault and nulls the column)
--
-- Coins per view come from app_config.ad_config.rewarded_coins unless config.reward_coins is set.
-- Limits are app_config.ad_reward_rules, shared with every rewarded-ad network.

INSERT INTO public.providers (code, name, type, secret_key, is_enabled, config)
VALUES ('unity', 'Unity Ads', 'ads', NULL, false, '{"s2s": "unity_redeem_v1"}'::jsonb)
ON CONFLICT (code) DO NOTHING;

-- Failed Unity callbacks can be parked in the DLQ and replayed by apps/cron.
ALTER TABLE public.postback_dead_letters
  DROP CONSTRAINT IF EXISTS postback_dead_letters_function_name_check;
ALTER TABLE public.postback_dead_letters
  ADD CONSTRAINT postback_dead_letters_function_name_check
  CHECK (function_name IN ('postback', 'ad-reward-callback', 'video-reward-callback', 'unity-ads-callback'));
