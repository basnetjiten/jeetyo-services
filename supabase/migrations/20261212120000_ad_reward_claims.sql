-- Ad reward claims: one row per rewarded ad the user finished.
--
-- The app records a `pending` claim (with the nonce it sent to AdMob as SSV
-- `custom_data`) right after the ad closes. The SSV callback settles it to
-- `granted` / `capped` / `rejected` once Google's signed postback arrives.
-- A postback that has no matching claim (app offline, old app version) still
-- gets a row, keyed by `transaction_id`, so history never misses a grant.
--
-- Pending claims grant nothing: the perk itself is still only given by
-- rpc_grant_ad_streak_shield from the verified callback.

CREATE TABLE IF NOT EXISTS public.ad_reward_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  nonce uuid,
  ad_network text,
  perk text NOT NULL DEFAULT 'streak_shield' CHECK (perk IN ('streak_shield')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'granted', 'capped', 'rejected')),
  transaction_id text UNIQUE,
  reject_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  CONSTRAINT ad_reward_claims_user_nonce_key UNIQUE (user_id, nonce)
);

CREATE INDEX IF NOT EXISTS idx_ad_reward_claims_user_created
  ON public.ad_reward_claims (user_id, created_at DESC);

ALTER TABLE public.ad_reward_claims ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ad_reward_claims FROM anon, authenticated;

-- Backfill: grants made before this table existed.
INSERT INTO public.ad_reward_claims (user_id, ad_network, perk, status, transaction_id, created_at, settled_at)
SELECT g.user_id, g.ad_network, g.perk, g.status, g.transaction_id, g.created_at, g.created_at
FROM public.ad_perk_grants g
ON CONFLICT (transaction_id) DO NOTHING;
