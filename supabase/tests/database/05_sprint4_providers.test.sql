-- 05_sprint4_providers.test.sql
-- Sprint 4: schema, safe mock seed, geo targeting data, postback → click conversion
-- linkage (by provider external offer id and by echoed click_id), provider_stats_daily.

BEGIN;
SELECT extensions.plan(14);

INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES ('00000000-0000-0000-0000-000000000000', '45000000-0000-0000-0000-000000000001',
  'authenticated', 'authenticated', 's4_clicker@jeetyo.test',
  extensions.crypt('Password123!', extensions.gen_salt('bf')), now(),
  '{"provider":"email","providers":["email"]}'::jsonb, '{"full_name":"Click Er"}'::jsonb, now(), now());

-- ── Schema & seed ────────────────────────────────────────────────────────────
SELECT extensions.has_table('public', 'provider_stats_daily', 'provider_stats_daily exists');
SELECT extensions.col_is_unique('public', 'offer_clicks', 'click_id', 'offer_clicks.click_id is unique');
SELECT extensions.ok(
  'started' = ANY (enum_range(NULL::public.click_status_enum)::text[]),
  'click_status_enum includes started'
);
SELECT extensions.is(
  (SELECT count(*)::int FROM public.offers o JOIN public.providers p ON p.id = o.provider_id
   WHERE p.code IN ('cpx', 'timewall', 'monlix', 'pubscale')),
  20,
  '20 mock offers seeded across cpx/timewall/monlix/pubscale'
);
SELECT extensions.ok(
  NOT EXISTS (SELECT 1 FROM public.providers WHERE code IN ('cpx', 'timewall', 'monlix', 'pubscale') AND is_enabled),
  'mock providers are disabled (safe)'
);
SELECT extensions.ok(
  (SELECT bool_and(geo_targeting @> ARRAY['NP']) FROM public.offers),
  'seeded offers target NP'
);
SELECT extensions.is(
  (SELECT value->>'rewarded_coins' FROM public.app_config WHERE key = 'ad_config'),
  '5',
  'ad_config seeded'
);

-- ── Conversion linkage by provider external offer id ─────────────────────────
INSERT INTO public.offer_clicks (user_id, offer_id, provider_code, click_id, status, tracking_url)
SELECT '45000000-0000-0000-0000-000000000001', o.id, 'cpx', 'test-click-1', 'clicked', 'https://example.test'
FROM public.offers o WHERE o.external_offer_id = 'cpx_survey_1';

INSERT INTO public.postback_events (id, provider_code, provider_tx_id, user_id, offer_id, payout_coins, status)
VALUES ('45000000-0000-0000-0000-0000000000e1', 'cpx', 'tx-s4-1', '45000000-0000-0000-0000-000000000001',
        'cpx_survey_1', 100, 'credited');

SELECT extensions.is(
  (public.rpc_link_postback_to_click('45000000-0000-0000-0000-000000000001', 'cpx', 'cpx_survey_1',
     '45000000-0000-0000-0000-0000000000e1', 100)->>'linked')::boolean,
  true,
  'postback links to click via provider external_offer_id'
);
SELECT extensions.results_eq(
  $$SELECT status::text, postback_event_id FROM public.offer_clicks WHERE click_id = 'test-click-1'$$,
  $$VALUES ('converted'::text, '45000000-0000-0000-0000-0000000000e1'::uuid)$$,
  'click marked converted and linked to postback_event'
);
SELECT extensions.results_eq(
  $$SELECT s.conversions, s.coins_paid, s.revenue_usd, s.margin_usd
    FROM public.provider_stats_daily s JOIN public.providers p ON p.id = s.provider_id
    WHERE p.code = 'cpx' AND s.date = (now() AT TIME ZONE 'Asia/Kathmandu')::date$$,
  $$VALUES (1::bigint, 100::bigint, 0.5000::numeric(12,4), 0.3500::numeric(12,4))$$,
  'provider_stats_daily: 1 conversion, revenue from payout_usd, margin after 30% rev share'
);

-- Already converted click is not linked twice
SELECT extensions.is(
  public.rpc_link_postback_to_click('45000000-0000-0000-0000-000000000001', 'cpx', 'cpx_survey_1',
     '45000000-0000-0000-0000-0000000000e1', 100)->>'reason',
  'no_matching_click',
  'converted click cannot be linked again'
);

-- ── Conversion linkage by echoed click_id (no offer id) ──────────────────────
INSERT INTO public.offer_clicks (user_id, offer_id, provider_code, click_id, status)
SELECT '45000000-0000-0000-0000-000000000001', o.id, 'timewall', 'test-click-2', 'started'
FROM public.offers o WHERE o.external_offer_id = 'tw_game_1';
INSERT INTO public.postback_events (id, provider_code, provider_tx_id, user_id, payout_coins, status)
VALUES ('45000000-0000-0000-0000-0000000000e2', 'timewall', 'tx-s4-2', '45000000-0000-0000-0000-000000000001', 500, 'credited');

SELECT extensions.is(
  (public.rpc_link_postback_to_click('45000000-0000-0000-0000-000000000001', 'timewall', NULL,
     '45000000-0000-0000-0000-0000000000e2', 500, NULL, 'test-click-2')->>'linked')::boolean,
  true,
  'postback links via echoed click_id; started clicks are linkable'
);

SELECT extensions.is(
  public.rpc_link_postback_to_click('45000000-0000-0000-0000-000000000001', 'nope', 'x',
     '45000000-0000-0000-0000-0000000000e2', 1)->>'reason',
  'unknown_provider',
  'unknown provider is reported, not raised'
);

SELECT extensions.ok(
  NOT has_function_privilege('authenticated',
    'public.rpc_link_postback_to_click(uuid, text, text, uuid, bigint, numeric, text)', 'EXECUTE'),
  'authenticated cannot call rpc_link_postback_to_click'
);

SELECT * FROM extensions.finish();
ROLLBACK;
