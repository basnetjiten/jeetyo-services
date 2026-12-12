-- Sprint 8: Store + Leaderboard + Quests — part 1 (schema, RLS, config, seeds)
-- (spec name: 0008_store_leaderboard.sql; RPCs are in the *_rpcs migration)
--
-- Deviations from spec (documented):
--   * User-facing text is localized: store_items.title_en/_ne + description_en/_ne,
--     leaderboards.name_en/_ne, quest step titles, required_fields labels.
--   * store_orders also keeps unit_price, fields (all submitted values), item_snapshot,
--     failure_reason, idempotency_key, debit/refund ledger ids and per-status timestamps.
--   * leaderboards get closed_at; one board per (period, metric, starts_at). Boards are
--     created from app_config.leaderboard_templates by rpc_leaderboard_rollover.
--   * Refunds use ledger source 'store_refund' (not counted as earnings, no referral
--     commission, no lifetime_earned bump).

-- ─── 1. Enums ────────────────────────────────────────────────────────────────
ALTER TYPE public.ledger_source ADD VALUE IF NOT EXISTS 'store_refund';
ALTER TYPE public.ledger_source ADD VALUE IF NOT EXISTS 'leaderboard';
ALTER TYPE public.ledger_source ADD VALUE IF NOT EXISTS 'quest';
ALTER TYPE public.notification_type ADD VALUE IF NOT EXISTS 'store_order';
ALTER TYPE public.notification_type ADD VALUE IF NOT EXISTS 'leaderboard_prize';
ALTER TYPE public.notification_type ADD VALUE IF NOT EXISTS 'quest_complete';

DO $$ BEGIN
  CREATE TYPE public.store_category AS ENUM ('game_topup', 'mobile_topup', 'gift_card', 'voucher');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE public.store_order_status AS ENUM ('pending', 'processing', 'fulfilled', 'failed', 'refunded');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE public.leaderboard_period AS ENUM ('daily', 'weekly', 'monthly', 'all_time');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE public.leaderboard_metric AS ENUM ('coins_earned', 'referrals', 'checkin_streak', 'missions_completed', 'playtime_minutes');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ─── 2. Store ────────────────────────────────────────────────────────────────
-- required_fields: [{"key":"player_tag","label_en":"Player ID","label_ne":"प्लेयर आईडी","required":true,"pattern":"^[0-9]{6,12}$"}]
CREATE TABLE IF NOT EXISTS public.store_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category public.store_category NOT NULL,
  title_en text NOT NULL,
  title_ne text,
  description_en text,
  description_ne text,
  image_url text,
  coins_price bigint NOT NULL CHECK (coins_price > 0),
  npr_value numeric(12,2) NOT NULL DEFAULT 0 CHECK (npr_value >= 0),
  provider text NOT NULL DEFAULT 'manual',
  external_sku text,
  required_fields jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(required_fields) = 'array'),
  max_quantity int NOT NULL DEFAULT 5 CHECK (max_quantity BETWEEN 1 AND 20),
  active boolean NOT NULL DEFAULT true,
  sort_order int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_store_items_active_sort ON public.store_items (category, sort_order) WHERE active;

