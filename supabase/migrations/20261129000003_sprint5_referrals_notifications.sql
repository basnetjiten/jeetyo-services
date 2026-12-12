-- 20261129000003_sprint5_referrals_notifications.sql
-- Sprint 5: Referrals (apply, qualification, 5% commission) + Notifications
-- (in-app store, preferences, quiet hours, push queue delivered via FCM by apps/cron).
--
-- Design notes
-- - Commission hooks into rpc_wallet_credit (every credit path goes through it).
--   Credits with source='referral' never generate commission → no recursion/loops.
-- - Referral side effects run inside an exception block: a referral bug can never
--   fail the referee's own credit.
-- - users.referred_by is the "profiles.referred_by" of the spec.
-- - Notification copy is stored in both languages (title_en/ne, body_en/ne).

-- ─── 1. Enums ──────────────────────────────────────────────────────────────────
DO $$ BEGIN
  CREATE TYPE public.referral_status AS ENUM ('pending', 'qualified', 'rewarded');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE public.notification_type AS ENUM (
    'checkin_reminder', 'streak_warning', 'withdrawal_update', 'new_offer',
    'mission_complete', 'referral_join', 'referral_commission', 'system', 'promo'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE public.push_platform AS ENUM ('android', 'ios', 'web');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE public.notification_channel AS ENUM ('in_app', 'push');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 'skipped' = push not deliverable (no active tokens / FCM not configured)
DO $$ BEGIN
  CREATE TYPE public.notification_queue_status AS ENUM ('queued', 'sent', 'failed', 'skipped');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ─── 2. Referrals ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.referrals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  referrer_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  referred_id uuid NOT NULL UNIQUE REFERENCES public.users(id) ON DELETE CASCADE,
  code_used text NOT NULL,
  status public.referral_status NOT NULL DEFAULT 'pending',
  qualified_at timestamptz,
  total_commission_coins bigint NOT NULL DEFAULT 0 CHECK (total_commission_coins >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (referrer_id <> referred_id)
);
CREATE INDEX IF NOT EXISTS idx_referrals_referrer_created ON public.referrals (referrer_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.referral_commissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  referrer_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  referred_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  source_ledger_id uuid NOT NULL REFERENCES public.ledger_entries(id) ON DELETE RESTRICT,
  coins bigint NOT NULL CHECK (coins > 0),
  pct numeric(5,2) NOT NULL CHECK (pct > 0 AND pct <= 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_ledger_id, referrer_id)
);
CREATE INDEX IF NOT EXISTS idx_referral_commissions_referrer_created
  ON public.referral_commissions (referrer_id, created_at DESC);

-- ─── 3. Notifications ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  type public.notification_type NOT NULL,
  title_en text NOT NULL,
  title_ne text,
  body_en text NOT NULL,
  body_ne text,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  read boolean NOT NULL DEFAULT false,
  read_at timestamptz,
  -- Idempotency for system-generated notifications (cron reruns, trigger replays)
  dedupe_key text,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON public.notifications (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON public.notifications (user_id) WHERE NOT read;

CREATE TABLE IF NOT EXISTS public.notification_preferences (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  checkin_reminder boolean NOT NULL DEFAULT true,
  streak_warning boolean NOT NULL DEFAULT true,
  withdrawal_update boolean NOT NULL DEFAULT true,
  new_offer boolean NOT NULL DEFAULT true,
  mission_complete boolean NOT NULL DEFAULT true,
  referral boolean NOT NULL DEFAULT true,
  promo boolean NOT NULL DEFAULT true,
  -- Asia/Kathmandu local times; NULL or equal = no quiet hours
  quiet_hours_start time DEFAULT '22:00',
  quiet_hours_end time DEFAULT '07:00',
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.push_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  platform public.push_platform NOT NULL,
  token text NOT NULL UNIQUE,
  device_id_hash text,
  active boolean NOT NULL DEFAULT true,
  last_seen timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_push_tokens_user_active ON public.push_tokens (user_id) WHERE active;

CREATE TABLE IF NOT EXISTS public.notification_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id uuid NOT NULL REFERENCES public.notifications(id) ON DELETE CASCADE,
  channel public.notification_channel NOT NULL,
  status public.notification_queue_status NOT NULL DEFAULT 'queued',
  attempts integer NOT NULL DEFAULT 0,
  error text,
  scheduled_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (notification_id, channel)
);
CREATE INDEX IF NOT EXISTS idx_notification_queue_due
  ON public.notification_queue (scheduled_at) WHERE status = 'queued';

-- ─── 4. Config ─────────────────────────────────────────────────────────────────
-- Supersedes the Sprint 1 'referral_rules' key (10% / commission_bps), which no code reads.
INSERT INTO public.app_config (key, value) VALUES (
  'referral_config',
  jsonb_build_object(
    'referee_bonus_coins', 250,
    'commission_pct', 5,
    'qualification_threshold_coins', 500,
    -- credits from these sources never generate commission (referral = loop guard)
    'commission_excluded_sources', jsonb_build_array('referral', 'withdrawal_refund', 'admin_adjustment')
  )
) ON CONFLICT (key) DO NOTHING;

-- ─── 5. Quiet hours helper ─────────────────────────────────────────────────────
-- Returns when a push may be sent: p_now, or the end of the quiet window (Asia/Kathmandu).
CREATE OR REPLACE FUNCTION public.notification_push_schedule_at(
  p_quiet_start time,
  p_quiet_end time,
  p_now timestamptz DEFAULT now()
)
RETURNS timestamptz
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
DECLARE
  v_local timestamp := p_now AT TIME ZONE 'Asia/Kathmandu';
  v_t time := v_local::time;
  v_d date := v_local::date;
BEGIN
  IF p_quiet_start IS NULL OR p_quiet_end IS NULL OR p_quiet_start = p_quiet_end THEN
    RETURN p_now;
  END IF;

  IF p_quiet_start < p_quiet_end THEN
    -- same-day window, e.g. 13:00–15:00
    IF v_t >= p_quiet_start AND v_t < p_quiet_end THEN
      RETURN (v_d + p_quiet_end) AT TIME ZONE 'Asia/Kathmandu';
    END IF;
  ELSE
    -- overnight window, e.g. 22:00–07:00
    IF v_t >= p_quiet_start THEN
      RETURN ((v_d + 1) + p_quiet_end) AT TIME ZONE 'Asia/Kathmandu';
    ELSIF v_t < p_quiet_end THEN
      RETURN (v_d + p_quiet_end) AT TIME ZONE 'Asia/Kathmandu';
    END IF;
  END IF;

  RETURN p_now;
END;
$$;

-- ─── 6. queue_notification ─────────────────────────────────────────────────────
-- Always stores the in-app notification (queue row marked 'sent').
-- Adds a push queue row only if the user's preference allows it and they have an
-- active push token; scheduled after quiet hours. Returns notification id, or NULL
-- when p_dedupe_key was already used for this user.
CREATE OR REPLACE FUNCTION public.queue_notification(
  p_user_id uuid,
  p_type public.notification_type,
  p_title_en text,
  p_body_en text,
  p_data jsonb DEFAULT '{}'::jsonb,
  p_title_ne text DEFAULT NULL,
  p_body_ne text DEFAULT NULL,
  p_dedupe_key text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_prefs public.notification_preferences%ROWTYPE;
  v_has_prefs boolean;
  v_push_allowed boolean;
BEGIN
  INSERT INTO public.notifications (user_id, type, title_en, title_ne, body_en, body_ne, data, dedupe_key, sent_at)
  VALUES (p_user_id, p_type, p_title_en, p_title_ne, p_body_en, p_body_ne, COALESCE(p_data, '{}'::jsonb), p_dedupe_key, now())
  ON CONFLICT (user_id, dedupe_key) DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    RETURN NULL; -- duplicate
  END IF;

  INSERT INTO public.notification_queue (notification_id, channel, status, attempts, sent_at)
  VALUES (v_id, 'in_app', 'sent', 1, now());

  SELECT * INTO v_prefs FROM public.notification_preferences WHERE user_id = p_user_id;
  v_has_prefs := FOUND;
  IF NOT v_has_prefs THEN
    v_prefs.checkin_reminder := true; v_prefs.streak_warning := true;
    v_prefs.withdrawal_update := true; v_prefs.new_offer := true;
    v_prefs.mission_complete := true; v_prefs.referral := true; v_prefs.promo := true;
    v_prefs.quiet_hours_start := '22:00'; v_prefs.quiet_hours_end := '07:00';
  END IF;

  v_push_allowed := CASE p_type
    WHEN 'checkin_reminder' THEN v_prefs.checkin_reminder
    WHEN 'streak_warning' THEN v_prefs.streak_warning
    WHEN 'withdrawal_update' THEN v_prefs.withdrawal_update
    WHEN 'new_offer' THEN v_prefs.new_offer
    WHEN 'mission_complete' THEN v_prefs.mission_complete
    WHEN 'referral_join' THEN v_prefs.referral
    WHEN 'referral_commission' THEN v_prefs.referral
    WHEN 'promo' THEN v_prefs.promo
    ELSE true -- 'system' cannot be opted out of
  END;

  IF v_push_allowed AND EXISTS (
    SELECT 1 FROM public.push_tokens WHERE user_id = p_user_id AND active
  ) THEN
    INSERT INTO public.notification_queue (notification_id, channel, status, scheduled_at)
    VALUES (
      v_id, 'push', 'queued',
      public.notification_push_schedule_at(v_prefs.quiet_hours_start, v_prefs.quiet_hours_end, now())
    );
  END IF;

  RETURN v_id;
END;
$$;

-- ─── 7. Referral qualification ─────────────────────────────────────────────────
-- Qualifies a pending referral once the referee's lifetime earnings (excluding
-- referral-sourced credits such as the signup bonus) reach the threshold.
CREATE OR REPLACE FUNCTION public.referral_maybe_qualify(p_referred_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ref public.referrals%ROWTYPE;
  v_threshold bigint;
  v_earned bigint;
BEGIN
  SELECT * INTO v_ref FROM public.referrals
  WHERE referred_id = p_referred_id AND status = 'pending'
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT COALESCE((value->>'qualification_threshold_coins')::bigint, 500) INTO v_threshold
  FROM public.app_config WHERE key = 'referral_config';
  v_threshold := COALESCE(v_threshold, 500);

  SELECT COALESCE(SUM(amount), 0) INTO v_earned
  FROM public.ledger_entries
  WHERE user_id = p_referred_id AND entry_type = 'credit' AND source <> 'referral';

  IF v_earned < v_threshold THEN
    RETURN false;
  END IF;

  UPDATE public.referrals SET status = 'qualified', qualified_at = now() WHERE id = v_ref.id;

  -- Referrer's "refer a friend" missions count qualified referrals
  PERFORM public.rpc_update_mission_progress(v_ref.referrer_id, 'refer_friend'::public.mission_type_enum, 1);

  PERFORM public.queue_notification(
    v_ref.referrer_id, 'referral_join',
    'Your friend qualified!',
    'You now earn a commission every time your friend earns coins.',
    jsonb_build_object('referral_id', v_ref.id, 'event', 'qualified'),
    'तपाईंको साथी योग्य भए!',
    'अब तपाईंको साथीले सिक्का कमाउँदा हरेक पटक तपाईंले कमिसन पाउनुहुन्छ।',
    'referral_qualified:' || v_ref.id
  );
  RETURN true;
END;
$$;

-- ─── 8. Referral processing on every credit ────────────────────────────────────
CREATE OR REPLACE FUNCTION public.process_referral_on_credit(p_ledger public.ledger_entries)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ref public.referrals%ROWTYPE;
  v_cfg jsonb;
  v_pct numeric;
  v_coins bigint;
  v_commission_id uuid;
BEGIN
  -- Loop guard: referral-sourced credits (commission, signup bonus) never recurse
  IF p_ledger.source = 'referral' OR p_ledger.entry_type <> 'credit' THEN
    RETURN;
  END IF;

  -- Fast exit for users without a referrer
  IF NOT EXISTS (SELECT 1 FROM public.referrals WHERE referred_id = p_ledger.user_id) THEN
    RETURN;
  END IF;

  PERFORM public.referral_maybe_qualify(p_ledger.user_id);

  SELECT * INTO v_ref FROM public.referrals
  WHERE referred_id = p_ledger.user_id AND status IN ('qualified', 'rewarded')
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN; -- commission only on qualified referrals
  END IF;

  SELECT value INTO v_cfg FROM public.app_config WHERE key = 'referral_config';
  v_cfg := COALESCE(v_cfg, '{}'::jsonb);

  IF COALESCE(v_cfg->'commission_excluded_sources', '[]'::jsonb) ? p_ledger.source::text THEN
    RETURN;
  END IF;

  v_pct := COALESCE((v_cfg->>'commission_pct')::numeric, 5);
  v_coins := floor(p_ledger.amount * v_pct / 100);
  IF v_coins <= 0 THEN
    RETURN;
  END IF;

  -- Referrer must still be an active account
  IF NOT EXISTS (
    SELECT 1 FROM public.users WHERE id = v_ref.referrer_id AND status = 'active' AND NOT is_deleted
  ) THEN
    RETURN;
  END IF;

  -- Idempotent via UNIQUE(source_ledger_id, referrer_id)
  INSERT INTO public.referral_commissions (referrer_id, referred_id, source_ledger_id, coins, pct)
  VALUES (v_ref.referrer_id, v_ref.referred_id, p_ledger.id, v_coins, v_pct)
  ON CONFLICT (source_ledger_id, referrer_id) DO NOTHING
  RETURNING id INTO v_commission_id;

  IF v_commission_id IS NULL THEN
    RETURN;
  END IF;

  -- source='referral' → this credit cannot generate further commission
  PERFORM public.rpc_wallet_credit(
    v_ref.referrer_id,
    v_coins,
    'referral',
    v_commission_id::text,
    'referral_commission:' || p_ledger.id::text,
    'Referral commission',
    jsonb_build_object(
      'kind', 'commission',
      'referred_id', v_ref.referred_id,
      'source_ledger_id', p_ledger.id,
      'source', p_ledger.source,
      'pct', v_pct
    )
  );

  UPDATE public.referrals
  SET total_commission_coins = total_commission_coins + v_coins,
      status = 'rewarded'
  WHERE id = v_ref.id;

  PERFORM public.queue_notification(
    v_ref.referrer_id, 'referral_commission',
    'You earned ' || v_coins || ' coins',
    'Referral commission from your friend''s activity.',
    jsonb_build_object('referral_id', v_ref.id, 'coins', v_coins, 'commission_id', v_commission_id),
    'तपाईंले ' || v_coins || ' सिक्का कमाउनुभयो',
    'तपाईंको साथीको गतिविधिबाट रेफरल कमिसन।',
    'referral_commission:' || v_commission_id
  );
END;
$$;

-- ─── 9. rpc_wallet_credit with referral hook ───────────────────────────────────
-- Body identical to 0002 except the referral hook after the ledger insert.
CREATE OR REPLACE FUNCTION public.rpc_wallet_credit(
  p_user_id uuid,
  p_amount bigint,
  p_source public.ledger_source,
  p_reference_id text DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL,
  p_description text DEFAULT NULL,
  p_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_wallet public.wallets%ROWTYPE;
  v_existing public.ledger_entries%ROWTYPE;
  v_ledger public.ledger_entries%ROWTYPE;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: credit amount must be positive';
  END IF;

  SELECT * INTO v_wallet
  FROM public.wallets
  WHERE user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: wallet not found for user %', p_user_id;
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_existing
    FROM public.ledger_entries
    WHERE user_id = p_user_id
      AND source = p_source
      AND idempotency_key = p_idempotency_key
    LIMIT 1;

    IF FOUND THEN
      RETURN jsonb_build_object(
        'replayed', true,
        'ledger_entry', to_jsonb(v_existing),
        'wallet', to_jsonb(v_wallet)
      );
    END IF;
  END IF;

  UPDATE public.wallets
  SET balance_cached = balance_cached + p_amount,
      lifetime_earned = lifetime_earned + p_amount,
      updated_at = now()
  WHERE user_id = p_user_id
  RETURNING * INTO v_wallet;

  INSERT INTO public.ledger_entries (
    user_id, entry_type, source, amount,
    balance_before, balance_after,
    locked_before, locked_after,
    reference_id, idempotency_key, description, metadata
  )
  VALUES (
    p_user_id, 'credit', p_source, p_amount,
    v_wallet.balance_cached - p_amount, v_wallet.balance_cached,
    v_wallet.locked_balance, v_wallet.locked_balance,
    p_reference_id, p_idempotency_key, p_description, COALESCE(p_metadata, '{}'::jsonb)
  )
  RETURNING * INTO v_ledger;

  -- Sprint 5: referral qualification + commission. Never fails the credit itself.
  IF p_source <> 'referral' THEN
    BEGIN
      PERFORM public.process_referral_on_credit(v_ledger);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'process_referral_on_credit failed for ledger %: %', v_ledger.id, SQLERRM;
    END;
  END IF;

  RETURN jsonb_build_object(
    'replayed', false,
    'ledger_entry', to_jsonb(v_ledger),
    'wallet', to_jsonb(v_wallet)
  );
END;
$$;

-- ─── 10. rpc_apply_referral ────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.rpc_apply_referral(p_user_id uuid, p_code text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_code text := upper(trim(COALESCE(p_code, '')));
  v_user public.users%ROWTYPE;
  v_referrer public.users%ROWTYPE;
  v_ref public.referrals%ROWTYPE;
  v_bonus bigint;
  v_credit jsonb;
BEGIN
  IF EXISTS (SELECT 1 FROM public.feature_flags WHERE key = 'referrals_enabled' AND NOT enabled) THEN
    RAISE EXCEPTION 'REFERRALS_DISABLED: referrals are disabled';
  END IF;

  SELECT * INTO v_user FROM public.users WHERE id = p_user_id AND NOT is_deleted FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: user not found';
  END IF;
  IF v_user.status <> 'active' THEN
    RAISE EXCEPTION 'ACCOUNT_NOT_ACTIVE: user account is not active';
  END IF;

  IF v_code = '' THEN
    RAISE EXCEPTION 'INVALID_REFERRAL_CODE: code is required';
  END IF;

  SELECT * INTO v_referrer FROM public.users
  WHERE referral_code = v_code AND NOT is_deleted AND status = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVALID_REFERRAL_CODE: code does not exist';
  END IF;

  IF v_referrer.id = v_user.id THEN
    RAISE EXCEPTION 'SELF_REFERRAL: cannot use your own referral code';
  END IF;

  -- Same physical device = self-referral (multi-account abuse)
  IF EXISTS (
    SELECT 1
    FROM public.user_devices a
    JOIN public.user_devices b ON b.device_id_hash = a.device_id_hash
    WHERE a.user_id = v_user.id AND b.user_id = v_referrer.id
  ) THEN
    RAISE EXCEPTION 'SELF_REFERRAL: referrer and referee share a device';
  END IF;

  -- No 2-cycles (A refers B, B refers A)
  IF v_referrer.referred_by = v_user.id
     OR EXISTS (SELECT 1 FROM public.referrals WHERE referrer_id = v_user.id AND referred_id = v_referrer.id) THEN
    RAISE EXCEPTION 'SELF_REFERRAL: circular referral not allowed';
  END IF;

  IF EXISTS (SELECT 1 FROM public.referrals WHERE referred_id = v_user.id) THEN
    RAISE EXCEPTION 'ALREADY_REFERRED: a referral code was already applied';
  END IF;
  -- referred_by may already be set at signup (auth trigger); only the same referrer may complete it
  IF v_user.referred_by IS NOT NULL AND v_user.referred_by <> v_referrer.id THEN
    RAISE EXCEPTION 'ALREADY_REFERRED: account already has a referrer';
  END IF;

  INSERT INTO public.referrals (referrer_id, referred_id, code_used, status)
  VALUES (v_referrer.id, v_user.id, v_code, 'pending')
  RETURNING * INTO v_ref;

  UPDATE public.users SET referred_by = v_referrer.id, updated_at = now() WHERE id = v_user.id;

  SELECT COALESCE((value->>'referee_bonus_coins')::bigint, 250) INTO v_bonus
  FROM public.app_config WHERE key = 'referral_config';
  v_bonus := COALESCE(v_bonus, 250);

  IF v_bonus > 0 THEN
    v_credit := public.rpc_wallet_credit(
      v_user.id, v_bonus, 'referral', v_ref.id::text,
      'referee_bonus:' || v_user.id::text,
      'Referral signup bonus',
      jsonb_build_object('kind', 'referee_bonus', 'referral_id', v_ref.id, 'referrer_id', v_referrer.id)
    );
  END IF;

  PERFORM public.queue_notification(
    v_referrer.id, 'referral_join',
    'A friend joined with your code',
    'You''ll start earning commission once they earn their first coins.',
    jsonb_build_object('referral_id', v_ref.id, 'event', 'joined'),
    'तपाईंको कोडबाट साथी सामेल भए',
    'उनीहरूले सिक्का कमाउन थालेपछि तपाईंले कमिसन पाउन सुरु गर्नुहुनेछ।',
    'referral_joined:' || v_ref.id
  );

  -- Referee may already have enough lifetime earnings
  PERFORM public.referral_maybe_qualify(v_user.id);
  SELECT * INTO v_ref FROM public.referrals WHERE id = v_ref.id;

  RETURN jsonb_build_object(
    'referral', to_jsonb(v_ref),
    'bonus_coins', COALESCE(v_bonus, 0),
    'wallet', v_credit->'wallet'
  );
END;
$$;

-- ─── 11. rpc_referral_stats ────────────────────────────────────────────────────
-- Referred users are shown by first name only (privacy).
CREATE OR REPLACE FUNCTION public.rpc_referral_stats(p_user_id uuid, p_list_limit int DEFAULT 50)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'code', (SELECT referral_code FROM public.users WHERE id = p_user_id),
    'total_referrals', (SELECT count(*) FROM public.referrals WHERE referrer_id = p_user_id),
    'qualified_referrals', (SELECT count(*) FROM public.referrals WHERE referrer_id = p_user_id AND status IN ('qualified', 'rewarded')),
    'pending_referrals', (SELECT count(*) FROM public.referrals WHERE referrer_id = p_user_id AND status = 'pending'),
    'lifetime_commission_coins', (SELECT COALESCE(sum(coins), 0) FROM public.referral_commissions WHERE referrer_id = p_user_id),
    'recent_commissions', COALESCE((
      SELECT jsonb_agg(c ORDER BY c.created_at DESC) FROM (
        SELECT rc.id, rc.coins, rc.pct, rc.created_at,
               COALESCE(NULLIF(split_part(u.full_name, ' ', 1), ''), 'Friend') AS referred_name
        FROM public.referral_commissions rc
        JOIN public.users u ON u.id = rc.referred_id
        WHERE rc.referrer_id = p_user_id
        ORDER BY rc.created_at DESC
        LIMIT 20
      ) c
    ), '[]'::jsonb),
    'referral_list', COALESCE((
      SELECT jsonb_agg(r ORDER BY r.created_at DESC) FROM (
        SELECT ref.id, ref.status, ref.created_at, ref.qualified_at, ref.total_commission_coins,
               COALESCE(NULLIF(split_part(u.full_name, ' ', 1), ''), 'Friend') AS referred_name
        FROM public.referrals ref
        JOIN public.users u ON u.id = ref.referred_id
        WHERE ref.referrer_id = p_user_id
        ORDER BY ref.created_at DESC
        LIMIT LEAST(GREATEST(COALESCE(p_list_limit, 50), 1), 200)
      ) r
    ), '[]'::jsonb)
  );
$$;

-- ─── 12. Event triggers → notifications ────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.trg_notify_withdrawal_status()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_title_en text; v_body_en text; v_title_ne text; v_body_ne text;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;

  CASE NEW.status::text
    WHEN 'approved' THEN
      v_title_en := 'Withdrawal approved';
      v_body_en := 'Your withdrawal of ' || NEW.coins_amount || ' coins was approved and will be paid soon.';
      v_title_ne := 'निकासी स्वीकृत';
      v_body_ne := 'तपाईंको ' || NEW.coins_amount || ' सिक्काको निकासी स्वीकृत भयो र चाँडै भुक्तानी हुनेछ।';
    WHEN 'paid' THEN
      v_title_en := 'Withdrawal paid';
      v_body_en := 'Rs ' || NEW.npr_amount || ' has been sent to your account.';
      v_title_ne := 'निकासी भुक्तानी भयो';
      v_body_ne := 'रु ' || NEW.npr_amount || ' तपाईंको खातामा पठाइयो।';
    WHEN 'rejected' THEN
      v_title_en := 'Withdrawal rejected';
      v_body_en := 'Your withdrawal was rejected' || COALESCE(': ' || NEW.rejection_reason, '.') || ' Coins were returned to your wallet.';
      v_title_ne := 'निकासी अस्वीकृत';
      v_body_ne := 'तपाईंको निकासी अस्वीकृत भयो' || COALESCE(': ' || NEW.rejection_reason, '।') || ' सिक्का वालेटमा फिर्ता गरियो।';
    WHEN 'cancelled' THEN
      v_title_en := 'Withdrawal cancelled';
      v_body_en := 'Your withdrawal was cancelled and coins were returned to your wallet.';
      v_title_ne := 'निकासी रद्द';
      v_body_ne := 'तपाईंको निकासी रद्द भयो र सिक्का वालेटमा फिर्ता गरियो।';
    ELSE
      RETURN NEW;
  END CASE;

  BEGIN
    PERFORM public.queue_notification(
      NEW.user_id, 'withdrawal_update', v_title_en, v_body_en,
      jsonb_build_object('withdrawal_id', NEW.id, 'status', NEW.status, 'coins_amount', NEW.coins_amount, 'npr_amount', NEW.npr_amount),
      v_title_ne, v_body_ne,
      'withdrawal:' || NEW.id || ':' || NEW.status
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'withdrawal notification failed for %: %', NEW.id, SQLERRM;
  END;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_withdrawals_notify_status ON public.withdrawals;
CREATE TRIGGER trg_withdrawals_notify_status
  AFTER UPDATE OF status ON public.withdrawals
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_notify_withdrawal_status();

CREATE OR REPLACE FUNCTION public.trg_notify_mission_complete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_mission public.missions_v2%ROWTYPE;
BEGIN
  IF NOT NEW.completed OR NEW.claimed THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.completed THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_mission FROM public.missions_v2 WHERE id = NEW.mission_id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  BEGIN
    PERFORM public.queue_notification(
      NEW.user_id, 'mission_complete',
      'Mission complete!',
      v_mission.title_en || ' — claim ' || v_mission.reward_coins || ' coins now.',
      jsonb_build_object('mission_id', v_mission.id, 'reward_coins', v_mission.reward_coins),
      'मिसन पूरा भयो!',
      COALESCE(v_mission.title_ne, v_mission.title_en) || ' — अहिले ' || v_mission.reward_coins || ' सिक्का दाबी गर्नुहोस्।',
      -- daily missions can complete again after the 00:00 NPT reset
      'mission_complete:' || v_mission.id || ':' || ((now() AT TIME ZONE 'Asia/Kathmandu')::date)
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'mission notification failed for %: %', NEW.id, SQLERRM;
  END;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_mission_progress_notify_complete ON public.mission_progress;
CREATE TRIGGER trg_mission_progress_notify_complete
  AFTER INSERT OR UPDATE OF completed ON public.mission_progress
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_notify_mission_complete();

-- ─── 13. Scheduled / bulk notifications (called by apps/cron) ──────────────────
-- 18:00 NPT: users who have not checked in today
CREATE OR REPLACE FUNCTION public.rpc_send_checkin_reminders()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Kathmandu')::date;
  v_user_id uuid;
  v_count integer := 0;
BEGIN
  FOR v_user_id IN
    SELECT u.id FROM public.users u
    WHERE u.status = 'active' AND NOT u.is_deleted
      AND NOT EXISTS (
        SELECT 1 FROM public.checkin_claims_v2 c WHERE c.user_id = u.id AND c.claim_date = v_today
      )
  LOOP
    IF public.queue_notification(
      v_user_id, 'checkin_reminder',
      'Your daily reward is waiting',
      'Check in now to collect today''s coins.',
      jsonb_build_object('screen', 'checkin', 'date', v_today),
      'तपाईंको दैनिक इनाम पर्खिरहेको छ',
      'आजको सिक्का लिन अहिले चेक-इन गर्नुहोस्।',
      'checkin_reminder:' || v_today
    ) IS NOT NULL THEN
      v_count := v_count + 1;
    END IF;
  END LOOP;
  RETURN v_count;
END;
$$;

-- 20:00 NPT: streak >= 3, checked in yesterday, not yet today (streak breaks at midnight)
CREATE OR REPLACE FUNCTION public.rpc_send_streak_warnings()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Kathmandu')::date;
  v_row record;
  v_count integer := 0;
BEGIN
  FOR v_row IN
    SELECT s.user_id, s.current_streak
    FROM public.user_streaks s
    JOIN public.users u ON u.id = s.user_id
    WHERE s.current_streak >= 3
      AND s.last_checkin_date = v_today - 1
      AND u.status = 'active' AND NOT u.is_deleted
  LOOP
    IF public.queue_notification(
      v_row.user_id, 'streak_warning',
      'Don''t lose your ' || v_row.current_streak || '-day streak!',
      'Check in before midnight to keep it going.',
      jsonb_build_object('screen', 'checkin', 'current_streak', v_row.current_streak, 'date', v_today),
      'तपाईंको ' || v_row.current_streak || ' दिनको स्ट्रिक नगुमाउनुहोस्!',
      'यसलाई जारी राख्न मध्यरातअघि चेक-इन गर्नुहोस्।',
      'streak_warning:' || v_today
    ) IS NOT NULL THEN
      v_count := v_count + 1;
    END IF;
  END LOOP;
  RETURN v_count;
END;
$$;

-- Admin broadcast (new_offer / promo / system) to all active users
CREATE OR REPLACE FUNCTION public.rpc_broadcast_notification(
  p_type public.notification_type,
  p_title_en text,
  p_body_en text,
  p_title_ne text DEFAULT NULL,
  p_body_ne text DEFAULT NULL,
  p_data jsonb DEFAULT '{}'::jsonb,
  p_broadcast_key text DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_key text := 'broadcast:' || COALESCE(p_broadcast_key, gen_random_uuid()::text);
  v_user_id uuid;
  v_count integer := 0;
BEGIN
  IF p_type NOT IN ('new_offer', 'promo', 'system') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: broadcast type must be new_offer, promo or system';
  END IF;

  FOR v_user_id IN
    SELECT id FROM public.users WHERE status = 'active' AND NOT is_deleted
  LOOP
    IF public.queue_notification(
      v_user_id, p_type, p_title_en, p_body_en, p_data, p_title_ne, p_body_ne, v_key
    ) IS NOT NULL THEN
      v_count := v_count + 1;
    END IF;
  END LOOP;
  RETURN v_count;
END;
$$;

-- ─── 14. Push queue worker RPCs (apps/cron) ────────────────────────────────────
-- Claims due push rows with a lease (scheduled_at pushed forward) so a crashed
-- worker's rows are retried; SKIP LOCKED makes concurrent workers safe.
CREATE OR REPLACE FUNCTION public.rpc_claim_push_batch(p_limit int DEFAULT 100, p_lease_seconds int DEFAULT 300)
RETURNS TABLE (
  queue_id uuid,
  notification_id uuid,
  user_id uuid,
  attempts integer,
  title text,
  body text,
  data jsonb,
  type public.notification_type,
  tokens text[]
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
BEGIN
  RETURN QUERY
  WITH due AS (
    SELECT q.id
    FROM public.notification_queue q
    WHERE q.channel = 'push' AND q.status = 'queued' AND q.scheduled_at <= now()
    ORDER BY q.scheduled_at
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500)
    FOR UPDATE SKIP LOCKED
  ),
  claimed AS (
    UPDATE public.notification_queue q
    SET attempts = q.attempts + 1,
        scheduled_at = now() + make_interval(secs => COALESCE(p_lease_seconds, 300))
    FROM due
    WHERE q.id = due.id
    RETURNING q.id, q.notification_id, q.attempts
  )
  SELECT
    c.id, n.id, n.user_id, c.attempts,
    CASE WHEN u.locale = 'ne' THEN COALESCE(n.title_ne, n.title_en) ELSE n.title_en END,
    CASE WHEN u.locale = 'ne' THEN COALESCE(n.body_ne, n.body_en) ELSE n.body_en END,
    n.data || jsonb_build_object('notification_id', n.id, 'type', n.type),
    n.type,
    COALESCE((SELECT array_agg(t.token) FROM public.push_tokens t WHERE t.user_id = n.user_id AND t.active), ARRAY[]::text[])
  FROM claimed c
  JOIN public.notifications n ON n.id = c.notification_id
  JOIN public.users u ON u.id = n.user_id;
END;
$$;

-- p_status: 'sent' | 'failed' | 'skipped'. Failed rows retry with backoff up to p_max_attempts.
CREATE OR REPLACE FUNCTION public.rpc_complete_push(
  p_queue_id uuid,
  p_status text,
  p_error text DEFAULT NULL,
  p_invalid_tokens text[] DEFAULT NULL,
  p_max_attempts int DEFAULT 5
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.notification_queue%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.notification_queue WHERE id = p_queue_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF p_invalid_tokens IS NOT NULL AND array_length(p_invalid_tokens, 1) > 0 THEN
    UPDATE public.push_tokens SET active = false WHERE token = ANY (p_invalid_tokens);
  END IF;

  IF p_status = 'sent' THEN
    UPDATE public.notification_queue SET status = 'sent', sent_at = now(), error = NULL WHERE id = p_queue_id;
  ELSIF p_status = 'skipped' THEN
    UPDATE public.notification_queue SET status = 'skipped', error = p_error WHERE id = p_queue_id;
  ELSIF v_row.attempts >= COALESCE(p_max_attempts, 5) THEN
    UPDATE public.notification_queue SET status = 'failed', error = p_error WHERE id = p_queue_id;
  ELSE
    -- exponential-ish backoff: 1, 4, 9, 16 minutes
    UPDATE public.notification_queue
    SET status = 'queued', error = p_error,
        scheduled_at = now() + make_interval(mins => v_row.attempts * v_row.attempts)
    WHERE id = p_queue_id;
  END IF;
END;
$$;

-- ─── 15. RLS ───────────────────────────────────────────────────────────────────
ALTER TABLE public.referrals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.referral_commissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notification_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.push_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notification_queue ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.referrals, public.referral_commissions, public.notifications,
  public.notification_preferences, public.push_tokens, public.notification_queue FROM anon;
-- Writes go through the API (service_role); authenticated users may only read their own rows.
REVOKE INSERT, UPDATE, DELETE ON public.referrals, public.referral_commissions, public.notifications,
  public.notification_preferences, public.push_tokens, public.notification_queue FROM authenticated;
REVOKE ALL ON public.notification_queue, public.push_tokens FROM authenticated;

DROP POLICY IF EXISTS referrals_read_own ON public.referrals;
CREATE POLICY referrals_read_own ON public.referrals FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = referrer_id OR (SELECT auth.uid()) = referred_id);

DROP POLICY IF EXISTS referral_commissions_read_own ON public.referral_commissions;
CREATE POLICY referral_commissions_read_own ON public.referral_commissions FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = referrer_id);

DROP POLICY IF EXISTS notifications_read_own ON public.notifications;
CREATE POLICY notifications_read_own ON public.notifications FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS notification_preferences_read_own ON public.notification_preferences;
CREATE POLICY notification_preferences_read_own ON public.notification_preferences FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- ─── 16. Function privileges (service_role only) ───────────────────────────────
REVOKE ALL ON FUNCTION public.notification_push_schedule_at(time, time, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.queue_notification(uuid, public.notification_type, text, text, jsonb, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.referral_maybe_qualify(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.process_referral_on_credit(public.ledger_entries) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_wallet_credit(uuid, bigint, public.ledger_source, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_apply_referral(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_referral_stats(uuid, int) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_send_checkin_reminders() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_send_streak_warnings() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_broadcast_notification(public.notification_type, text, text, text, text, jsonb, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_claim_push_batch(int, int) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_complete_push(uuid, text, text, text[], int) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_notify_withdrawal_status() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_notify_mission_complete() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.notification_push_schedule_at(time, time, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.queue_notification(uuid, public.notification_type, text, text, jsonb, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_wallet_credit(uuid, bigint, public.ledger_source, text, text, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_apply_referral(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_referral_stats(uuid, int) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_send_checkin_reminders() TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_send_streak_warnings() TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_broadcast_notification(public.notification_type, text, text, text, text, jsonb, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_claim_push_batch(int, int) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_complete_push(uuid, text, text, text[], int) TO service_role;
