-- Sprint 9: Hardening + launch prep
--   1. Index audit additions (see docs/PERFORMANCE.md for the EXPLAIN review)
--   2. Provider postback secrets → Supabase Vault (plaintext column is auto-moved + nulled)
--   3. Postback dead-letter queue (replayed by apps/cron with exponential backoff)
--   4. Retention (edge_function_logs 90 d) + ops alert queries
--   5. Account deletion (7-day grace → anonymize, keep ledger) + user data export
--   6. Production config: economy, feature flags, legal versions, ops thresholds

-- ─── 1. Indexes ──────────────────────────────────────────────────────────────
-- wallets.user_id is the PK; ledger (user_id, created_at) already exists.
CREATE INDEX IF NOT EXISTS idx_withdrawals_status_requested ON public.withdrawals (status, requested_at);
CREATE INDEX IF NOT EXISTS idx_ledger_credit_created ON public.ledger_entries (created_at) WHERE entry_type = 'credit';
CREATE INDEX IF NOT EXISTS idx_referrals_qualified_at ON public.referrals (qualified_at) WHERE qualified_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_playtime_sessions_started_validated ON public.playtime_sessions (started_at) WHERE validated;
CREATE INDEX IF NOT EXISTS idx_offer_clicks_user_converted ON public.offer_clicks (user_id, converted_at) WHERE status = 'converted';
CREATE INDEX IF NOT EXISTS idx_spin_claims_v2_user_created ON public.spin_claims_v2 (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_user_streaks_last_checkin ON public.user_streaks (last_checkin_date);
CREATE INDEX IF NOT EXISTS idx_postback_events_created_status ON public.postback_events (created_at, status);
CREATE INDEX IF NOT EXISTS idx_fraud_flags_created ON public.fraud_flags (created_at);
CREATE INDEX IF NOT EXISTS idx_users_pending_deletion ON public.users (deletion_requested_at) WHERE status = 'pending_deletion' AND NOT is_deleted;
-- unindexed FKs reported by the performance advisor
CREATE INDEX IF NOT EXISTS idx_kyc_submissions_reviewed_by ON public.kyc_submissions (reviewed_by);
CREATE INDEX IF NOT EXISTS idx_mission_claims_mission ON public.mission_claims (mission_id);
CREATE INDEX IF NOT EXISTS idx_postback_events_ledger_entry ON public.postback_events (ledger_entry_id);
CREATE INDEX IF NOT EXISTS idx_spin_claims_segment ON public.spin_claims (segment_id);

-- ─── 3. Postback dead-letter queue ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.postback_dead_letters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  function_name text NOT NULL CHECK (function_name IN ('postback', 'ad-reward-callback', 'video-reward-callback')),
  provider_code text,
  method text NOT NULL DEFAULT 'GET',
  path text NOT NULL DEFAULT '',
  query text NOT NULL DEFAULT '',
  body text,
  headers jsonb NOT NULL DEFAULT '{}'::jsonb,
  error text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'retrying', 'resolved', 'abandoned')),
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 6,
  next_retry_at timestamptz NOT NULL DEFAULT now(),
  last_attempt_at timestamptz,
  last_response jsonb,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_postback_dlq_due ON public.postback_dead_letters (next_retry_at) WHERE status IN ('pending', 'retrying');
CREATE INDEX IF NOT EXISTS idx_postback_dlq_created ON public.postback_dead_letters (created_at);
ALTER TABLE public.postback_dead_letters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.postback_dead_letters FROM anon, authenticated;

-- Lease a batch for replay (SKIP LOCKED: safe with several cron instances).
CREATE OR REPLACE FUNCTION public.rpc_dlq_claim_batch(p_limit int DEFAULT 20, p_lease_seconds int DEFAULT 120)
RETURNS SETOF public.postback_dead_letters LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE public.postback_dead_letters d
     SET status = 'retrying', attempts = d.attempts + 1, last_attempt_at = now(),
         next_retry_at = now() + make_interval(secs => p_lease_seconds)
   WHERE d.id IN (SELECT id FROM public.postback_dead_letters
                   WHERE status IN ('pending', 'retrying') AND next_retry_at <= now()
                   ORDER BY next_retry_at LIMIT LEAST(GREATEST(p_limit, 1), 200)
                   FOR UPDATE SKIP LOCKED)
  RETURNING d.*;
