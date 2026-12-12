-- supabase/seed.sql — DEV / LOCAL ONLY
-- Runs on `supabase db reset` (local). Never applied by `supabase db push`, so
-- Jeetyo Prod gets no mock data. Mock providers are disabled with stub secrets.

-- ─── 9. Seed Mock Providers and Offers ──────────────────────────────────────────
-- Providers (disabled by default for safe testing)
INSERT INTO public.providers (code, name, type, secret_key, ip_allowlist, is_enabled, config) VALUES
  ('cpx', 'CPX Research', 'survey', 'test-secret-cpx', ARRAY['127.0.0.1'], false, '{"rev_share_bps": 3000}'::jsonb),
  ('timewall', 'Timewall', 'offerwall', 'test-secret-timewall', ARRAY['127.0.0.1'], false, '{"rev_share_bps": 2500}'::jsonb),
  ('monlix', 'Monlix', 'offerwall', 'test-secret-monlix', ARRAY['127.0.0.1'], false, '{"rev_share_bps": 2800}'::jsonb),
  ('pubscale', 'PubScale', 'offerwall', 'test-secret-pubscale', ARRAY['127.0.0.1'], false, '{"rev_share_bps": 2200}'::jsonb)
ON CONFLICT (code) DO UPDATE SET
  name = EXCLUDED.name,
  type = EXCLUDED.type,
  secret_key = EXCLUDED.secret_key,
  ip_allowlist = EXCLUDED.ip_allowlist,
  is_enabled = EXCLUDED.is_enabled,
  config = EXCLUDED.config;

-- Offers (20 offers across providers)
DO $$
DECLARE
  v_cpx_id uuid;
  v_timewall_id uuid;
  v_monlix_id uuid;
  v_pubscale_id uuid;