CREATE TABLE IF NOT EXISTS public.store_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  item_id uuid NOT NULL REFERENCES public.store_items(id) ON DELETE RESTRICT,
  quantity int NOT NULL CHECK (quantity BETWEEN 1 AND 20),
  unit_price bigint NOT NULL CHECK (unit_price > 0),
  coins_spent bigint NOT NULL CHECK (coins_spent > 0),
  player_tag text,
  server_id text,
  account_id text,
  fields jsonb NOT NULL DEFAULT '{}'::jsonb,
  item_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  status public.store_order_status NOT NULL DEFAULT 'pending',
  fulfillment_ref text,
  failure_reason text,
  admin_notes text,
  idempotency_key text,
  debit_ledger_id uuid REFERENCES public.ledger_entries(id) ON DELETE RESTRICT,
  refund_ledger_id uuid REFERENCES public.ledger_entries(id) ON DELETE RESTRICT,
  processed_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  processing_at timestamptz,
  fulfilled_at timestamptz,
  failed_at timestamptz,
  refunded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_store_orders_user_idem ON public.store_orders (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_store_orders_user_created ON public.store_orders (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_store_orders_status_requested ON public.store_orders (status, requested_at);
CREATE INDEX IF NOT EXISTS idx_store_orders_item ON public.store_orders (item_id);
CREATE INDEX IF NOT EXISTS idx_store_orders_processed_by ON public.store_orders (processed_by);
CREATE INDEX IF NOT EXISTS idx_store_orders_debit_ledger ON public.store_orders (debit_ledger_id);
CREATE INDEX IF NOT EXISTS idx_store_orders_refund_ledger ON public.store_orders (refund_ledger_id);

-- ─── 3. Leaderboards ─────────────────────────────────────────────────────────
-- prize_pool: [{"rank_from":1,"rank_to":1,"coins":1000},{"rank_from":2,"rank_to":3,"coins":500}]
CREATE TABLE IF NOT EXISTS public.leaderboards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name_en text NOT NULL,
  name_ne text,
  period public.leaderboard_period NOT NULL,
  metric public.leaderboard_metric NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz,
  prize_pool jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(prize_pool) = 'array'),
  active boolean NOT NULL DEFAULT true,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (period, metric, starts_at),
  CHECK (ends_at IS NULL OR ends_at > starts_at),
  CHECK (period = 'all_time' OR ends_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_leaderboards_open ON public.leaderboards (ends_at) WHERE closed_at IS NULL;

CREATE TABLE IF NOT EXISTS public.leaderboard_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  leaderboard_id uuid NOT NULL REFERENCES public.leaderboards(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  score bigint NOT NULL DEFAULT 0,
  rank int,
  prize_coins int NOT NULL DEFAULT 0 CHECK (prize_coins >= 0),
  claimed boolean NOT NULL DEFAULT false,
  claimed_at timestamptz,
  ledger_entry_id uuid REFERENCES public.ledger_entries(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (leaderboard_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_leaderboard_entries_rank ON public.leaderboard_entries (leaderboard_id, rank) WHERE rank IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_leaderboard_entries_user ON public.leaderboard_entries (user_id);
CREATE INDEX IF NOT EXISTS idx_leaderboard_entries_ledger ON public.leaderboard_entries (ledger_entry_id);

-- ─── 4. Quests ───────────────────────────────────────────────────────────────
-- steps: [{"type":"checkin_streak","target":3,"title_en":"..","title_ne":".."}]; type ∈ mission_type_enum
CREATE TABLE IF NOT EXISTS public.quest_chains (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title_en text NOT NULL,
  title_ne text,
  description_en text,
  description_ne text,
  steps jsonb NOT NULL CHECK (jsonb_typeof(steps) = 'array' AND jsonb_array_length(steps) BETWEEN 1 AND 10),
  reward_coins int NOT NULL CHECK (reward_coins > 0),
  active boolean NOT NULL DEFAULT true,
  start_date date NOT NULL DEFAULT (now() AT TIME ZONE 'Asia/Kathmandu')::date,
  end_date date,
  sort_order int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date IS NULL OR end_date >= start_date)
);

CREATE TABLE IF NOT EXISTS public.quest_progress (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  quest_id uuid NOT NULL REFERENCES public.quest_chains(id) ON DELETE CASCADE,
  current_step int NOT NULL DEFAULT 0 CHECK (current_step >= 0),
  completed boolean NOT NULL DEFAULT false,
  claimed boolean NOT NULL DEFAULT false,
  claimed_at timestamptz,
  ledger_entry_id uuid REFERENCES public.ledger_entries(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, quest_id)
);
CREATE INDEX IF NOT EXISTS idx_quest_progress_quest ON public.quest_progress (quest_id);
CREATE INDEX IF NOT EXISTS idx_quest_progress_ledger ON public.quest_progress (ledger_entry_id);

-- Steps must reference existing mission types with a positive target.
CREATE OR REPLACE FUNCTION public.trg_quest_chains_validate()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE v_step jsonb;
BEGIN
  FOR v_step IN SELECT value FROM jsonb_array_elements(NEW.steps) LOOP
    IF NOT (v_step->>'type' = ANY (enum_range(NULL::public.mission_type_enum)::text[])) THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: unknown quest step type %', v_step->>'type';
    END IF;
    IF COALESCE((v_step->>'target')::bigint, 0) <= 0 THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: quest step target must be positive';
    END IF;
  END LOOP;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER quest_chains_validate
  BEFORE INSERT OR UPDATE OF steps ON public.quest_chains
  FOR EACH ROW EXECUTE FUNCTION public.trg_quest_chains_validate();

-- ─── 5. RLS: catalogs readable when active; own rows only; writes service-only
ALTER TABLE public.store_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.store_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.leaderboards ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.leaderboard_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quest_chains ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quest_progress ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.store_items, public.store_orders, public.leaderboards, public.leaderboard_entries,
  public.quest_chains, public.quest_progress FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.store_items, public.store_orders, public.leaderboards,
  public.leaderboard_entries, public.quest_chains, public.quest_progress FROM authenticated;
GRANT SELECT ON public.store_items, public.store_orders, public.leaderboards, public.leaderboard_entries,
  public.quest_chains, public.quest_progress TO authenticated;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('store_items_read_active', 'store_items', 'active'),
    ('store_orders_read_own', 'store_orders', '(SELECT auth.uid()) = user_id'),
    ('leaderboards_read_active', 'leaderboards', 'active OR closed_at IS NOT NULL'),
    ('leaderboard_entries_read_own', 'leaderboard_entries', '(SELECT auth.uid()) = user_id'),
    ('quest_chains_read_active', 'quest_chains', 'active'),
    ('quest_progress_read_own', 'quest_progress', '(SELECT auth.uid()) = user_id')
  ) AS t(pol, tbl, expr) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = r.tbl AND policyname = r.pol) THEN
      EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (%s)', r.pol, r.tbl, r.expr);
    END IF;
  END LOOP;
END $$;

-- ─── 6. Config ───────────────────────────────────────────────────────────────
INSERT INTO public.app_config (key, value) VALUES
  ('store_config', jsonb_build_object(
    'max_orders_per_day', 10,
    'max_fraud_score', 90           -- users at/above this cannot order
  )),
  ('leaderboard_config', jsonb_build_object(
    'max_fraud_score', 70,          -- at/above: scored but unranked, no prizes
    'view_limit', 100
  )),
  ('leaderboard_templates', jsonb_build_array(
    jsonb_build_object('period', 'daily', 'metric', 'coins_earned', 'enabled', true,
      'name_en', 'Daily Top Earners', 'name_ne', 'दैनिक शीर्ष कमाउनेहरू',
      'prize_pool', '[{"rank_from":1,"rank_to":1,"coins":500},{"rank_from":2,"rank_to":3,"coins":250},{"rank_from":4,"rank_to":10,"coins":100}]'::jsonb),
    jsonb_build_object('period', 'weekly', 'metric', 'coins_earned', 'enabled', true,
      'name_en', 'Weekly Top Earners', 'name_ne', 'साप्ताहिक शीर्ष कमाउनेहरू',
      'prize_pool', '[{"rank_from":1,"rank_to":1,"coins":3000},{"rank_from":2,"rank_to":3,"coins":1500},{"rank_from":4,"rank_to":10,"coins":500}]'::jsonb),
    jsonb_build_object('period', 'monthly', 'metric', 'referrals', 'enabled', true,
      'name_en', 'Monthly Top Referrers', 'name_ne', 'मासिक शीर्ष रेफरकर्ताहरू',
      'prize_pool', '[{"rank_from":1,"rank_to":1,"coins":10000},{"rank_from":2,"rank_to":5,"coins":3000}]'::jsonb),
    jsonb_build_object('period', 'all_time', 'metric', 'coins_earned', 'enabled', true,
      'name_en', 'All-Time Legends', 'name_ne', 'सर्वकालीन दिग्गजहरू', 'prize_pool', '[]'::jsonb)
  ))
ON CONFLICT (key) DO NOTHING;

-- Prizes and refunds are not "earnings" for referral commission.
UPDATE public.app_config
   SET value = jsonb_set(value, '{commission_excluded_sources}',
         (SELECT jsonb_agg(DISTINCT s) FROM jsonb_array_elements_text(
            COALESCE(value->'commission_excluded_sources', '[]'::jsonb) || '["store_refund","leaderboard"]'::jsonb) s)),
       updated_at = now()
 WHERE key = 'referral_config';

-- ─── 7. Seeds (manual fulfilment; 100 coins = NPR 1, same as withdrawals) ────
INSERT INTO public.store_items (category, title_en, title_ne, description_en, description_ne, coins_price, npr_value, provider, external_sku, required_fields, sort_order)
SELECT * FROM (VALUES
  ('game_topup'::public.store_category, 'Free Fire 100 Diamonds', 'फ्री फायर १०० डायमन्ड', 'Delivered to your Free Fire player ID within 24 hours.', 'तपाईंको फ्री फायर प्लेयर आईडीमा २४ घण्टाभित्र पठाइनेछ।',
    13000::bigint, 130::numeric, 'manual', 'ff-100',
    '[{"key":"player_tag","label_en":"Player ID","label_ne":"प्लेयर आईडी","required":true,"pattern":"^[0-9]{6,14}$"}]'::jsonb, 10),
  ('game_topup', 'PUBG Mobile 60 UC', 'पबजी मोबाइल ६० युसी', 'Delivered to your PUBG Mobile character ID within 24 hours.', 'तपाईंको पबजी क्यारेक्टर आईडीमा २४ घण्टाभित्र पठाइनेछ।',
    15000, 150, 'manual', 'pubgm-60uc',
    '[{"key":"player_tag","label_en":"Character ID","label_ne":"क्यारेक्टर आईडी","required":true,"pattern":"^[0-9]{6,14}$"}]'::jsonb, 20),
  ('game_topup', 'Mobile Legends 86 Diamonds', 'मोबाइल लेजेन्ड्स ८६ डायमन्ड', 'Needs your User ID and Zone ID.', 'तपाईंको युजर आईडी र जोन आईडी चाहिन्छ।',
    20000, 200, 'manual', 'mlbb-86',
    '[{"key":"player_tag","label_en":"User ID","label_ne":"युजर आईडी","required":true,"pattern":"^[0-9]{5,12}$"},{"key":"server_id","label_en":"Zone ID","label_ne":"जोन आईडी","required":true,"pattern":"^[0-9]{3,6}$"}]'::jsonb, 30),
  ('mobile_topup', 'NTC / Ncell Top-up Rs 100', 'एनटीसी / एनसेल टप-अप रु १००', 'Recharge any Nepal Telecom or Ncell number.', 'कुनै पनि एनटीसी वा एनसेल नम्बर रिचार्ज गर्नुहोस्।',
    10000, 100, 'manual', 'np-topup-100',
    '[{"key":"account_id","label_en":"Mobile number","label_ne":"मोबाइल नम्बर","required":true,"pattern":"^9[78][0-9]{8}$"}]'::jsonb, 40),
  ('voucher', 'Daraz Voucher Rs 500', 'दराज भौचर रु ५००', 'Voucher code is sent to your in-app inbox.', 'भौचर कोड एप इनबक्समा पठाइनेछ।',
    50000, 500, 'manual', 'daraz-500', '[]'::jsonb, 50)
) AS v(category, title_en, title_ne, description_en, description_ne, coins_price, npr_value, provider, external_sku, required_fields, sort_order)
WHERE NOT EXISTS (SELECT 1 FROM public.store_items s WHERE s.external_sku = v.external_sku);

INSERT INTO public.quest_chains (title_en, title_ne, description_en, description_ne, steps, reward_coins, start_date)
SELECT 'Getting Started', 'सुरुवात गरौं', 'Check in, spin and watch videos to earn a bonus.',
       'चेक-इन, स्पिन र भिडियो हेरेर बोनस कमाउनुहोस्।',
       '[{"type":"checkin_streak","target":3,"title_en":"Check in 3 days in a row","title_ne":"लगातार ३ दिन चेक-इन"},
         {"type":"spin","target":3,"title_en":"Spin the wheel 3 times","title_ne":"३ पटक ह्वील घुमाउनुहोस्"},
         {"type":"watch_video","target":3,"title_en":"Watch 3 videos","title_ne":"३ भिडियो हेर्नुहोस्"}]'::jsonb,
       300, '2026-01-01'
WHERE NOT EXISTS (SELECT 1 FROM public.quest_chains WHERE title_en = 'Getting Started');
