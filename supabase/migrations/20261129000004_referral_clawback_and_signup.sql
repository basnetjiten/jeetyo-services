-- 20261129000004_referral_clawback_and_signup.sql
-- Sprint 5 hardening:
-- 1. Commission clawback: when a referee's credit is reversed (provider chargeback),
--    the referrer's commission on that credit is reversed proportionally. Uses the
--    existing reversal semantics (floor at 0, shortfall → user_flags + needs_review).
-- 2. Signup referrals: users created with referred_by (auth trigger / rpc_ensure_user_and_wallet)
--    get their referral row + referee bonus automatically once their wallet exists.

-- ─── 1. Commission clawback ────────────────────────────────────────────────────
ALTER TABLE public.referral_commissions
  ADD COLUMN IF NOT EXISTS clawed_back_coins bigint NOT NULL DEFAULT 0;

DO $$ BEGIN
  ALTER TABLE public.referral_commissions
    ADD CONSTRAINT referral_commissions_clawback_le_coins CHECK (clawed_back_coins BETWEEN 0 AND coins);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Resolves the original credit a reversal refers to:
--   metadata.original_ledger_id, else the postback idempotency convention
--   'postback:reversal:<provider>:<tx>' ↔ credit 'postback:<provider>:<tx>'.
CREATE OR REPLACE FUNCTION public.referral_clawback_for_reversal(
  p_user_id uuid,
  p_source public.ledger_source,
  p_reversal_key text,
  p_requested_coins bigint,
  p_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_orig public.ledger_entries%ROWTYPE;
  v_orig_id uuid;
  v_commission public.referral_commissions%ROWTYPE;
  v_claw bigint;
BEGIN
  IF p_source = 'referral' OR p_requested_coins IS NULL OR p_requested_coins <= 0 THEN
    RETURN 0;
  END IF;

  IF COALESCE(p_metadata->>'original_ledger_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_orig_id := (p_metadata->>'original_ledger_id')::uuid;
    SELECT * INTO v_orig FROM public.ledger_entries
    WHERE id = v_orig_id AND user_id = p_user_id AND entry_type = 'credit';
  ELSIF p_reversal_key LIKE 'postback:reversal:%' THEN
    SELECT * INTO v_orig FROM public.ledger_entries
    WHERE user_id = p_user_id AND source = p_source AND entry_type = 'credit'
      AND idempotency_key = 'postback:' || substr(p_reversal_key, length('postback:reversal:') + 1);
  END IF;

  IF v_orig.id IS NULL THEN
    RETURN 0;
  END IF;

  SELECT * INTO v_commission FROM public.referral_commissions
  WHERE source_ledger_id = v_orig.id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 0;
  END IF;

  -- Proportional to the reversed share of the original credit, capped at what is left
  v_claw := LEAST(
    floor(v_commission.coins * LEAST(p_requested_coins, v_orig.amount)::numeric / v_orig.amount)::bigint,
    v_commission.coins - v_commission.clawed_back_coins
  );
  IF v_claw <= 0 THEN
    RETURN 0;
  END IF;

  UPDATE public.referral_commissions
  SET clawed_back_coins = clawed_back_coins + v_claw
  WHERE id = v_commission.id;

  UPDATE public.referrals
  SET total_commission_coins = GREATEST(0, total_commission_coins - v_claw)
  WHERE referrer_id = v_commission.referrer_id AND referred_id = v_commission.referred_id;

  -- source='referral' → the nested reversal does not recurse into another clawback
  PERFORM public.rpc_process_postback_reversal(
    v_commission.referrer_id,
    v_claw,
    'referral',
    v_commission.id::text,
    'referral_clawback:' || COALESCE(p_reversal_key, v_orig.id::text),
    'Referral commission reversed',
    jsonb_build_object(
      'kind', 'commission_clawback',
      'commission_id', v_commission.id,
      'source_ledger_id', v_orig.id,
      'referred_id', v_commission.referred_id
    )
  );

  PERFORM public.queue_notification(
    v_commission.referrer_id, 'referral_commission',
    'Commission reversed',
    v_claw || ' coins were reversed because your friend''s reward was cancelled by the provider.',
    jsonb_build_object('commission_id', v_commission.id, 'coins', -v_claw, 'event', 'clawback'),
    'कमिसन फिर्ता गरियो',
    'प्रदायकले तपाईंको साथीको इनाम रद्द गरेकाले ' || v_claw || ' सिक्का फिर्ता गरियो।',
    'referral_clawback:' || v_commission.id || ':' || COALESCE(p_reversal_key, '')
  );

  RETURN v_claw;
END;
$$;

-- rpc_process_postback_reversal: body identical to sprint2 + clawback hook at the end.
CREATE OR REPLACE FUNCTION public.rpc_process_postback_reversal(
  p_user_id uuid,
  p_amount bigint,
  p_source public.ledger_source DEFAULT 'offerwall',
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
  v_flag public.user_flags%ROWTYPE;
  v_debit bigint;
  v_shortfall bigint;
  v_clawed bigint := 0;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: reversal amount must be positive';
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
        'wallet', to_jsonb(v_wallet),
        'debited_coins', v_existing.amount,
        'shortfall_coins', 0,
        'negative_adjustment_flagged', false
      );
    END IF;
  END IF;

  v_debit := LEAST(v_wallet.balance_cached, p_amount);
  v_shortfall := GREATEST(0, p_amount - v_wallet.balance_cached);

  IF v_debit > 0 THEN
    UPDATE public.wallets
    SET balance_cached = balance_cached - v_debit,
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
      p_user_id, 'reversal', p_source, v_debit,
      v_wallet.balance_cached + v_debit, v_wallet.balance_cached,
      v_wallet.locked_balance, v_wallet.locked_balance,
      p_reference_id, p_idempotency_key,
      COALESCE(p_description, 'Postback reversal'),
      COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object(
        'requested_reversal_coins', p_amount,
        'debited_coins', v_debit,
        'shortfall_coins', v_shortfall,
        'negative_adjustment', (v_shortfall > 0)
      )
    )
    RETURNING * INTO v_ledger;
  END IF;

  IF v_shortfall > 0 THEN
    UPDATE public.users
    SET needs_review = true,
        review_reason = COALESCE(review_reason, 'negative_adjustment: insufficient balance on postback reversal'),
        negative_adjustment_coins = negative_adjustment_coins + v_shortfall,
        updated_at = now()
    WHERE id = p_user_id;

    INSERT INTO public.user_flags (
      user_id, flag_type, amount_coins, reference_id, reason, metadata
    )
    VALUES (
      p_user_id,
      'negative_adjustment',
      v_shortfall,
      p_reference_id,
      'Insufficient balance during postback reversal; wallet floored at 0',
      COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object(
        'requested_reversal_coins', p_amount,
        'debited_coins', v_debit,
        'shortfall_coins', v_shortfall,
        'source', p_source
      )
    )
    RETURNING * INTO v_flag;
  END IF;

  -- Referral clawback on the full requested amount (commission was paid on the full
  -- credit, even if the referee's wallet could only cover part of the reversal).
  -- Without an idempotency key a replay can't be detected, so clawback is skipped.
  IF p_source <> 'referral' AND p_idempotency_key IS NOT NULL THEN
    BEGIN
      v_clawed := public.referral_clawback_for_reversal(
        p_user_id, p_source, p_idempotency_key, p_amount, COALESCE(p_metadata, '{}'::jsonb)
      );
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'referral clawback failed for %: %', p_idempotency_key, SQLERRM;
    END;
  END IF;

  RETURN jsonb_build_object(
    'replayed', false,
    'ledger_entry', CASE WHEN v_ledger.id IS NOT NULL THEN to_jsonb(v_ledger) ELSE NULL END,
    'wallet', to_jsonb(v_wallet),
    'user_flag', CASE WHEN v_flag.id IS NOT NULL THEN to_jsonb(v_flag) ELSE NULL END,
    'debited_coins', v_debit,
    'shortfall_coins', v_shortfall,
    'negative_adjustment_flagged', (v_shortfall > 0),
    'referral_clawback_coins', v_clawed
  );
END;
$$;

-- ─── 2. Signup-time referrals ──────────────────────────────────────────────────
-- Fires when a wallet is created. If the user signed up with a referral code
-- (users.referred_by set), run the same validated path as POST /referrals/apply.
-- Invalid referrals (self, disabled, inactive referrer) clear referred_by so the
-- account can still apply a valid code later. Never blocks signup.
CREATE OR REPLACE FUNCTION public.trg_complete_signup_referral()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_referrer_id uuid;
  v_code text;
BEGIN
  SELECT u.referred_by INTO v_referrer_id FROM public.users u WHERE u.id = NEW.user_id;
  IF v_referrer_id IS NULL
     OR EXISTS (SELECT 1 FROM public.referrals WHERE referred_id = NEW.user_id) THEN
    RETURN NEW;
  END IF;

  SELECT referral_code INTO v_code FROM public.users WHERE id = v_referrer_id;

  BEGIN
    PERFORM public.rpc_apply_referral(NEW.user_id, v_code);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'signup referral for % not applied: %', NEW.user_id, SQLERRM;
    UPDATE public.users SET referred_by = NULL, updated_at = now() WHERE id = NEW.user_id;
  END;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_wallets_complete_signup_referral ON public.wallets;
CREATE TRIGGER trg_wallets_complete_signup_referral
  AFTER INSERT ON public.wallets
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_complete_signup_referral();

-- Backfill: existing users with referred_by but no referral row (pre-Sprint 5 signups)
DO $$
DECLARE
  v_row record;
BEGIN
  FOR v_row IN
    SELECT u.id, r.referral_code
    FROM public.users u
    JOIN public.users r ON r.id = u.referred_by
    JOIN public.wallets w ON w.user_id = u.id
    WHERE NOT EXISTS (SELECT 1 FROM public.referrals x WHERE x.referred_id = u.id)
  LOOP
    BEGIN
      PERFORM public.rpc_apply_referral(v_row.id, v_row.referral_code);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'backfill referral for % skipped: %', v_row.id, SQLERRM;
    END;
  END LOOP;
END;
$$;

-- ─── 3. Privileges ─────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.referral_clawback_for_reversal(uuid, public.ledger_source, text, bigint, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_process_postback_reversal(uuid, bigint, public.ledger_source, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_complete_signup_referral() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_process_postback_reversal(uuid, bigint, public.ledger_source, text, text, text, jsonb) TO service_role;
