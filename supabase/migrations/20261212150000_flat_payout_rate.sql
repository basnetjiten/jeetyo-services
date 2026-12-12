-- Flat payout rate: 100 coins = 1 unit of every payout currency (Rs 1, $1, ₹1).
-- Withdrawals are requests reviewed in the CMS; rates stay tunable in app_config.coin_rate.currencies.
-- USD/INR tiers mirror the NPR tiers (same coins and bonuses): 5,000 / 10,000 / 25,000 / 50,000 coins.

UPDATE public.app_config
SET value = jsonb_set(jsonb_set(value,
      '{currencies,USD,coins_per_unit}', '100'::jsonb),
      '{currencies,INR,coins_per_unit}', '100'::jsonb),
    updated_at = now()
WHERE key = 'coin_rate' AND value ? 'currencies';

UPDATE public.app_config
SET value = jsonb_set(value, '{tiers}', (
  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb)
  FROM jsonb_array_elements(COALESCE(value->'tiers', '[]'::jsonb)) t
  WHERE COALESCE(t->>'currency', 'NPR') NOT IN ('USD', 'INR')
) || '[
  {"coins": 5000,  "currency": "USD", "methods": ["paypal"], "bonus_coins": 0},
  {"coins": 10000, "currency": "USD", "methods": ["paypal"], "bonus_coins": 0},
  {"coins": 25000, "currency": "USD", "methods": ["paypal"], "bonus_coins": 500},
  {"coins": 50000, "currency": "USD", "methods": ["paypal"], "bonus_coins": 1500},
  {"coins": 5000,  "currency": "INR", "methods": ["upi"], "bonus_coins": 0},
  {"coins": 10000, "currency": "INR", "methods": ["upi"], "bonus_coins": 0},
  {"coins": 25000, "currency": "INR", "methods": ["upi"], "bonus_coins": 500},
  {"coins": 50000, "currency": "INR", "methods": ["upi"], "bonus_coins": 1500}
]'::jsonb),
    updated_at = now()
WHERE key = 'withdrawal_config';

CREATE OR REPLACE FUNCTION public.coins_per_currency_unit(p_currency text)
RETURNS numeric
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $$
  SELECT COALESCE(
    NULLIF((SELECT (value->'currencies'->p_currency->>'coins_per_unit')::numeric
            FROM public.app_config WHERE key = 'coin_rate'), 0),
    COALESCE((SELECT (value->>'coins_per_npr')::numeric FROM public.app_config WHERE key = 'coin_rate'), 100)
  );
$$;

REVOKE ALL ON FUNCTION public.coins_per_currency_unit(text) FROM PUBLIC, anon, authenticated;