$$;

-- success → resolved; failure → exponential backoff (2^attempts min, max 6 h) or abandoned.
CREATE OR REPLACE FUNCTION public.rpc_dlq_complete(p_id uuid, p_success boolean, p_response jsonb DEFAULT NULL, p_error text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v public.postback_dead_letters%ROWTYPE;
BEGIN
  SELECT * INTO v FROM public.postback_dead_letters WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: dead letter not found'; END IF;
  IF p_success THEN
    UPDATE public.postback_dead_letters SET status = 'resolved', resolved_at = now(), last_response = p_response
     WHERE id = p_id RETURNING * INTO v;
  ELSIF v.attempts >= v.max_attempts THEN
    UPDATE public.postback_dead_letters SET status = 'abandoned', last_response = p_response, error = COALESCE(p_error, error)
     WHERE id = p_id RETURNING * INTO v;
  ELSE
    UPDATE public.postback_dead_letters
       SET status = 'pending', last_response = p_response, error = COALESCE(p_error, error),
           next_retry_at = now() + LEAST(make_interval(mins => power(2, v.attempts)::int), interval '6 hours')
     WHERE id = p_id RETURNING * INTO v;
  END IF;
  RETURN jsonb_build_object('id', v.id, 'status', v.status, 'attempts', v.attempts, 'next_retry_at', v.next_retry_at);
END;
$$;

-- ─── 4. Retention + alerts ───────────────────────────────────────────────────
INSERT INTO public.app_config (key, value) VALUES
  ('ops_config', jsonb_build_object(
    'log_retention_days', 90,
    'dlq_retention_days', 90,
    'postback_failure_rate_threshold', 0.05,
    'postback_failure_min_volume', 20,
    'withdrawal_queue_threshold', 100,
    'fraud_flags_per_day_threshold', 10,
    'dlq_pending_threshold', 10,
    'edge_errors_per_hour_threshold', 50,
    'user_revenue_share', 0.5          -- users receive ~50% of partner revenue (revenue proxy)
  ))
ON CONFLICT (key) DO NOTHING;

-- Each check: {key, value, threshold, triggered, detail}. Evaluated hourly by apps/cron.
CREATE OR REPLACE FUNCTION public.rpc_ops_alerts()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_cfg jsonb := COALESCE((SELECT value FROM public.app_config WHERE key = 'ops_config'), '{}'::jsonb);
  v_total int; v_failed int; v_rate numeric;
  v_queue int; v_flags int; v_dlq int; v_errors int;
  v_emitted bigint; v_partner bigint; v_revenue numeric;
  v_out jsonb := '[]'::jsonb;
BEGIN
  SELECT count(*), count(*) FILTER (WHERE status = 'rejected') INTO v_total, v_failed
    FROM public.postback_events WHERE created_at > now() - interval '24 hours';
  v_rate := CASE WHEN v_total = 0 THEN 0 ELSE round(v_failed::numeric / v_total, 4) END;
  v_out := v_out || jsonb_build_object('key', 'postback_failure_rate_24h', 'value', v_rate,
    'threshold', COALESCE((v_cfg->>'postback_failure_rate_threshold')::numeric, 0.05),
    'triggered', v_total >= COALESCE((v_cfg->>'postback_failure_min_volume')::int, 20)
                 AND v_rate > COALESCE((v_cfg->>'postback_failure_rate_threshold')::numeric, 0.05),
    'detail', jsonb_build_object('total', v_total, 'rejected', v_failed));

  SELECT count(*) INTO v_queue FROM public.withdrawals WHERE status IN ('requested', 'under_review', 'approved');
  v_out := v_out || jsonb_build_object('key', 'withdrawal_queue', 'value', v_queue,
    'threshold', COALESCE((v_cfg->>'withdrawal_queue_threshold')::int, 100),
    'triggered', v_queue > COALESCE((v_cfg->>'withdrawal_queue_threshold')::int, 100));

  SELECT count(*) INTO v_flags FROM public.fraud_flags
   WHERE created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Kathmandu') AT TIME ZONE 'Asia/Kathmandu');
  v_out := v_out || jsonb_build_object('key', 'fraud_flags_today', 'value', v_flags,
    'threshold', COALESCE((v_cfg->>'fraud_flags_per_day_threshold')::int, 10),
    'triggered', v_flags > COALESCE((v_cfg->>'fraud_flags_per_day_threshold')::int, 10));

  -- Coin emission vs revenue (7 d). Revenue proxy: coins paid out on partner postbacks
  -- divided by the users' revenue share. Emission: every credit except refunds.
  SELECT COALESCE(sum(amount), 0) INTO v_emitted FROM public.ledger_entries
   WHERE entry_type = 'credit' AND created_at > now() - interval '7 days'
     AND source NOT IN ('store_refund', 'withdrawal_refund');
  SELECT COALESCE(sum(payout_coins), 0) INTO v_partner FROM public.postback_events
   WHERE status IN ('credited', 'processed') AND created_at > now() - interval '7 days';
  v_revenue := v_partner / NULLIF(COALESCE((v_cfg->>'user_revenue_share')::numeric, 0.5), 0);
  v_out := v_out || jsonb_build_object('key', 'coin_emission_vs_revenue_7d', 'value', v_emitted,
    'threshold', round(COALESCE(v_revenue, 0)), 'triggered', v_emitted > COALESCE(v_revenue, 0) AND v_emitted > 0,
    'detail', jsonb_build_object('emitted_coins', v_emitted, 'partner_postback_coins', v_partner,
                                 'revenue_coins_proxy', round(COALESCE(v_revenue, 0))));

  SELECT count(*) INTO v_dlq FROM public.postback_dead_letters WHERE status IN ('pending', 'retrying', 'abandoned')
     AND created_at > now() - interval '7 days';
  v_out := v_out || jsonb_build_object('key', 'postback_dead_letters', 'value', v_dlq,
    'threshold', COALESCE((v_cfg->>'dlq_pending_threshold')::int, 10),
    'triggered', v_dlq > COALESCE((v_cfg->>'dlq_pending_threshold')::int, 10));

  SELECT count(*) INTO v_errors FROM public.edge_function_logs
   WHERE level = 'error' AND created_at > now() - interval '1 hour';
  v_out := v_out || jsonb_build_object('key', 'edge_errors_1h', 'value', v_errors,
    'threshold', COALESCE((v_cfg->>'edge_errors_per_hour_threshold')::int, 50),
    'triggered', v_errors > COALESCE((v_cfg->>'edge_errors_per_hour_threshold')::int, 50));

  RETURN v_out;
END;
$$;

-- ─── 5. Account deletion + export ────────────────────────────────────────────
ALTER TYPE public.ledger_source ADD VALUE IF NOT EXISTS 'account_closure';

INSERT INTO public.app_config (key, value) VALUES
  ('account_deletion', jsonb_build_object('grace_days', 7))
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION public.rpc_account_delete_request(p_user_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_u public.users%ROWTYPE;
  v_grace int := COALESCE((SELECT (value->>'grace_days')::int FROM public.app_config WHERE key = 'account_deletion'), 7);
BEGIN
  SELECT * INTO v_u FROM public.users WHERE id = p_user_id AND NOT is_deleted FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: user not found'; END IF;
  IF v_u.status IN ('banned', 'suspended') THEN
    RAISE EXCEPTION 'FORBIDDEN: contact support to close a % account', v_u.status;
  END IF;
  IF v_u.status <> 'pending_deletion' THEN
    UPDATE public.users SET status = 'pending_deletion', deletion_requested_at = now(), updated_at = now()
     WHERE id = p_user_id RETURNING * INTO v_u;
  END IF;
  RETURN jsonb_build_object('status', 'pending_deletion', 'requested_at', v_u.deletion_requested_at,
    'scheduled_for', v_u.deletion_requested_at + make_interval(days => v_grace), 'grace_days', v_grace);
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_account_delete_cancel(p_user_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE public.users SET status = 'active', deletion_requested_at = NULL, updated_at = now()
   WHERE id = p_user_id AND status = 'pending_deletion' AND NOT is_deleted;
  IF NOT FOUND THEN RAISE EXCEPTION 'INVALID_STATE_TRANSITION: no pending deletion to cancel'; END IF;
  RETURN jsonb_build_object('status', 'active');
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_account_deletions_due(p_limit int DEFAULT 100)
RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id FROM public.users
   WHERE status = 'pending_deletion' AND NOT is_deleted
     AND deletion_requested_at <= now() - make_interval(days =>
           COALESCE((SELECT (value->>'grace_days')::int FROM public.app_config WHERE key = 'account_deletion'), 7))
   ORDER BY deletion_requested_at LIMIT p_limit;
$$;

-- Everything we hold about a user, as JSON (secrets, hashes and encrypted fields excluded).
CREATE OR REPLACE FUNCTION public.rpc_user_data_export(p_user_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = p_user_id AND NOT is_deleted) THEN
    RAISE EXCEPTION 'NOT_FOUND: user not found';
  END IF;
  RETURN jsonb_build_object(
    'generated_at', now(),
    'profile', (SELECT to_jsonb(u) - 'password_hash' - 'auth_provider_id' - 'invalid_login_count' - 'locked_until'
                  - 'needs_review' - 'review_reason' - 'fraud_score' - 'negative_adjustment_coins'
                  FROM public.users u WHERE id = p_user_id),
    'wallet', (SELECT to_jsonb(w) FROM public.wallets w WHERE user_id = p_user_id),
    'ledger', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', id, 'type', entry_type, 'source', source,
                'amount', amount, 'balance_after', balance_after, 'description', description, 'created_at', created_at)
                ORDER BY created_at) FROM public.ledger_entries WHERE user_id = p_user_id), '[]'::jsonb),
    'kyc', (SELECT jsonb_build_object('level', level, 'phone', phone, 'phone_verified', phone_verified,
              'esewa_id', wallet_esewa_id, 'khalti_id', wallet_khalti_id, 'bank_name', bank_name,
              'bank_account_name', bank_account_name, 'bank_account_last4', bank_account_last4,
              'full_name', full_name, 'dob', dob, 'document_type', document_type,
              'review_status', review_status, 'submitted_at', submitted_at, 'verified_at', verified_at)
            FROM public.kyc_profiles WHERE user_id = p_user_id),
    'withdrawals', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', id, 'method', method, 'coins', coins_amount,
                'npr', npr_amount, 'status', status, 'account_last4', account_last4, 'tx_reference', tx_reference,
                'requested_at', requested_at, 'paid_at', paid_at) ORDER BY created_at)
              FROM public.withdrawals WHERE user_id = p_user_id), '[]'::jsonb),
    'devices', COALESCE((SELECT jsonb_agg(jsonb_build_object('platform', platform, 'model', COALESCE(model, device_model),
                'os_version', os_version, 'app_version', app_version, 'last_seen_at', last_seen_at, 'created_at', created_at))
              FROM public.user_devices WHERE user_id = p_user_id), '[]'::jsonb),
    'referrals', jsonb_build_object(
      'referred_by', (SELECT referrer_id FROM public.referrals WHERE referred_id = p_user_id),
      'referred_count', (SELECT count(*) FROM public.referrals WHERE referrer_id = p_user_id),
      'commission_coins', COALESCE((SELECT sum(coins) FROM public.referral_commissions WHERE referrer_id = p_user_id), 0)),
    'checkins', COALESCE((SELECT jsonb_agg(to_jsonb(c) - 'user_id' ORDER BY claim_date) FROM public.checkin_claims_v2 c WHERE user_id = p_user_id), '[]'::jsonb),
    'spins', COALESCE((SELECT jsonb_agg(to_jsonb(s) - 'user_id' ORDER BY created_at) FROM public.spin_claims_v2 s WHERE user_id = p_user_id), '[]'::jsonb),
    'offer_clicks', COALESCE((SELECT jsonb_agg(jsonb_build_object('offer_id', offer_id, 'provider', provider_code,
                'status', status, 'created_at', created_at, 'converted_at', converted_at) ORDER BY created_at)
              FROM public.offer_clicks WHERE user_id = p_user_id), '[]'::jsonb),
    'playtime_sessions', COALESCE((SELECT jsonb_agg(to_jsonb(p) - 'user_id' - 'device_id_hash' ORDER BY started_at) FROM public.playtime_sessions p WHERE user_id = p_user_id), '[]'::jsonb),
    'game_sessions', COALESCE((SELECT jsonb_agg(to_jsonb(g) - 'user_id' ORDER BY started_at) FROM public.game_sessions g WHERE user_id = p_user_id), '[]'::jsonb),
    'video_sessions', COALESCE((SELECT jsonb_agg(to_jsonb(v) - 'user_id' - 'postback_event_id' ORDER BY created_at) FROM public.video_sessions v WHERE user_id = p_user_id), '[]'::jsonb),
    'store_orders', COALESCE((SELECT jsonb_agg(to_jsonb(o) - 'user_id' - 'idempotency_key' - 'admin_notes' - 'processed_by' ORDER BY created_at) FROM public.store_orders o WHERE user_id = p_user_id), '[]'::jsonb),
    'quests', COALESCE((SELECT jsonb_agg(to_jsonb(q) - 'user_id') FROM public.quest_progress q WHERE user_id = p_user_id), '[]'::jsonb),
    'leaderboards', COALESCE((SELECT jsonb_agg(to_jsonb(e) - 'user_id') FROM public.leaderboard_entries e WHERE user_id = p_user_id), '[]'::jsonb),
    'notifications', COALESCE((SELECT jsonb_agg(jsonb_build_object('type', type, 'title', title_en, 'body', body_en,
                'created_at', created_at) ORDER BY created_at) FROM public.notifications WHERE user_id = p_user_id), '[]'::jsonb),
    'notification_preferences', (SELECT to_jsonb(n) - 'user_id' FROM public.notification_preferences n WHERE user_id = p_user_id)
  );
