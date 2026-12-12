-- PENDING: apply with `npx supabase db push --remote` (contains DELETE statements, so it is not
-- applied by the agent). Until applied, the retention + account-deletion cron jobs log an error.
-- Sprint 9 part 3: data removal — retention purge + account deletion (anonymize, keep ledger)

CREATE OR REPLACE FUNCTION public.rpc_purge_expired_data()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_cfg jsonb := COALESCE((SELECT value FROM public.app_config WHERE key = 'ops_config'), '{}'::jsonb);
  v_logs int; v_rl int; v_dlq int;
BEGIN
  DELETE FROM public.edge_function_logs
   WHERE created_at < now() - make_interval(days => COALESCE((v_cfg->>'log_retention_days')::int, 90));
  GET DIAGNOSTICS v_logs = ROW_COUNT;
  DELETE FROM public.rate_limits WHERE window_start < now() - interval '2 days';
  GET DIAGNOSTICS v_rl = ROW_COUNT;
  DELETE FROM public.postback_dead_letters
   WHERE status IN ('resolved', 'abandoned')
     AND created_at < now() - make_interval(days => COALESCE((v_cfg->>'dlq_retention_days')::int, 90));
  GET DIAGNOSTICS v_dlq = ROW_COUNT;
  RETURN jsonb_build_object('edge_function_logs', v_logs, 'rate_limits', v_rl, 'dead_letters', v_dlq);
END;
$$;

