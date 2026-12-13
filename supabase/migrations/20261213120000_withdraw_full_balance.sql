-- Withdraw the whole balance.
--
-- Product decision (2026-12-13): the withdraw screen no longer offers fixed
-- amounts. A request withdraws everything the user has (p_coins NULL = the
-- full available balance, read under the wallet lock so nothing earned in
-- between is left behind). A specific amount is still accepted for older apps.
--
-- withdrawal_config.tiers keep two jobs, per currency and method:
-- * the smallest tier is the minimum withdrawal;
-- * the largest tier the amount reaches gives its bonus_coins.

CREATE OR REPLACE FUNCTION public.rpc_withdrawal_request(p_user_id uuid, p_method withdrawal_method, p_coins bigint, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_user public.users%ROWTYPE;
  v_kyc public.kyc_profiles%ROWTYPE;
  v_wallet public.wallets%ROWTYPE;
  v_w public.withdrawals%ROWTYPE;
  v_cfg jsonb;
  v_fcfg jsonb;
  v_tier jsonb;
  v_min bigint;
  v_fraud jsonb;
  v_score int;
  v_review int;
  v_reject int;
  v_open int;
  v_today int;
  v_rate numeric;
  v_currency text;
  v_unit_rate numeric;
  v_snapshot jsonb;
  v_hash text;
  v_last4 text;
  v_name text;
BEGIN
  IF EXISTS (SELECT 1 FROM public.feature_flags WHERE key = 'withdrawals_enabled' AND NOT enabled)
     OR EXISTS (SELECT 1 FROM public.feature_flags WHERE key = 'maintenance_mode' AND enabled) THEN
    RAISE EXCEPTION 'FORBIDDEN: withdrawals are temporarily unavailable';
  END IF;

  SELECT * INTO v_user FROM public.users WHERE id = p_user_id AND NOT is_deleted;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: user not found';
  END IF;
  IF v_user.status = 'banned' THEN RAISE EXCEPTION 'ACCOUNT_BANNED: account is banned';
  ELSIF v_user.status = 'suspended' THEN RAISE EXCEPTION 'ACCOUNT_SUSPENDED: account is suspended';
  ELSIF v_user.status = 'pending_deletion' THEN RAISE EXCEPTION 'ACCOUNT_PENDING_DELETION: cancel account deletion before withdrawing';
  END IF;

  SELECT * INTO v_wallet FROM public.wallets WHERE user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: wallet not found';
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_w FROM public.withdrawals WHERE user_id = p_user_id AND idempotency_key = p_idempotency_key;
    IF FOUND THEN
      RETURN jsonb_build_object('replayed', true, 'withdrawal', to_jsonb(v_w), 'wallet', to_jsonb(v_wallet));
    END IF;
  END IF;

  -- Withdraw everything: the balance as it is now, under the wallet lock.
  IF p_coins IS NULL THEN
    p_coins := v_wallet.balance_cached;
  END IF;

  SELECT * INTO v_kyc FROM public.kyc_profiles WHERE user_id = p_user_id;
  IF NOT FOUND OR v_kyc.level = 'none' THEN
    RAISE EXCEPTION 'KYC_REQUIRED: verify your phone and add a payout account first';
  END IF;
  IF p_method = 'esewa' AND v_kyc.wallet_esewa_id IS NOT NULL THEN
    v_hash := v_kyc.wallet_esewa_hash; v_last4 := right(v_kyc.wallet_esewa_id, 4); v_name := v_kyc.full_name;
    v_snapshot := jsonb_build_object('method', 'esewa', 'account_id', v_kyc.wallet_esewa_id);
  ELSIF p_method = 'khalti' AND v_kyc.wallet_khalti_id IS NOT NULL THEN
    v_hash := v_kyc.wallet_khalti_hash; v_last4 := right(v_kyc.wallet_khalti_id, 4); v_name := v_kyc.full_name;
    v_snapshot := jsonb_build_object('method', 'khalti', 'account_id', v_kyc.wallet_khalti_id);
  ELSIF p_method = 'bank' AND v_kyc.bank_account_number_encrypted IS NOT NULL THEN
    v_hash := v_kyc.bank_account_hash; v_last4 := v_kyc.bank_account_last4; v_name := v_kyc.bank_account_name;
    v_snapshot := jsonb_build_object('method', 'bank', 'bank_name', v_kyc.bank_name,
      'account_name', v_kyc.bank_account_name,
      'account_number_encrypted', v_kyc.bank_account_number_encrypted);
  ELSIF p_method = 'paypal' AND v_kyc.paypal_email IS NOT NULL THEN
    v_hash := v_kyc.paypal_email_hash; v_last4 := right(split_part(v_kyc.paypal_email, '@', 1), 4); v_name := v_kyc.full_name;
    v_snapshot := jsonb_build_object('method', 'paypal', 'account_id', v_kyc.paypal_email);
  ELSIF p_method = 'upi' AND v_kyc.upi_id IS NOT NULL THEN
    v_hash := v_kyc.upi_id_hash; v_last4 := right(split_part(v_kyc.upi_id, '@', 1), 4); v_name := v_kyc.full_name;
    v_snapshot := jsonb_build_object('method', 'upi', 'account_id', v_kyc.upi_id);
  ELSE
    RAISE EXCEPTION 'KYC_REQUIRED: add a % payout account first', p_method;
  END IF;

  v_currency := public.payout_currency_for(p_method);
  v_snapshot := v_snapshot || jsonb_build_object('currency', v_currency);

  SELECT value INTO v_cfg FROM public.app_config WHERE key = 'withdrawal_config';
  v_cfg := COALESCE(v_cfg, '{}'::jsonb);

  -- Minimum = smallest tier for this currency + method.
  SELECT min((t.value->>'coins')::bigint) INTO v_min
  FROM jsonb_array_elements(COALESCE(v_cfg->'tiers', '[]'::jsonb)) AS t(value)
  WHERE COALESCE(t.value->>'currency', 'NPR') = v_currency
    AND (t.value->'methods' IS NULL OR t.value->'methods' ? p_method::text);
  IF v_min IS NULL THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: % withdrawals are not available', p_method;
  END IF;
  IF p_coins IS NULL OR p_coins <= 0 OR p_coins < v_min THEN
    RAISE EXCEPTION 'INSUFFICIENT_BALANCE: the minimum withdrawal is % coins', v_min;
  END IF;

  -- Bonus = the largest tier the amount reaches.
  SELECT t.value INTO v_tier FROM jsonb_array_elements(COALESCE(v_cfg->'tiers', '[]'::jsonb)) AS t(value)
  WHERE (t.value->>'coins')::bigint <= p_coins
    AND COALESCE(t.value->>'currency', 'NPR') = v_currency
    AND (t.value->'methods' IS NULL OR t.value->'methods' ? p_method::text)
  ORDER BY (t.value->>'coins')::bigint DESC
  LIMIT 1;

  SELECT count(*) FILTER (WHERE status IN ('requested', 'under_review', 'approved', 'processing')),
         count(*) FILTER (WHERE (requested_at AT TIME ZONE 'Asia/Kathmandu')::date = (now() AT TIME ZONE 'Asia/Kathmandu')::date
                            AND status NOT IN ('cancelled'))
  INTO v_open, v_today
  FROM public.withdrawals WHERE user_id = p_user_id;
  IF v_open >= COALESCE((v_cfg->>'max_open_requests')::int, 1) THEN
    RAISE EXCEPTION 'WITHDRAWAL_IN_PROGRESS: you already have a withdrawal in progress';
  END IF;
  IF v_today >= COALESCE((v_cfg->>'max_requests_per_day')::int, 1) THEN
    RAISE EXCEPTION 'DAILY_CAP_REACHED: daily withdrawal limit reached';
  END IF;

  IF v_wallet.balance_cached < p_coins THEN
    RAISE EXCEPTION 'INSUFFICIENT_BALANCE: available % < required %', v_wallet.balance_cached, p_coins;
  END IF;

  v_fraud := public.rpc_compute_fraud_score(p_user_id);
  v_score := (v_fraud->>'score')::int;
  SELECT value INTO v_fcfg FROM public.app_config WHERE key = 'fraud_config';
  v_review := COALESCE((v_fcfg->>'review_score')::int, 70);
  v_reject := COALESCE((v_fcfg->>'reject_score')::int, 90);

  v_rate := public.coins_per_currency_unit('NPR');
  v_unit_rate := public.coins_per_currency_unit(v_currency);

  INSERT INTO public.withdrawals (
    user_id, method, payout_account_snapshot, coins_amount, npr_amount, currency, payout_amount, status,
    fraud_score_snapshot, fraud_reasons, account_id_hash, account_last4, account_name,
    bonus_coins, idempotency_key, requested_at
  ) VALUES (
    p_user_id, p_method, v_snapshot, p_coins, round(p_coins / v_rate, 2), v_currency,
    round(p_coins / v_unit_rate, 2), 'requested',
    v_score, v_fraud->'reasons', v_hash, v_last4, v_name,
    COALESCE((v_tier->>'bonus_coins')::int, 0), p_idempotency_key, now()
  ) RETURNING * INTO v_w;

  PERFORM public.lock_coins(
    p_user_id, p_coins, 'withdrawal', v_w.id::text, 'withdrawal_lock:' || v_w.id::text,
    'Locked for ' || p_method::text || ' withdrawal',
    jsonb_build_object('withdrawal_id', v_w.id, 'npr_amount', v_w.npr_amount,
      'currency', v_w.currency, 'payout_amount', v_w.payout_amount)
  );
  PERFORM public.withdrawal_log_event(v_w.id, NULL, 'requested', p_user_id, 'user', NULL);

  IF v_score >= v_reject THEN
    UPDATE public.withdrawals
    SET status = 'rejected', rejected_at = now(), updated_at = now(),
        rejection_reason = 'Automatically rejected by risk checks'
    WHERE id = v_w.id RETURNING * INTO v_w;
    PERFORM public.withdrawal_unlock(v_w, 'rejected');
    PERFORM public.withdrawal_log_event(v_w.id, 'requested', 'rejected', NULL, 'system',
      'auto-reject: fraud score ' || v_score);
    INSERT INTO public.fraud_flags (user_id, flag_type, severity, details)
    VALUES (p_user_id, 'withdrawal_auto_rejected', 'critical',
      jsonb_build_object('withdrawal_id', v_w.id, 'fraud', v_fraud));
  ELSIF v_score >= v_review THEN
    UPDATE public.withdrawals SET status = 'under_review', updated_at = now()
    WHERE id = v_w.id RETURNING * INTO v_w;
    PERFORM public.withdrawal_log_event(v_w.id, 'requested', 'under_review', NULL, 'system',
      'auto-review: fraud score ' || v_score);
    INSERT INTO public.fraud_flags (user_id, flag_type, severity, details)
    VALUES (p_user_id, 'withdrawal_review', public.fraud_severity_for(v_score),
      jsonb_build_object('withdrawal_id', v_w.id, 'fraud', v_fraud));
  END IF;

  SELECT * INTO v_wallet FROM public.wallets WHERE user_id = p_user_id;
  RETURN jsonb_build_object('replayed', false, 'withdrawal', to_jsonb(v_w), 'wallet', to_jsonb(v_wallet), 'fraud', v_fraud);
END;
$function$;
