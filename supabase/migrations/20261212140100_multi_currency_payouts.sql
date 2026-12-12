-- Multi-currency payouts, part 2.
--
-- The coin economy is unchanged: 100 coins = Rs 1 (coin_rate.coins_per_npr).
-- Users pick a payout currency in settings; it drives what the app shows and which payout
-- methods are offered:
--   NPR → eSewa, Khalti, bank        100 coins = Rs 1  (unchanged)
--   USD → PayPal (email)          20,000 coins = $1    (~Rs 200; market ≈ Rs 148-155 → margin covers PayPal + FX fees)
--   INR → UPI ID                     200 coins = ₹1    (~Rs 2.00; peg is Rs 1.60 → 20% margin)
-- Rates live in app_config.coin_rate.currencies so they can be tuned without a deploy.
--
-- withdrawals.npr_amount keeps meaning "NPR value of the coins at the internal rate" (accounting);
-- withdrawals.payout_amount + currency is what is actually paid out.

-- ── Columns ─────────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS payout_currency text NOT NULL DEFAULT 'NPR';
DO $$ BEGIN
  ALTER TABLE public.users
    ADD CONSTRAINT users_payout_currency_check CHECK (payout_currency IN ('NPR', 'USD', 'INR'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE public.kyc_profiles
  ADD COLUMN IF NOT EXISTS paypal_email text,
  ADD COLUMN IF NOT EXISTS paypal_email_hash text,
  ADD COLUMN IF NOT EXISTS upi_id text,
  ADD COLUMN IF NOT EXISTS upi_id_hash text;
CREATE INDEX IF NOT EXISTS idx_kyc_profiles_paypal_hash
  ON public.kyc_profiles (paypal_email_hash) WHERE paypal_email_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_kyc_profiles_upi_hash
  ON public.kyc_profiles (upi_id_hash) WHERE upi_id_hash IS NOT NULL;

ALTER TABLE public.withdrawals
  ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'NPR',
  ADD COLUMN IF NOT EXISTS payout_amount numeric(14, 2);
DO $$ BEGIN
  ALTER TABLE public.withdrawals
    ADD CONSTRAINT withdrawals_currency_check CHECK (currency IN ('NPR', 'USD', 'INR'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
UPDATE public.withdrawals SET payout_amount = npr_amount WHERE payout_amount IS NULL;

ALTER TABLE public.payout_batches
  ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'NPR',
  ADD COLUMN IF NOT EXISTS total_amount numeric(14, 2);
UPDATE public.payout_batches SET total_amount = total_npr WHERE total_amount IS NULL;

-- ── Config ──────────────────────────────────────────────────────────────────────────────────
UPDATE public.app_config
SET value = value || jsonb_build_object('currencies', jsonb_build_object(
  'NPR', jsonb_build_object('coins_per_unit', COALESCE((value->>'coins_per_npr')::numeric, 100),
                            'symbol', 'Rs', 'methods', jsonb_build_array('esewa', 'khalti', 'bank')),
  'USD', jsonb_build_object('coins_per_unit', 20000, 'symbol', '$', 'methods', jsonb_build_array('paypal')),
  'INR', jsonb_build_object('coins_per_unit', 200, 'symbol', '₹', 'methods', jsonb_build_array('upi'))
)),
    updated_at = now()
WHERE key = 'coin_rate' AND NOT (value ? 'currencies');

-- Existing tiers are NPR; add USD (PayPal) and INR (UPI) tiers once.
UPDATE public.app_config
SET value = jsonb_set(value, '{tiers}', (
  SELECT jsonb_agg(CASE WHEN t ? 'currency' THEN t ELSE t || '{"currency":"NPR"}'::jsonb END)
  FROM jsonb_array_elements(COALESCE(value->'tiers', '[]'::jsonb)) t
) || '[
  {"coins": 20000,  "currency": "USD", "methods": ["paypal"], "bonus_coins": 0},
  {"coins": 50000,  "currency": "USD", "methods": ["paypal"], "bonus_coins": 0},
  {"coins": 100000, "currency": "USD", "methods": ["paypal"], "bonus_coins": 2000},
  {"coins": 200000, "currency": "USD", "methods": ["paypal"], "bonus_coins": 6000},
  {"coins": 10000,  "currency": "INR", "methods": ["upi"], "bonus_coins": 0},
  {"coins": 20000,  "currency": "INR", "methods": ["upi"], "bonus_coins": 0},
  {"coins": 50000,  "currency": "INR", "methods": ["upi"], "bonus_coins": 1000},
  {"coins": 100000, "currency": "INR", "methods": ["upi"], "bonus_coins": 3000}
]'::jsonb),
    updated_at = now()
WHERE key = 'withdrawal_config'
  AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(COALESCE(value->'tiers', '[]'::jsonb)) t WHERE t->>'currency' = 'USD'
  );

-- ── Helpers ─────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.payout_currency_for(p_method public.withdrawal_method)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path TO 'public'
AS $$
  SELECT CASE p_method::text WHEN 'paypal' THEN 'USD' WHEN 'upi' THEN 'INR' ELSE 'NPR' END;
$$;

/** Coins per 1 unit of currency (Rs 1, $1, ₹1) from app_config.coin_rate. */
CREATE OR REPLACE FUNCTION public.coins_per_currency_unit(p_currency text)
RETURNS numeric
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $$
  SELECT COALESCE(
    NULLIF((SELECT (value->'currencies'->p_currency->>'coins_per_unit')::numeric
            FROM public.app_config WHERE key = 'coin_rate'), 0),
    CASE p_currency
      WHEN 'USD' THEN 20000
      WHEN 'INR' THEN 200
      ELSE COALESCE((SELECT (value->>'coins_per_npr')::numeric FROM public.app_config WHERE key = 'coin_rate'), 100)
    END
  );
$$;

/** 'Rs 50.00' / '$1.00' / '₹50.00'; Nepali uses 'रु' for NPR. */
CREATE OR REPLACE FUNCTION public.format_payout_amount(p_currency text, p_amount numeric, p_locale text DEFAULT 'en')
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path TO 'public'
AS $$
  SELECT CASE p_currency
    WHEN 'USD' THEN '$' || to_char(p_amount, 'FM999999990.00')
    WHEN 'INR' THEN '₹' || to_char(p_amount, 'FM999999990.00')
    ELSE CASE WHEN p_locale = 'ne' THEN 'रु ' ELSE 'Rs ' END || to_char(p_amount, 'FM999999990.00')
  END;
$$;

REVOKE ALL ON FUNCTION public.payout_currency_for(public.withdrawal_method) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.coins_per_currency_unit(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.format_payout_amount(text, numeric, text) FROM PUBLIC, anon, authenticated;

-- ── KYC level: PayPal / UPI count as payout accounts ─────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.trg_kyc_profiles_level()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
DECLARE
  v_basic boolean;
BEGIN
  v_basic := NEW.phone_verified AND (
    NEW.wallet_esewa_id IS NOT NULL OR NEW.wallet_khalti_id IS NOT NULL
    OR NEW.bank_account_number_encrypted IS NOT NULL
    OR NEW.paypal_email IS NOT NULL OR NEW.upi_id IS NOT NULL
  );
  NEW.level := CASE
    WHEN v_basic AND NEW.review_status = 'verified' THEN 'verified'::public.kyc_level
    WHEN v_basic THEN 'basic'::public.kyc_level
    ELSE 'none'::public.kyc_level
  END;
  NEW.updated_at := now();
  RETURN NEW;
END;
$function$;

-- ── Fraud: shared PayPal / UPI accounts count as multi-account ───────────────────────────────
DO $$
DECLARE
  v_def text := pg_get_functiondef('public.rpc_compute_fraud_score'::regproc);
  v_old text := 'OR (v_kyc.bank_account_hash IS NOT NULL AND o.bank_account_hash = v_kyc.bank_account_hash));';
BEGIN
  IF position('paypal_email_hash' IN v_def) > 0 THEN
    RETURN;
  END IF;
  IF position(v_old IN v_def) = 0 THEN
    RAISE EXCEPTION 'rpc_compute_fraud_score changed; update the payout-account clause by hand';
  END IF;
  EXECUTE replace(v_def, v_old,
    'OR (v_kyc.bank_account_hash IS NOT NULL AND o.bank_account_hash = v_kyc.bank_account_hash)
    OR (v_kyc.paypal_email_hash IS NOT NULL AND o.paypal_email_hash = v_kyc.paypal_email_hash)
    OR (v_kyc.upi_id_hash IS NOT NULL AND o.upi_id_hash = v_kyc.upi_id_hash));');
END $$;

-- ── Withdrawal request: PayPal / UPI, currency tiers, payout amount ─────────────────────────
CREATE OR REPLACE FUNCTION public.rpc_withdrawal_request(
  p_user_id uuid, p_method withdrawal_method, p_coins bigint, p_idempotency_key text DEFAULT NULL::text)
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
  SELECT t.value INTO v_tier FROM jsonb_array_elements(COALESCE(v_cfg->'tiers', '[]'::jsonb)) AS t(value)
  WHERE (t.value->>'coins')::bigint = p_coins
    AND COALESCE(t.value->>'currency', 'NPR') = v_currency
    AND (t.value->'methods' IS NULL OR t.value->'methods' ? p_method::text)
  LIMIT 1;
  IF v_tier IS NULL THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: % coins is not an available % withdrawal amount', p_coins, p_method;
  END IF;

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

-- ── Notifications show the payout currency ───────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.trg_notify_withdrawal_status()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_title_en text; v_body_en text; v_title_ne text; v_body_ne text;
  v_amt_en text; v_amt_ne text; v_method text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;

  v_amt_en := public.format_payout_amount(NEW.currency, COALESCE(NEW.payout_amount, NEW.npr_amount), 'en');
  v_amt_ne := public.format_payout_amount(NEW.currency, COALESCE(NEW.payout_amount, NEW.npr_amount), 'ne');
  v_method := CASE NEW.method::text
    WHEN 'esewa' THEN 'eSewa' WHEN 'khalti' THEN 'Khalti' WHEN 'paypal' THEN 'PayPal'
    WHEN 'upi' THEN 'UPI' ELSE 'bank' END;

  CASE NEW.status::text
    WHEN 'requested' THEN
      v_title_en := 'Withdrawal requested';
      v_body_en := 'We received your request for ' || v_amt_en || '. ' || NEW.coins_amount || ' coins are on hold.';
      v_title_ne := 'निकासी अनुरोध प्राप्त';
      v_body_ne := v_amt_ne || ' को अनुरोध प्राप्त भयो। ' || NEW.coins_amount || ' सिक्का होल्डमा छन्।';
    WHEN 'under_review' THEN
      v_title_en := 'Withdrawal under review';
      v_body_en := 'Your withdrawal needs a quick manual review. This usually takes under 24 hours.';
      v_title_ne := 'निकासी समीक्षामा';
      v_body_ne := 'तपाईंको निकासीको छोटो समीक्षा हुँदैछ। सामान्यतया २४ घण्टाभित्र हुन्छ।';
    WHEN 'approved' THEN
      v_title_en := 'Withdrawal approved';
      v_body_en := 'Your withdrawal of ' || v_amt_en || ' was approved and will be paid soon.';
      v_title_ne := 'निकासी स्वीकृत';
      v_body_ne := 'तपाईंको ' || v_amt_ne || ' को निकासी स्वीकृत भयो र चाँडै भुक्तानी हुनेछ।';
    WHEN 'processing' THEN
      v_title_en := 'Payment on the way';
      v_body_en := v_amt_en || ' is being sent to your ' || v_method || ' account.';
      v_title_ne := 'भुक्तानी प्रक्रियामा';
      v_body_ne := v_amt_ne || ' तपाईंको ' || v_method || ' खातामा पठाइँदैछ।';
    WHEN 'paid' THEN
      v_title_en := 'Withdrawal paid';
      v_body_en := v_amt_en || ' has been sent to your account.'
        || CASE WHEN NEW.bonus_coins > 0 THEN ' Bonus: ' || NEW.bonus_coins || ' coins!' ELSE '' END;
      v_title_ne := 'निकासी भुक्तानी भयो';
      v_body_ne := v_amt_ne || ' तपाईंको खातामा पठाइयो।'
        || CASE WHEN NEW.bonus_coins > 0 THEN ' बोनस: ' || NEW.bonus_coins || ' सिक्का!' ELSE '' END;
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
    WHEN 'failed' THEN
      v_title_en := 'Payment failed';
      v_body_en := 'We could not send your payment' || COALESCE(': ' || NEW.rejection_reason, '.') || ' Coins were returned to your wallet.';
      v_title_ne := 'भुक्तानी असफल';
      v_body_ne := 'भुक्तानी पठाउन सकिएन' || COALESCE(': ' || NEW.rejection_reason, '।') || ' सिक्का वालेटमा फिर्ता गरियो।';
    ELSE
      RETURN NEW;
  END CASE;

  BEGIN
    PERFORM public.queue_notification(
      NEW.user_id, 'withdrawal_update', v_title_en, v_body_en,
      jsonb_build_object('withdrawal_id', NEW.id, 'status', NEW.status, 'coins_amount', NEW.coins_amount,
        'npr_amount', NEW.npr_amount, 'currency', NEW.currency, 'payout_amount', NEW.payout_amount),
      v_title_ne, v_body_ne,
      'withdrawal:' || NEW.id || ':' || NEW.status
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'withdrawal notification failed for %: %', NEW.id, SQLERRM;
  END;
  RETURN NEW;
END;
$function$;

-- ── Payout batches: one method → one currency ────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.payout_batch_items(p_batch_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'withdrawal_id', w.id,
    'user_email', u.email,
    'method', w.method,
    'account_id', w.payout_account_snapshot->>'account_id',
    'account_number_encrypted', w.payout_account_snapshot->>'account_number_encrypted',
    'bank_name', w.payout_account_snapshot->>'bank_name',
    'account_name', w.account_name,
    'amount_npr', w.npr_amount,
    'currency', w.currency,
    'amount', COALESCE(w.payout_amount, w.npr_amount),
    'status', w.status
  ) ORDER BY w.approved_at, w.created_at), '[]'::jsonb)
  FROM public.withdrawals w JOIN public.users u ON u.id = w.user_id
  WHERE w.batch_id = p_batch_id;
$function$;

CREATE OR REPLACE FUNCTION public.rpc_create_payout_batch(p_method withdrawal_method, p_actor_id uuid, p_limit integer DEFAULT 500)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_ids uuid[];
  v_id uuid;
  v_batch public.payout_batches%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = p_actor_id AND role IN ('admin', 'super_admin')) THEN
    RAISE EXCEPTION 'FORBIDDEN: admin role required';
  END IF;

  SELECT array_agg(id ORDER BY approved_at, created_at) INTO v_ids FROM (
    SELECT id, approved_at, created_at FROM public.withdrawals
    WHERE method = p_method AND status = 'approved'
    ORDER BY approved_at, created_at
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 500), 1), 2000)
    FOR UPDATE SKIP LOCKED
  ) s;
  IF v_ids IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND: no approved % withdrawals to export', p_method;
  END IF;

  INSERT INTO public.payout_batches (method, status, created_by, currency)
  VALUES (p_method, 'draft', p_actor_id, public.payout_currency_for(p_method))
  RETURNING * INTO v_batch;

  FOREACH v_id IN ARRAY v_ids LOOP
    PERFORM public.rpc_withdrawal_transition(v_id, 'process', p_actor_id, NULL, NULL, 'batch ' || v_batch.id);
  END LOOP;
  UPDATE public.withdrawals SET batch_id = v_batch.id WHERE id = ANY (v_ids);

  UPDATE public.payout_batches
  SET status = 'exported',
      count = array_length(v_ids, 1),
      total_npr = (SELECT COALESCE(sum(npr_amount), 0) FROM public.withdrawals WHERE id = ANY (v_ids)),
      total_amount = (SELECT COALESCE(sum(COALESCE(payout_amount, npr_amount)), 0) FROM public.withdrawals WHERE id = ANY (v_ids))
  WHERE id = v_batch.id RETURNING * INTO v_batch;

  RETURN jsonb_build_object('batch', to_jsonb(v_batch), 'items', public.payout_batch_items(v_batch.id));
END;
$function$;
