-- Sprint 7: PlayTime + Games + Video (spec name: 0007_playtime_games_video.sql)
--
-- All crediting is server-side. Clients report raw data; these SECURITY DEFINER
-- RPCs (service_role only) validate, credit, and update missions atomically.
--   rpc_playtime_sync         ← Edge Function playtime-sync
--   rpc_game_session_start    ← Edge Function game-session-start
--   rpc_game_session_end      ← Edge Function game-session-end
--   rpc_video_reward_credit   ← Edge Function video-reward-callback
--   rpc_expire_stale_sessions ← apps/cron (hourly)
--
-- Deviations from spec (documented):
--   * playtime_config uses package_name as PK (spec listed both id and package_name PK).
--   * playtime_sessions also stores credited_minutes, play_date (NPT), interaction_count,
--     idle_minutes and reject reasons; rejected sessions are kept for fraud audit.
--   * game_sessions has a status ('active','completed','rejected','expired').
--   * Daily caps are computed per Asia/Kathmandu date, so no data reset is needed at
--     midnight; the daily cron resets daily playtime/game missions instead.

-- ─── 1. Enums ────────────────────────────────────────────────────────────────
ALTER TYPE public.ledger_source ADD VALUE IF NOT EXISTS 'playtime';
ALTER TYPE public.ledger_source ADD VALUE IF NOT EXISTS 'game';
ALTER TYPE public.ledger_source ADD VALUE IF NOT EXISTS 'video';

DO $$ BEGIN
  CREATE TYPE public.playtime_source AS ENUM ('growdeck', 'spawntap', 'custom');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE public.game_session_status AS ENUM ('active', 'completed', 'rejected', 'expired');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ─── 2. Tables ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.playtime_config (
  package_name text PRIMARY KEY CHECK (package_name ~ '^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$'),
  app_name text NOT NULL,
  coins_per_minute int NOT NULL CHECK (coins_per_minute > 0 AND coins_per_minute <= 100),
  daily_cap_minutes int NOT NULL CHECK (daily_cap_minutes > 0 AND daily_cap_minutes <= 480),
  enabled boolean NOT NULL DEFAULT true,
  category text,
  icon_url text,
  store_url text,
  source public.playtime_source NOT NULL DEFAULT 'custom',
  sort_order int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.playtime_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  package_name text NOT NULL,
  app_name text,
  minutes int NOT NULL CHECK (minutes >= 0),
  credited_minutes int NOT NULL DEFAULT 0 CHECK (credited_minutes >= 0),
  started_at timestamptz NOT NULL,
  ended_at timestamptz NOT NULL,
  play_date date NOT NULL,
  source public.playtime_source NOT NULL DEFAULT 'custom',
  validated boolean NOT NULL DEFAULT false,
  coins_credited int NOT NULL DEFAULT 0 CHECK (coins_credited >= 0),
  interaction_count int,
  idle_minutes int,
  device_id_hash text,
  fraud_flags jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ended_at > started_at)
);

CREATE INDEX IF NOT EXISTS idx_playtime_sessions_user_date
  ON public.playtime_sessions (user_id, play_date) WHERE validated;
CREATE INDEX IF NOT EXISTS idx_playtime_sessions_user_range
  ON public.playtime_sessions (user_id, started_at, ended_at) WHERE validated;
CREATE INDEX IF NOT EXISTS idx_playtime_sessions_created ON public.playtime_sessions (created_at DESC);
-- Retried syncs can never double-credit the same session.
CREATE UNIQUE INDEX IF NOT EXISTS uq_playtime_sessions_validated
  ON public.playtime_sessions (user_id, package_name, started_at) WHERE validated;

CREATE TABLE IF NOT EXISTS public.game_catalog (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id text NOT NULL DEFAULT 'gamezop',
  external_game_id text NOT NULL,
  title text NOT NULL,
  thumbnail_url text,
  game_url text NOT NULL CHECK (game_url ~ '^https://'),
  category text,
  coins_per_minute int CHECK (coins_per_minute IS NULL OR coins_per_minute BETWEEN 1 AND 100),
  active boolean NOT NULL DEFAULT true,
  sort_order int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider_id, external_game_id)
);

CREATE INDEX IF NOT EXISTS idx_game_catalog_active_sort
  ON public.game_catalog (sort_order, created_at) WHERE active;

CREATE TABLE IF NOT EXISTS public.game_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  game_id uuid NOT NULL REFERENCES public.game_catalog(id) ON DELETE RESTRICT,
  status public.game_session_status NOT NULL DEFAULT 'active',
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  duration_seconds int CHECK (duration_seconds IS NULL OR duration_seconds >= 0),
  coins_credited int NOT NULL DEFAULT 0 CHECK (coins_credited >= 0),
  ad_impressions int NOT NULL DEFAULT 0 CHECK (ad_impressions >= 0),
  reject_reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_game_sessions_user_created ON public.game_sessions (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_game_sessions_game ON public.game_sessions (game_id);
CREATE INDEX IF NOT EXISTS idx_game_sessions_active_started
  ON public.game_sessions (started_at) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS public.video_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  provider_id text NOT NULL,
  external_session_id text NOT NULL,
  videos_watched int NOT NULL DEFAULT 0 CHECK (videos_watched >= 0),
  minutes_watched int NOT NULL DEFAULT 0 CHECK (minutes_watched >= 0),
  coins_credited int NOT NULL DEFAULT 0 CHECK (coins_credited >= 0),
  postback_event_id uuid REFERENCES public.postback_events(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider_id, external_session_id)
);

