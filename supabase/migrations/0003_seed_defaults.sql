-- 0003_seed_defaults.sql
-- Default economy rules, check-in ladder, spin wheel segments, starter missions, and stub providers.

INSERT INTO public.app_config (key, value) VALUES
  ('coin_rate', '{"coins_per_npr": 100, "currency": "NPR"}'::jsonb),
  ('withdrawal_rules', '{"min_coins": 5000, "require_kyc": true, "methods": ["esewa", "khalti", "bank"]}'::jsonb),
  ('spin_rules', '{"daily_limit": 5}'::jsonb),
  ('referral_rules', '{"signup_bonus_coins": 250, "commission_bps": 1000}'::jsonb)
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.checkin_configs (day_number, reward_coins, is_bonus) VALUES
  (1, 50, false),
  (2, 75, false),
  (3, 100, false),
  (4, 125, false),
  (5, 150, false),
  (6, 200, false),
  (7, 500, true)
ON CONFLICT (day_number) DO NOTHING;

INSERT INTO public.spin_configs (label, reward_coins, weight, color_hex, sort_order)
SELECT v.label, v.reward_coins, v.weight, v.color_hex, v.sort_order
FROM (
  VALUES
    ('10 Coins', 10::bigint, 40, '#64748B', 1),
    ('25 Coins', 25::bigint, 28, '#2563EB', 2),
    ('50 Coins', 50::bigint, 18, '#059669', 3),
    ('100 Coins', 100::bigint, 9, '#D97706', 4),
    ('250 Coins', 250::bigint, 3, '#DC2626', 5),
    ('Try Again', 0::bigint, 2, '#475569', 6)
) AS v(label, reward_coins, weight, color_hex, sort_order)
WHERE NOT EXISTS (SELECT 1 FROM public.spin_configs LIMIT 1);

INSERT INTO public.missions (code, title, title_ne, description, mission_type, target_count, reward_coins, sort_order) VALUES
  ('daily_checkin', 'Complete Daily Check-in', 'दैनिक चेक-इन पूरा गर्नुहोस्', 'Claim your daily check-in reward.', 'daily', 1, 25, 1),
  ('daily_spin', 'Spin the Reward Wheel', 'रिवार्ड ह्वील घुमाउनुहोस्', 'Use at least one spin today.', 'daily', 1, 25, 2),
  ('complete_kyc', 'Verify Your Identity (KYC)', 'आफ्नो केवाईसी प्रमाणित गर्नुहोस्', 'Submit KYC documents to unlock withdrawals.', 'one_time', 1, 500, 3)
ON CONFLICT (code) DO NOTHING;

INSERT INTO public.providers (code, name, type, secret_key, is_enabled, config) VALUES
  ('cpx', 'CPX Research', 'survey', 'replace-with-cpx-secret', true, '{"currency_name": "Coins"}'::jsonb),
  ('timewall', 'TimeWall', 'offerwall', 'replace-with-timewall-secret', true, '{}'::jsonb),
  ('monlix', 'Monlix', 'offerwall', 'replace-with-monlix-secret', true, '{}'::jsonb),
  ('admob_ssv', 'Google AdMob SSV', 'ads', NULL, true, '{}'::jsonb)
ON CONFLICT (code) DO NOTHING;