END;
$$;

-- ─── 6. Production config ────────────────────────────────────────────────────
INSERT INTO public.app_config (key, value) VALUES
  ('economy', jsonb_build_object('coins_per_npr', 100, 'currency', 'NPR')),
  ('legal', jsonb_build_object('privacy_version', '2026-12-01', 'terms_version', '2026-12-01',
                               'support_email', 'support@jeetyo.app', 'grievance_officer_email', 'grievance@jeetyo.app'))
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.feature_flags (key, enabled, description) VALUES
  ('store_enabled', true, 'Coin store (manual fulfilment)'),
  ('playtime_enabled', true, 'Android PlayTime rewards'),
  ('games_enabled', true, 'Games catalog'),
  ('video_rewards_enabled', false, 'Video provider rewards — enable after Hideout/PixelPoint are connected'),
  ('leaderboards_enabled', true, 'Leaderboards + prizes'),
  ('quests_enabled', true, 'Quest chains'),
  ('sms_otp_enabled', false, 'Phone OTP — enable after an SMS vendor is connected'),
  ('auto_payouts_enabled', false, 'eSewa/Khalti disbursement API — enable after merchant onboarding')
ON CONFLICT (key) DO NOTHING;

-- ─── Grants ──────────────────────────────────────────────────────────────────
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.rpc_dlq_claim_batch(int, int)',
    'public.rpc_dlq_complete(uuid, boolean, jsonb, text)',
    'public.rpc_ops_alerts()',
    'public.rpc_account_delete_request(uuid)',
    'public.rpc_account_delete_cancel(uuid)',
    'public.rpc_account_deletions_due(int)',
    'public.rpc_user_data_export(uuid)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;
