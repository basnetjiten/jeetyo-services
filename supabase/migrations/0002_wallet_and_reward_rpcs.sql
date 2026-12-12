-- 0002_wallet_and_reward_rpcs.sql
-- Atomic PostgreSQL RPCs using SELECT ... FOR UPDATE row locks so money operations
-- are strictly serialized inside Supabase Postgres transactions.

-- ─── 1. Ensure User & Wallet Row ────────────────────────────────────────────
DROP FUNCTION IF EXISTS public.rpc_ensure_user_and_wallet(uuid, text, text, text);
CREATE OR REPLACE FUNCTION public.rpc_ensure_user_and_wallet(
  p_user_id uuid DEFAULT NULL,
  p_email text DEFAULT '',
  p_full_name text DEFAULT NULL,
  p_referred_by_code text DEFAULT NULL,
  p_auth_provider text DEFAULT 'email',
  p_auth_provider_id text DEFAULT NULL,
  p_password_hash text DEFAULT NULL,
  p_email_verified boolean DEFAULT false,
  p_profile_image text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := COALESCE(p_user_id, gen_random_uuid());
  v_user public.users%ROWTYPE;
  v_wallet public.wallets%ROWTYPE;
  v_ref_code text;
  v_referrer_id uuid;
BEGIN
  v_ref_code := upper(substr(replace(v_uid::text, '-', ''), 1, 8));

  IF p_referred_by_code IS NOT NULL AND length(trim(p_referred_by_code)) > 0 THEN
    SELECT id INTO v_referrer_id
    FROM public.users
    WHERE referral_code = upper(trim(p_referred_by_code))
      AND id <> v_uid
    LIMIT 1;
  END IF;

  INSERT INTO public.users (
    id, email, full_name, referral_code, referred_by,
    auth_provider, auth_provider_id, password_hash, email_verified, profile_image,
    last_logged_in_at
  )
  VALUES (
    v_uid, lower(trim(p_email)), p_full_name, v_ref_code, v_referrer_id,
    COALESCE(p_auth_provider, 'email'), p_auth_provider_id, p_password_hash, p_email_verified, p_profile_image,
    now()
  )
  ON CONFLICT (id) DO UPDATE
    SET email = EXCLUDED.email,
        full_name = COALESCE(public.users.full_name, EXCLUDED.full_name),
        profile_image = COALESCE(public.users.profile_image, EXCLUDED.profile_image),
        last_logged_in_at = now(),
        updated_at = now()
  RETURNING * INTO v_user;

  INSERT INTO public.wallets (user_id)
  VALUES (v_uid)
  ON CONFLICT (user_id) DO NOTHING;

  SELECT * INTO v_wallet FROM public.wallets WHERE user_id = v_uid;

  RETURN jsonb_build_object('user', to_jsonb(v_user), 'wallet', to_jsonb(v_wallet));
END;
$$;

-- ─── 2. Atomic Wallet Credit ────────────────────────────────────────────────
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

  RETURN jsonb_build_object(
    'replayed', false,
    'ledger_entry', to_jsonb(v_ledger),
    'wallet', to_jsonb(v_wallet)
  );
END;
$$;

-- ─── 3. Atomic Wallet Debit ─────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.rpc_wallet_debit(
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
    RAISE EXCEPTION 'INVALID_AMOUNT: debit amount must be positive';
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

  IF v_wallet.balance_cached < p_amount THEN
    RAISE EXCEPTION 'INSUFFICIENT_BALANCE: available % < required %', v_wallet.balance_cached, p_amount;
  END IF;

  UPDATE public.wallets
  SET balance_cached = balance_cached - p_amount,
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
    p_user_id, 'debit', p_source, p_amount,
    v_wallet.balance_cached + p_amount, v_wallet.balance_cached,
    v_wallet.locked_balance, v_wallet.locked_balance,
    p_reference_id, p_idempotency_key, p_description, COALESCE(p_metadata, '{}'::jsonb)
  )
  RETURNING * INTO v_ledger;

  RETURN jsonb_build_object(
    'replayed', false,
    'ledger_entry', to_jsonb(v_ledger),
    'wallet', to_jsonb(v_wallet)
  );
END;
$$;

-- ─── 4. Atomic Daily Check-in (Asia/Kathmandu) ──────────────────────────────
CREATE OR REPLACE FUNCTION public.rpc_claim_checkin(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Kathmandu')::date;
  v_yesterday date := ((now() AT TIME ZONE 'Asia/Kathmandu')::date - 1);
  v_existing public.checkin_claims%ROWTYPE;
  v_prev public.checkin_claims%ROWTYPE;
  v_streak_day int;
  v_max_day int;
  v_reward bigint;
  v_claim public.checkin_claims%ROWTYPE;
  v_credit jsonb;
BEGIN
  SELECT * INTO v_existing
  FROM public.checkin_claims
  WHERE user_id = p_user_id AND claim_date = v_today;

  IF FOUND THEN
    RAISE EXCEPTION 'ALREADY_CLAIMED: today (%) check-in already claimed', v_today;
  END IF;

  SELECT COALESCE(MAX(day_number), 7) INTO v_max_day FROM public.checkin_configs;

  SELECT * INTO v_prev
  FROM public.checkin_claims
  WHERE user_id = p_user_id AND claim_date = v_yesterday;

  IF FOUND THEN
    v_streak_day := CASE WHEN v_prev.streak_day >= v_max_day THEN 1 ELSE v_prev.streak_day + 1 END;
  ELSE
    v_streak_day := 1;
  END IF;

  SELECT reward_coins INTO v_reward
  FROM public.checkin_configs
  WHERE day_number = v_streak_day;

  IF v_reward IS NULL THEN
    v_reward := 50;
  END IF;

  INSERT INTO public.checkin_claims (user_id, claim_date, streak_day, reward_coins)
  VALUES (p_user_id, v_today, v_streak_day, v_reward)
  RETURNING * INTO v_claim;

  v_credit := public.rpc_wallet_credit(
    p_user_id,
    v_reward,
    'checkin',
    v_claim.id::text,
    'checkin:' || v_today::text,
    'Daily check-in streak day ' || v_streak_day,
    jsonb_build_object('streak_day', v_streak_day, 'claim_date', v_today)
  );

  RETURN jsonb_build_object(
    'claim', to_jsonb(v_claim),
    'wallet', v_credit->'wallet',
    'ledger_entry', v_credit->'ledger_entry'
  );
END;
$$;

-- ─── 5. Atomic Spin Claim (Server RNG + NPT Daily Cap) ───────────────────────
CREATE OR REPLACE FUNCTION public.rpc_claim_spin(
  p_user_id uuid,
  p_daily_limit int,
  p_segment_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Kathmandu')::date;
  v_wallet public.wallets%ROWTYPE;
  v_spins_today int;
  v_segment public.spin_configs%ROWTYPE;
  v_claim public.spin_claims%ROWTYPE;
  v_credit jsonb;
BEGIN
  -- Serialize spins per user via wallet row lock
  SELECT * INTO v_wallet FROM public.wallets WHERE user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: wallet not found';
  END IF;

  SELECT COUNT(*) INTO v_spins_today
  FROM public.spin_claims
  WHERE user_id = p_user_id AND claim_date = v_today;

  IF v_spins_today >= p_daily_limit THEN
    RAISE EXCEPTION 'DAILY_CAP_REACHED: max % spins reached for today', p_daily_limit;
  END IF;

  SELECT * INTO v_segment
  FROM public.spin_configs
  WHERE id = p_segment_id AND is_active = true;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: invalid spin segment';
  END IF;

  INSERT INTO public.spin_claims (user_id, claim_date, segment_id, reward_coins)
  VALUES (p_user_id, v_today, v_segment.id, v_segment.reward_coins)
  RETURNING * INTO v_claim;

  IF v_segment.reward_coins > 0 THEN
    v_credit := public.rpc_wallet_credit(
      p_user_id,
      v_segment.reward_coins,
      'spin',
      v_claim.id::text,
      'spin:' || v_claim.id::text,
      'Spin wheel win: ' || v_segment.label,
      jsonb_build_object('segment_id', v_segment.id, 'label', v_segment.label)
    );
    v_wallet := jsonb_populate_record(NULL::public.wallets, v_credit->'wallet');
  END IF;

  RETURN jsonb_build_object(
    'claim', to_jsonb(v_claim),
    'segment', to_jsonb(v_segment),
    'spins_remaining', GREATEST(0, p_daily_limit - (v_spins_today + 1)),
    'wallet', to_jsonb(v_wallet)
  );
END;
$$;

-- ─── 6. Atomic Mission Claim ────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.rpc_claim_mission(
  p_user_id uuid,
  p_mission_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Kathmandu')::date;
  v_mission public.missions%ROWTYPE;
  v_period text;
  v_claim public.mission_claims%ROWTYPE;
  v_credit jsonb;
BEGIN
  SELECT * INTO v_mission
  FROM public.missions
  WHERE id = p_mission_id AND is_active = true;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: mission not found or inactive';
  END IF;

  v_period := CASE
    WHEN v_mission.mission_type = 'daily' THEN to_char(v_today, 'YYYY-MM-DD')
    WHEN v_mission.mission_type = 'weekly' THEN to_char(date_trunc('week', v_today::timestamp)::date, 'YYYY-MM-DD')
    ELSE 'once'
  END;

  IF EXISTS (
    SELECT 1 FROM public.mission_claims
    WHERE user_id = p_user_id AND mission_id = p_mission_id AND claim_period = v_period
  ) THEN
    RAISE EXCEPTION 'ALREADY_CLAIMED: mission % already claimed for period %', v_mission.code, v_period;
  END IF;

  INSERT INTO public.mission_claims (user_id, mission_id, claim_period, reward_coins)
  VALUES (p_user_id, p_mission_id, v_period, v_mission.reward_coins)
  RETURNING * INTO v_claim;

  v_credit := public.rpc_wallet_credit(
    p_user_id,
    v_mission.reward_coins,
    'mission',
    v_claim.id::text,
    'mission:' || v_mission.id::text || ':' || v_period,
    'Mission reward: ' || v_mission.title,
    jsonb_build_object('mission_code', v_mission.code, 'claim_period', v_period)
  );

  RETURN jsonb_build_object(
    'claim', to_jsonb(v_claim),
    'mission', to_jsonb(v_mission),
    'wallet', v_credit->'wallet'
  );
END;
$$;

-- ─── 7. Atomic Offerwall / Ads Postback Processing ──────────────────────────
CREATE OR REPLACE FUNCTION public.rpc_process_postback(
  p_provider_code text,
  p_provider_tx_id text,
  p_user_id uuid,
  p_offer_id text,
  p_payout_coins bigint,
  p_raw_payload jsonb,
  p_signature_valid boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_event public.postback_events%ROWTYPE;
  v_credit jsonb;
BEGIN
  IF p_payout_coins IS NULL OR p_payout_coins <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: postback payout must be positive';
  END IF;

  INSERT INTO public.postback_events (
    provider_code, provider_tx_id, user_id, offer_id,
    payout_coins, raw_payload, signature_valid, status
  )
  VALUES (
    p_provider_code, p_provider_tx_id, p_user_id, p_offer_id,
    p_payout_coins, COALESCE(p_raw_payload, '{}'::jsonb), p_signature_valid, 'processed'
  )
  ON CONFLICT (provider_code, provider_tx_id) DO NOTHING
  RETURNING * INTO v_event;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'duplicate', true,
      'provider_code', p_provider_code,
      'provider_tx_id', p_provider_tx_id
    );
  END IF;

  v_credit := public.rpc_wallet_credit(
    p_user_id,
    p_payout_coins,
    CASE WHEN p_provider_code = 'admob_ssv' THEN 'ad_reward'::public.ledger_source ELSE 'offerwall'::public.ledger_source END,
    v_event.id::text,
    'postback:' || p_provider_code || ':' || p_provider_tx_id,
    'Reward from ' || p_provider_code || ' tx ' || p_provider_tx_id,
    jsonb_build_object('provider_code', p_provider_code, 'provider_tx_id', p_provider_tx_id, 'offer_id', p_offer_id)
  );

  RETURN jsonb_build_object(
    'duplicate', false,
    'postback_event', to_jsonb(v_event),
    'wallet', v_credit->'wallet'
  );
END;
$$;

-- ─── 8. Atomic Withdrawal Request (Locks Coins) ──────────────────────────────
CREATE OR REPLACE FUNCTION public.rpc_request_withdrawal(
  p_user_id uuid,
  p_method public.withdrawal_method,
  p_payout_snapshot jsonb,
  p_coins_amount bigint,
  p_min_coins bigint,
  p_require_kyc boolean,
  p_idempotency_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user public.users%ROWTYPE;
  v_wallet public.wallets%ROWTYPE;
  v_withdrawal public.withdrawals%ROWTYPE;
  v_ledger public.ledger_entries%ROWTYPE;
  v_npr numeric(12, 2);
BEGIN
  IF p_coins_amount IS NULL OR p_coins_amount < p_min_coins THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: minimum withdrawal is % coins', p_min_coins;
  END IF;

  SELECT * INTO v_user FROM public.users WHERE id = p_user_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: user not found';
  END IF;

  IF v_user.status = 'banned' THEN
    RAISE EXCEPTION 'ACCOUNT_BANNED: account is banned';
  ELSIF v_user.status = 'suspended' THEN
    RAISE EXCEPTION 'ACCOUNT_SUSPENDED: account is suspended';
  ELSIF v_user.status = 'pending_deletion' THEN
    RAISE EXCEPTION 'ACCOUNT_PENDING_DELETION: cancel account deletion before withdrawing';
  END IF;

  IF p_require_kyc AND v_user.kyc_status <> 'verified' THEN
    IF v_user.kyc_status = 'pending' THEN
      RAISE EXCEPTION 'KYC_PENDING: KYC verification is under review';
    ELSIF v_user.kyc_status = 'rejected' THEN
      RAISE EXCEPTION 'KYC_REJECTED: KYC was rejected, please resubmit';
    ELSE
      RAISE EXCEPTION 'KYC_REQUIRED: verify KYC before requesting a withdrawal';
    END IF;
  END IF;

  SELECT * INTO v_wallet FROM public.wallets WHERE user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: wallet not found';
  END IF;

  IF v_wallet.balance_cached < p_coins_amount THEN
    RAISE EXCEPTION 'INSUFFICIENT_BALANCE: available % < required %', v_wallet.balance_cached, p_coins_amount;
  END IF;

  v_npr := round((p_coins_amount::numeric / 100.0), 2);

  INSERT INTO public.withdrawals (
    user_id, method, payout_account_snapshot,
    coins_amount, npr_amount, status, fraud_score_snapshot
  )
  VALUES (
    p_user_id, p_method, p_payout_snapshot,
    p_coins_amount, v_npr, 'pending', v_user.fraud_score
  )
  RETURNING * INTO v_withdrawal;

  UPDATE public.wallets
  SET balance_cached = balance_cached - p_coins_amount,
      locked_balance = locked_balance + p_coins_amount,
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
    p_user_id, 'lock', 'withdrawal', p_coins_amount,
    v_wallet.balance_cached + p_coins_amount, v_wallet.balance_cached,
    v_wallet.locked_balance - p_coins_amount, v_wallet.locked_balance,
    v_withdrawal.id::text, p_idempotency_key,
    'Locked coins for ' || p_method::text || ' withdrawal',
    jsonb_build_object('withdrawal_id', v_withdrawal.id, 'npr_amount', v_npr)
  )
  RETURNING * INTO v_ledger;

  RETURN jsonb_build_object(
    'withdrawal', to_jsonb(v_withdrawal),
    'wallet', to_jsonb(v_wallet),
    'ledger_entry', to_jsonb(v_ledger)
  );
END;
$$;

-- ─── 9. Atomic Withdrawal State Machine ─────────────────────────────────────
CREATE OR REPLACE FUNCTION public.rpc_transition_withdrawal(
  p_withdrawal_id uuid,
  p_actor_id uuid,
  p_action text,
  p_tx_ref text DEFAULT NULL,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_w public.withdrawals%ROWTYPE;
  v_wallet public.wallets%ROWTYPE;
  v_ledger public.ledger_entries%ROWTYPE;
BEGIN
  SELECT * INTO v_w FROM public.withdrawals WHERE id = p_withdrawal_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: withdrawal not found';
  END IF;

  SELECT * INTO v_wallet FROM public.wallets WHERE user_id = v_w.user_id FOR UPDATE;

  IF p_action = 'cancel' THEN
    IF v_w.user_id <> p_actor_id THEN
      RAISE EXCEPTION 'FORBIDDEN: only the withdrawal owner can cancel';
    END IF;
    IF v_w.status <> 'pending' THEN
      RAISE EXCEPTION 'INVALID_STATE_TRANSITION: cannot cancel withdrawal in status %', v_w.status;
    END IF;

    UPDATE public.withdrawals
    SET status = 'cancelled', updated_at = now()
    WHERE id = v_w.id
    RETURNING * INTO v_w;

    UPDATE public.wallets
    SET balance_cached = balance_cached + v_w.coins_amount,
        locked_balance = locked_balance - v_w.coins_amount,
        updated_at = now()
    WHERE user_id = v_w.user_id
    RETURNING * INTO v_wallet;

    INSERT INTO public.ledger_entries (
      user_id, entry_type, source, amount,
      balance_before, balance_after,
      locked_before, locked_after,
      reference_id, description
    )
    VALUES (
      v_w.user_id, 'unlock', 'withdrawal_refund', v_w.coins_amount,
      v_wallet.balance_cached - v_w.coins_amount, v_wallet.balance_cached,
      v_wallet.locked_balance + v_w.coins_amount, v_wallet.locked_balance,
      v_w.id::text, 'Cancelled withdrawal unlocked'
    )
    RETURNING * INTO v_ledger;

  ELSIF p_action = 'approve' THEN
    IF v_w.status <> 'pending' THEN
      RAISE EXCEPTION 'INVALID_STATE_TRANSITION: cannot approve withdrawal in status %', v_w.status;
    END IF;

    UPDATE public.withdrawals
    SET status = 'approved',
        reviewed_by = p_actor_id,
        reviewed_at = now(),
        updated_at = now()
    WHERE id = v_w.id
    RETURNING * INTO v_w;

  ELSIF p_action = 'reject' THEN
    IF v_w.status NOT IN ('pending', 'approved') THEN
      RAISE EXCEPTION 'INVALID_STATE_TRANSITION: cannot reject withdrawal in status %', v_w.status;
    END IF;

    UPDATE public.withdrawals
    SET status = 'rejected',
        rejection_reason = p_reason,
        reviewed_by = p_actor_id,
        reviewed_at = now(),
        updated_at = now()
    WHERE id = v_w.id
    RETURNING * INTO v_w;

    UPDATE public.wallets
    SET balance_cached = balance_cached + v_w.coins_amount,
        locked_balance = locked_balance - v_w.coins_amount,
        updated_at = now()
    WHERE user_id = v_w.user_id
    RETURNING * INTO v_wallet;

    INSERT INTO public.ledger_entries (
      user_id, entry_type, source, amount,
      balance_before, balance_after,
      locked_before, locked_after,
      reference_id, description
    )
    VALUES (
      v_w.user_id, 'unlock', 'withdrawal_refund', v_w.coins_amount,
      v_wallet.balance_cached - v_w.coins_amount, v_wallet.balance_cached,
      v_wallet.locked_balance + v_w.coins_amount, v_wallet.locked_balance,
      v_w.id::text, COALESCE(p_reason, 'Rejected withdrawal unlocked')
    )
    RETURNING * INTO v_ledger;

  ELSIF p_action = 'mark_paid' THEN
    IF v_w.status NOT IN ('pending', 'approved') THEN
      RAISE EXCEPTION 'INVALID_STATE_TRANSITION: cannot mark paid in status %', v_w.status;
    END IF;
    IF p_tx_ref IS NULL OR length(trim(p_tx_ref)) = 0 THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: tx_reference is required to mark withdrawal paid';
    END IF;

    UPDATE public.withdrawals
    SET status = 'paid',
        tx_reference = trim(p_tx_ref),
        reviewed_by = COALESCE(v_w.reviewed_by, p_actor_id),
        reviewed_at = COALESCE(v_w.reviewed_at, now()),
        paid_at = now(),
        updated_at = now()
    WHERE id = v_w.id
    RETURNING * INTO v_w;

    UPDATE public.wallets
    SET locked_balance = locked_balance - v_w.coins_amount,
        lifetime_withdrawn = lifetime_withdrawn + v_w.coins_amount,
        updated_at = now()
    WHERE user_id = v_w.user_id
    RETURNING * INTO v_wallet;

    INSERT INTO public.ledger_entries (
      user_id, entry_type, source, amount,
      balance_before, balance_after,
      locked_before, locked_after,
      reference_id, description, metadata
    )
    VALUES (
      v_w.user_id, 'settlement', 'withdrawal', v_w.coins_amount,
      v_wallet.balance_cached, v_wallet.balance_cached,
      v_wallet.locked_balance + v_w.coins_amount, v_wallet.locked_balance,
      v_w.id::text, 'Withdrawal paid ref ' || trim(p_tx_ref),
      jsonb_build_object('tx_reference', trim(p_tx_ref))
    )
    RETURNING * INTO v_ledger;

  ELSE
    RAISE EXCEPTION 'VALIDATION_ERROR: unknown withdrawal action %', p_action;
  END IF;

  RETURN jsonb_build_object(
    'withdrawal', to_jsonb(v_w),
    'wallet', to_jsonb(v_wallet),
    'ledger_entry', to_jsonb(v_ledger)
  );
END;
$$;

-- ─── Lock down RPC execution strictly to backend service_role ───────────────
REVOKE ALL ON FUNCTION public.rpc_ensure_user_and_wallet(uuid, text, text, text, text, text, text, boolean, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_wallet_credit(uuid, bigint, public.ledger_source, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_wallet_debit(uuid, bigint, public.ledger_source, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_claim_checkin(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_claim_spin(uuid, int, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_claim_mission(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_process_postback(text, text, uuid, text, bigint, jsonb, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_request_withdrawal(uuid, public.withdrawal_method, jsonb, bigint, bigint, boolean, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_transition_withdrawal(uuid, uuid, text, text, text) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.rpc_ensure_user_and_wallet(uuid, text, text, text, text, text, text, boolean, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_wallet_credit(uuid, bigint, public.ledger_source, text, text, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_wallet_debit(uuid, bigint, public.ledger_source, text, text, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_claim_checkin(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_claim_spin(uuid, int, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_claim_mission(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_process_postback(text, text, uuid, text, bigint, jsonb, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_request_withdrawal(uuid, public.withdrawal_method, jsonb, bigint, bigint, boolean, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_transition_withdrawal(uuid, uuid, text, text, text) TO service_role;