BEGIN
  SELECT id INTO v_cpx_id FROM public.providers WHERE code = 'cpx';
  SELECT id INTO v_timewall_id FROM public.providers WHERE code = 'timewall';
  SELECT id INTO v_monlix_id FROM public.providers WHERE code = 'monlix';
  SELECT id INTO v_pubscale_id FROM public.providers WHERE code = 'pubscale';

  -- CPX Research - Survey offers
  INSERT INTO public.offers (provider_id, external_offer_id, title, description, reward_coins, payout_coins, payout_usd, type, geo_targeting, device_targeting, click_url_template, icon_url, categories, sort_order, is_active) VALUES
    (v_cpx_id, 'cpx_survey_1', 'Quick Survey - 5 min', 'Short survey about mobile apps', 100, 100, 0.50, 'survey', ARRAY['NP'], ARRAY['android','ios'], 'https://offers.cpxresearch.com/survey/{{offer_id}}?user_id={{user_id}}&click_id={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/cpx.png', ARRAY['survey'], 1, true),
    (v_cpx_id, 'cpx_survey_2', 'Gaming Preferences Survey', 'Tell us about your gaming habits', 200, 200, 1.00, 'survey', ARRAY['NP'], ARRAY['android','ios'], 'https://offers.cpxresearch.com/survey/{{offer_id}}?user_id={{user_id}}&click_id={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/cpx.png', ARRAY['survey'], 2, true),
    (v_cpx_id, 'cpx_survey_3', 'Shopping Habits Survey', 'Quick 3-min survey about online shopping', 150, 150, 0.75, 'survey', ARRAY['NP'], ARRAY['android','ios','web'], 'https://offers.cpxresearch.com/survey/{{offer_id}}?user_id={{user_id}}&click_id={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/cpx.png', ARRAY['survey'], 3, true),
    (v_cpx_id, 'cpx_survey_4', 'Tech Product Feedback', 'Feedback on new tech products', 300, 300, 1.50, 'survey', ARRAY['NP'], ARRAY['android','ios','web'], 'https://offers.cpxresearch.com/survey/{{offer_id}}?user_id={{user_id}}&click_id={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/cpx.png', ARRAY['survey'], 4, true),
    (v_cpx_id, 'cpx_survey_5', 'Entertainment Preferences', 'What do you watch and listen to?', 120, 120, 0.60, 'survey', ARRAY['NP'], ARRAY['android','ios'], 'https://offers.cpxresearch.com/survey/{{offer_id}}?user_id={{user_id}}&click_id={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/cpx.png', ARRAY['survey'], 5, true)
  ON CONFLICT (provider_id, external_offer_id) DO NOTHING;

  -- Timewall - Offerwall (CPI/CPE)
  INSERT INTO public.offers (provider_id, external_offer_id, title, description, reward_coins, payout_coins, payout_usd, type, geo_targeting, device_targeting, click_url_template, icon_url, categories, sort_order, is_active) VALUES
    (v_timewall_id, 'tw_game_1', 'Install & Play Game - Level 5', 'Reach level 5 in this strategy game', 500, 500, 2.50, 'cpi', ARRAY['NP'], ARRAY['android','ios'], 'https://timewall.io/offer/{{offer_id}}?uid={{user_id}}&cid={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/timewall.png', ARRAY['game','strategy'], 1, true),
    (v_timewall_id, 'tw_game_2', 'Casual Puzzle Game - Complete 10 Levels', 'Finish 10 levels in this puzzle game', 300, 300, 1.50, 'cpe', ARRAY['NP'], ARRAY['android','ios'], 'https://timewall.io/offer/{{offer_id}}?uid={{user_id}}&cid={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/timewall.png', ARRAY['game','puzzle'], 2, true),
    (v_timewall_id, 'tw_app_1', 'Sign Up for Finance App', 'Create account and verify email', 400, 400, 2.00, 'cpl', ARRAY['NP'], ARRAY['android','ios','web'], 'https://timewall.io/offer/{{offer_id}}?uid={{user_id}}&cid={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/timewall.png', ARRAY['finance','app'], 3, true),
    (v_timewall_id, 'tw_game_3', 'RPG Game - Reach Level 10', 'Play this RPG and reach level 10', 800, 800, 4.00, 'cpi', ARRAY['NP'], ARRAY['android','ios'], 'https://timewall.io/offer/{{offer_id}}?uid={{user_id}}&cid={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/timewall.png', ARRAY['game','rpg'], 4, true),
    (v_timewall_id, 'tw_shopping_1', 'E-commerce App - First Purchase', 'Install app and make first purchase', 600, 600, 3.00, 'cpa', ARRAY['NP'], ARRAY['android','ios','web'], 'https://timewall.io/offer/{{offer_id}}?uid={{user_id}}&cid={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/timewall.png', ARRAY['shopping','app'], 5, true)
  ON CONFLICT (provider_id, external_offer_id) DO NOTHING;

  -- Monlix - Offerwall (Mix)
  INSERT INTO public.offers (provider_id, external_offer_id, title, description, reward_coins, payout_coins, payout_usd, type, geo_targeting, device_targeting, click_url_template, icon_url, categories, sort_order, is_active) VALUES
    (v_monlix_id, 'monlix_game_1', 'Action Game - Complete Tutorial', 'Finish the tutorial in this action game', 250, 250, 1.25, 'cpe', ARRAY['NP'], ARRAY['android','ios'], 'https://monlix.com/track/{{offer_id}}?user={{user_id}}&click={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/monlix.png', ARRAY['game','action'], 1, true),
    (v_monlix_id, 'monlix_survey_1', 'Consumer Survey - 10 min', 'Detailed survey about consumer preferences', 350, 350, 1.75, 'survey', ARRAY['NP'], ARRAY['android','ios','web'], 'https://monlix.com/track/{{offer_id}}?user={{user_id}}&click={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/monlix.png', ARRAY['survey'], 2, true),
    (v_monlix_id, 'monlix_video_1', 'Watch Video Ad - 30 sec', 'Watch a short video advertisement', 50, 50, 0.25, 'video', ARRAY['NP'], ARRAY['android','ios','web'], 'https://monlix.com/track/{{offer_id}}?user={{user_id}}&click={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/monlix.png', ARRAY['video','ads'], 3, true),
    (v_monlix_id, 'monlix_game_2', 'Card Game - Play 5 Matches', 'Play 5 matches in this card game', 180, 180, 0.90, 'cpe', ARRAY['NP'], ARRAY['android','ios'], 'https://monlix.com/track/{{offer_id}}?user={{user_id}}&click={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/monlix.png', ARRAY['game','card'], 4, true),
    (v_monlix_id, 'monlix_app_1', 'Productivity App - Create 3 Tasks', 'Install and create 3 tasks', 220, 220, 1.10, 'cpi', ARRAY['NP'], ARRAY['android','ios','web'], 'https://monlix.com/track/{{offer_id}}?user={{user_id}}&click={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/monlix.png', ARRAY['productivity','app'], 5, true)
  ON CONFLICT (provider_id, external_offer_id) DO NOTHING;

  -- PubScale - Offerwall (CPI/Video)
  INSERT INTO public.offers (provider_id, external_offer_id, title, description, reward_coins, payout_coins, payout_usd, type, geo_targeting, device_targeting, click_url_template, icon_url, categories, sort_order, is_active) VALUES
    (v_pubscale_id, 'ps_game_1', 'Strategy Game - Build Base', 'Build your base to level 3', 450, 450, 2.25, 'cpi', ARRAY['NP'], ARRAY['android','ios'], 'https://pubscale.com/o/{{offer_id}}?uid={{user_id}}&clk={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/pubscale.png', ARRAY['game','strategy'], 1, true),
    (v_pubscale_id, 'ps_video_1', 'Rewarded Video - 15 sec', 'Watch a short video to earn coins', 30, 30, 0.15, 'video', ARRAY['NP'], ARRAY['android','ios','web'], 'https://pubscale.com/o/{{offer_id}}?uid={{user_id}}&clk={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/pubscale.png', ARRAY['video','ads'], 2, true),
    (v_pubscale_id, 'ps_game_2', 'Racing Game - Complete 3 Races', 'Finish 3 races in this racing game', 380, 380, 1.90, 'cpe', ARRAY['NP'], ARRAY['android','ios'], 'https://pubscale.com/o/{{offer_id}}?uid={{user_id}}&clk={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/pubscale.png', ARRAY['game','racing'], 3, true),
    (v_pubscale_id, 'ps_survey_1', 'Quick Poll - 2 min', 'Answer a quick 2-minute poll', 80, 80, 0.40, 'survey', ARRAY['NP'], ARRAY['android','ios','web'], 'https://pubscale.com/o/{{offer_id}}?uid={{user_id}}&clk={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/pubscale.png', ARRAY['survey'], 4, true),
    (v_pubscale_id, 'ps_video_2', 'Interstitial Video - 30 sec', 'Watch full-screen video ad', 60, 60, 0.30, 'video', ARRAY['NP'], ARRAY['android','ios','web'], 'https://pubscale.com/o/{{offer_id}}?uid={{user_id}}&clk={{click_id}}&gaid={{gaid}}', 'https://cdn.example.com/icons/pubscale.png', ARRAY['video','ads'], 5, true)
  ON CONFLICT (provider_id, external_offer_id) DO NOTHING;
END;
$$;