CREATE INDEX IF NOT EXISTS idx_video_sessions_user_created ON public.video_sessions (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_video_sessions_postback ON public.video_sessions (postback_event_id);

-- ─── 3. RLS: catalog readable by signed-in users; sessions read-own; writes service-only
ALTER TABLE public.playtime_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.playtime_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.game_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.game_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.video_sessions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.playtime_config, public.playtime_sessions, public.game_catalog,
  public.game_sessions, public.video_sessions FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.playtime_config, public.playtime_sessions,
  public.game_catalog, public.game_sessions, public.video_sessions FROM authenticated;
GRANT SELECT ON public.playtime_config, public.playtime_sessions, public.game_catalog,
  public.game_sessions, public.video_sessions TO authenticated;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('playtime_config_read_enabled', 'playtime_config', 'enabled'),
    ('playtime_sessions_read_own', 'playtime_sessions', '(SELECT auth.uid()) = user_id'),
    ('game_catalog_read_active', 'game_catalog', 'active'),
    ('game_sessions_read_own', 'game_sessions', '(SELECT auth.uid()) = user_id'),
    ('video_sessions_read_own', 'video_sessions', '(SELECT auth.uid()) = user_id')
  ) AS t(pol, tbl, expr) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = r.tbl AND policyname = r.pol) THEN
      EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (%s)', r.pol, r.tbl, r.expr);
    END IF;
  END LOOP;
END $$;

-- ─── 4. Config + seeds ───────────────────────────────────────────────────────
INSERT INTO public.app_config (key, value) VALUES
  ('playtime_rules', jsonb_build_object(
    'max_minutes_per_day', 480,          -- across all packages, per NPT day
    'min_gap_minutes_per_package', 5,    -- max 1 session start per package per 5 min
    'max_session_age_hours', 48,         -- older sessions are stale
    'max_sessions_per_sync', 50,
    'clock_skew_seconds', 300,
    'reject_if_no_interaction', true     -- interaction_count = 0 → idle
  )),
  ('game_rules', jsonb_build_object(
    'coins_per_minute', 2,
    'min_duration_seconds', 30,
    'max_duration_seconds', 3600,
    'elapsed_skew_seconds', 15,          -- reported duration may exceed wall clock by this much
    'daily_coin_cap', 300,
    'max_sessions_per_day', 60,
    'session_expiry_minutes', 120
  )),
  ('video_rules', jsonb_build_object(
    'daily_coin_cap', 500
  ))
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.providers (code, name, type, secret_key, is_enabled, config) VALUES
  ('hideout', 'Hideout.tv', 'video', 'stub_secret_hideout', false,
    '{"conversion": {"mode": "multiplier", "currency": "COINS", "multiplier": 1}}'::jsonb),
  ('pixelpoint', 'PixelPoint', 'video', 'stub_secret_pixelpoint', false,
    '{"conversion": {"mode": "multiplier", "currency": "COINS", "multiplier": 1}}'::jsonb)
ON CONFLICT (code) DO NOTHING;

-- Dev-friendly defaults; edit via the admin CMS.
INSERT INTO public.playtime_config (package_name, app_name, coins_per_minute, daily_cap_minutes, enabled, category, source, sort_order) VALUES
  ('com.supercell.clashofclans', 'Clash of Clans', 1, 60, true, 'strategy', 'custom', 10),
  ('com.king.candycrushsaga', 'Candy Crush Saga', 1, 60, true, 'puzzle', 'custom', 20),
  ('com.dts.freefireth', 'Free Fire', 1, 90, true, 'action', 'custom', 30)
ON CONFLICT (package_name) DO NOTHING;

INSERT INTO public.missions_v2 (title_en, title_ne, description_en, description_ne, type, target_count, reward_coins, active, start_date)
SELECT * FROM (VALUES
  ('Play Apps for 30 Minutes', '३० मिनेट एप खेल्नुहोस्', 'Play partner apps for 30 minutes today', 'आज ३० मिनेट साझेदार एप खेल्नुहोस्', 'playtime_minutes'::public.mission_type_enum, 30, 50::bigint, true, '2026-01-01'::date),
  ('Play 3 Games', '३ खेल खेल्नुहोस्', 'Finish 3 game sessions today', 'आज ३ खेल सत्र पूरा गर्नुहोस्', 'play_games'::public.mission_type_enum, 3, 40::bigint, true, '2026-01-01'::date)
) AS v(title_en, title_ne, description_en, description_ne, type, target_count, reward_coins, active, start_date)
WHERE NOT EXISTS (SELECT 1 FROM public.missions_v2 m WHERE m.type = v.type);