-- Anonymize after the grace period (or immediately when p_force by an admin / the cron).
-- Keeps ledger_entries (append-only, tax) attached to the anonymized user id.
-- Returns KYC document paths so the API can delete the storage objects.
CREATE OR REPLACE FUNCTION public.rpc_account_delete_execute(p_user_id uuid, p_actor_id uuid, p_force boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_u public.users%ROWTYPE;
  v_grace int := COALESCE((SELECT (value->>'grace_days')::int FROM public.app_config WHERE key = 'account_deletion'), 7);
  v_w record;
  v_o public.store_orders%ROWTYPE;
  v_wallet public.wallets%ROWTYPE;
  v_paths text[] := ARRAY[]::text[];
  v_closed bigint := 0;
BEGIN
  SELECT * INTO v_u FROM public.users WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: user not found'; END IF;
  IF v_u.is_deleted THEN
    RETURN jsonb_build_object('user_id', p_user_id, 'deleted', true, 'replayed', true, 'kyc_document_paths', '[]'::jsonb);
  END IF;
  IF v_u.status <> 'pending_deletion' THEN
    RAISE EXCEPTION 'INVALID_STATE_TRANSITION: request deletion first';
  END IF;
  IF NOT p_force AND v_u.deletion_requested_at > now() - make_interval(days => v_grace) THEN
    RAISE EXCEPTION 'NOT_STARTED: deletion can be confirmed after %',
      to_char((v_u.deletion_requested_at + make_interval(days => v_grace)) AT TIME ZONE 'Asia/Kathmandu', 'YYYY-MM-DD HH24:MI "NPT"');
  END IF;
  -- Money in flight must settle first.
  IF EXISTS (SELECT 1 FROM public.withdrawals WHERE user_id = p_user_id AND status IN ('approved', 'processing')) THEN
    RAISE EXCEPTION 'WITHDRAWAL_IN_PROGRESS: an approved withdrawal is being paid; try again after it completes';
  END IF;

  -- Cancel open withdrawal requests (unlocks coins).
  FOR v_w IN SELECT id FROM public.withdrawals WHERE user_id = p_user_id AND status IN ('requested', 'under_review') LOOP
    PERFORM public.rpc_withdrawal_transition(v_w.id, 'cancel', p_user_id, 'account deletion', NULL, NULL);
  END LOOP;
  -- Refund undelivered store orders.
  FOR v_o IN SELECT * FROM public.store_orders WHERE user_id = p_user_id AND status IN ('pending', 'processing') FOR UPDATE LOOP
    UPDATE public.store_orders
       SET status = 'refunded', refunded_at = now(), failure_reason = 'account deleted', updated_at = now(),
           refund_ledger_id = public.store_refund_order(v_o, 'account deleted')
     WHERE id = v_o.id;
  END LOOP;

  -- Zero the wallet with an auditable ledger entry.
  SELECT * INTO v_wallet FROM public.wallets WHERE user_id = p_user_id;
  IF FOUND AND v_wallet.locked_balance > 0 THEN
    RAISE EXCEPTION 'WITHDRAWAL_IN_PROGRESS: coins are still locked';
  END IF;
  IF FOUND AND v_wallet.balance_cached > 0 THEN
    v_closed := v_wallet.balance_cached;
    PERFORM public.rpc_wallet_debit(p_user_id, v_closed, 'account_closure', p_user_id::text,
      'account_closure:' || p_user_id::text, 'Account closed — balance forfeited', '{}'::jsonb);
  END IF;

  SELECT array_remove(ARRAY[document_front_path, document_back_path], NULL) INTO v_paths
    FROM public.kyc_profiles WHERE user_id = p_user_id;

  -- Personal data removal
  DELETE FROM public.kyc_profiles WHERE user_id = p_user_id;
  DELETE FROM public.kyc_submissions WHERE user_id = p_user_id;
  DELETE FROM public.payout_accounts WHERE user_id = p_user_id;
  DELETE FROM public.phone_verifications WHERE user_id = p_user_id;
  DELETE FROM public.user_devices WHERE user_id = p_user_id;
  DELETE FROM public.push_tokens WHERE user_id = p_user_id;
  DELETE FROM public.notifications WHERE user_id = p_user_id;
  DELETE FROM public.notification_preferences WHERE user_id = p_user_id;
  DELETE FROM public.user_tokens WHERE user_id = p_user_id;
  DELETE FROM public.otp_requests WHERE lower(email) = lower(v_u.email);
  DELETE FROM public.idempotency_keys WHERE user_id = p_user_id;
  UPDATE public.withdrawals SET payout_account_snapshot = '{}'::jsonb, account_name = NULL
   WHERE user_id = p_user_id;
  UPDATE public.store_orders SET player_tag = NULL, server_id = NULL, account_id = NULL, fields = '{}'::jsonb
   WHERE user_id = p_user_id;
  UPDATE public.playtime_sessions SET device_id_hash = NULL WHERE user_id = p_user_id;
  UPDATE public.offer_clicks SET ip = NULL, user_agent = NULL WHERE user_id = p_user_id;

  UPDATE public.users SET
    email = 'deleted+' || p_user_id::text || '@deleted.jeetyo.invalid',
    full_name = NULL, phone = NULL, phone_verified = false, password_hash = NULL,
    auth_provider_id = NULL, profile_image = NULL, referral_code = NULL,
    is_deleted = true, deleted_at = now(), updated_at = now()
  WHERE id = p_user_id;

  INSERT INTO public.audit_logs (actor_id, action, resource_type, resource_id, before_state, after_state)
  VALUES (p_actor_id, 'account.delete', 'user', p_user_id::text,
          jsonb_build_object('status', v_u.status, 'deletion_requested_at', v_u.deletion_requested_at, 'forced', p_force),
          jsonb_build_object('is_deleted', true, 'balance_forfeited', v_closed));

  RETURN jsonb_build_object('user_id', p_user_id, 'deleted', true, 'replayed', false,
    'balance_forfeited', v_closed, 'kyc_document_paths', to_jsonb(COALESCE(v_paths, ARRAY[]::text[])));
END;
$$;

-- ─── Grants ──────────────────────────────────────────────────────────────────
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.rpc_purge_expired_data()',
    'public.rpc_account_delete_execute(uuid, uuid, boolean)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;
