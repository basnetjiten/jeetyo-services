-- Sprint 8 part 2: Store / Leaderboard / Quest RPCs (service_role only).
--   rpc_store_order_create     ← Edge Function store-order (debits immediately)
--   rpc_store_order_action     ← Edge Function store-admin + admin API (audited in SQL)
--   rpc_leaderboard_recalculate← apps/cron hourly
--   rpc_leaderboard_rollover   ← apps/cron (closes expired boards, pays prizes, opens next)
--   rpc_leaderboard_close / rpc_leaderboard_view
--   rpc_quest_list / rpc_quest_claim ← API + Edge Function quest-claim

-- ─── Store ───────────────────────────────────────────────────────────────────
-- Validates submitted fields against item.required_fields; returns only declared keys.
CREATE OR REPLACE FUNCTION public.store_validate_fields(p_spec jsonb, p_fields jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path = public AS $$
DECLARE
  f jsonb;
  k text;
  v text;
  v_out jsonb := '{}'::jsonb;
BEGIN
  FOR f IN SELECT value FROM jsonb_array_elements(COALESCE(p_spec, '[]'::jsonb)) LOOP
    k := f->>'key';
    CONTINUE WHEN k IS NULL;
    v := NULLIF(trim(COALESCE(p_fields->>k, '')), '');
    IF v IS NULL THEN
      IF COALESCE((f->>'required')::boolean, true) THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: % is required', k;
      END IF;
      CONTINUE;
    END IF;
    IF length(v) > 100 THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: % is too long', k;
    END IF;
    IF f ? 'pattern' AND v !~ (f->>'pattern') THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: % is invalid', k;
    END IF;
    v_out := v_out || jsonb_build_object(k, v);
  END LOOP;
  RETURN v_out;
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_store_order_create(
  p_user_id uuid,
  p_item_id uuid,
  p_quantity int DEFAULT 1,
  p_fields jsonb DEFAULT '{}'::jsonb,
  p_idempotency_key text DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_cfg jsonb;
  v_item public.store_items%ROWTYPE;
  v_order public.store_orders%ROWTYPE;
  v_fields jsonb;
  v_total bigint;
  v_id uuid := gen_random_uuid();
  v_debit jsonb;
  v_today int;
  v_fraud int;
BEGIN
  PERFORM public.assert_user_active(p_user_id);

  IF p_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_order FROM public.store_orders WHERE user_id = p_user_id AND idempotency_key = p_idempotency_key;
    IF FOUND THEN
      RETURN jsonb_build_object('order', to_jsonb(v_order), 'replayed', true);
    END IF;
  END IF;

  SELECT * INTO v_item FROM public.store_items WHERE id = p_item_id AND active;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: store item not found'; END IF;
  IF p_quantity IS NULL OR p_quantity < 1 OR p_quantity > v_item.max_quantity THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: quantity must be between 1 and %', v_item.max_quantity;
  END IF;

  SELECT value INTO v_cfg FROM public.app_config WHERE key = 'store_config';
  v_cfg := COALESCE(v_cfg, '{}'::jsonb);
  SELECT COALESCE(fraud_score, 0) INTO v_fraud FROM public.users WHERE id = p_user_id;
  IF v_fraud >= COALESCE((v_cfg->>'max_fraud_score')::int, 90) THEN
    RAISE EXCEPTION 'FORBIDDEN: store is unavailable for this account';
  END IF;

  v_fields := public.store_validate_fields(v_item.required_fields, COALESCE(p_fields, '{}'::jsonb));

  -- Serialize a user's orders (daily cap + idempotency race); wallet row lock prevents double-spend.
  PERFORM pg_advisory_xact_lock(hashtextextended('store_order:' || p_user_id::text, 0));
  IF p_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_order FROM public.store_orders WHERE user_id = p_user_id AND idempotency_key = p_idempotency_key;
    IF FOUND THEN
      RETURN jsonb_build_object('order', to_jsonb(v_order), 'replayed', true);
    END IF;
  END IF;
  SELECT count(*) INTO v_today FROM public.store_orders
   WHERE user_id = p_user_id AND public.npt_date(requested_at) = public.npt_date(now());
  IF v_today >= COALESCE((v_cfg->>'max_orders_per_day')::int, 10) THEN
    RAISE EXCEPTION 'DAILY_CAP_REACHED: daily store order limit reached';
  END IF;

  v_total := v_item.coins_price * p_quantity;
  -- Debit immediately (raises INSUFFICIENT_BALANCE); idempotent per order id.
  v_debit := public.rpc_wallet_debit(
    p_user_id, v_total, 'store_order', v_id::text, 'store_order:' || v_id::text,
    format('Store: %s × %s', v_item.title_en, p_quantity),
    jsonb_build_object('item_id', v_item.id, 'quantity', p_quantity, 'sku', v_item.external_sku));

  INSERT INTO public.store_orders (id, user_id, item_id, quantity, unit_price, coins_spent,
    player_tag, server_id, account_id, fields, item_snapshot, status, idempotency_key, debit_ledger_id)
  VALUES (v_id, p_user_id, v_item.id, p_quantity, v_item.coins_price, v_total,
    v_fields->>'player_tag', v_fields->>'server_id', v_fields->>'account_id', v_fields,
    jsonb_build_object('title_en', v_item.title_en, 'title_ne', v_item.title_ne, 'category', v_item.category,
                       'provider', v_item.provider, 'external_sku', v_item.external_sku, 'npr_value', v_item.npr_value),
    'pending', p_idempotency_key, NULLIF(v_debit->'ledger_entry'->>'id', '')::uuid)
  RETURNING * INTO v_order;

  PERFORM public.rpc_update_mission_progress(p_user_id, 'spend_coins', LEAST(v_total, 2147483647)::int);

  PERFORM public.queue_notification(
    p_user_id, 'store_order',
    'Order received', format('%s — we''ll deliver it within 24 hours.', v_item.title_en),
    jsonb_build_object('order_id', v_order.id, 'status', 'pending'),
    'अर्डर प्राप्त भयो', format('%s — २४ घण्टाभित्र पठाइनेछ।', COALESCE(v_item.title_ne, v_item.title_en)),
    'store_order:' || v_order.id || ':pending');

  RETURN jsonb_build_object('order', to_jsonb(v_order), 'wallet', v_debit->'wallet', 'replayed', false);
END;
$$;

-- Refund without touching lifetime_earned or triggering referral commission. Idempotent.
CREATE OR REPLACE FUNCTION public.store_refund_order(p_order public.store_orders, p_reason text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_key text := 'store_refund:' || p_order.id::text;
  v_id uuid;
  v_w public.wallets%ROWTYPE;
BEGIN
  SELECT * INTO v_w FROM public.wallets WHERE user_id = p_order.user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: wallet not found'; END IF;

  SELECT id INTO v_id FROM public.ledger_entries
   WHERE user_id = p_order.user_id AND source = 'store_refund' AND idempotency_key = v_key;
  IF FOUND THEN RETURN v_id; END IF;

  UPDATE public.wallets SET balance_cached = balance_cached + p_order.coins_spent, updated_at = now()
   WHERE user_id = p_order.user_id RETURNING * INTO v_w;

  INSERT INTO public.ledger_entries (user_id, entry_type, source, amount, balance_before, balance_after,
    locked_before, locked_after, reference_id, idempotency_key, description, metadata)
  VALUES (p_order.user_id, 'credit', 'store_refund', p_order.coins_spent,
    v_w.balance_cached - p_order.coins_spent, v_w.balance_cached, v_w.locked_balance, v_w.locked_balance,
    p_order.id::text, v_key, 'Store refund: ' || COALESCE(p_order.item_snapshot->>'title_en', 'order'),
    jsonb_build_object('order_id', p_order.id, 'reason', p_reason))
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Admin state machine: process | fulfill | fail | refund. Role re-checked here; audited here.
CREATE OR REPLACE FUNCTION public.rpc_store_order_action(
  p_order_id uuid,
  p_action text,
  p_actor_id uuid,
  p_fulfillment_ref text DEFAULT NULL,
  p_reason text DEFAULT NULL,
  p_notes text DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_role public.user_role;
  v_o public.store_orders%ROWTYPE;
  v_before jsonb;
  v_target public.store_order_status;
  v_refund uuid;
  v_ref text := NULLIF(trim(COALESCE(p_fulfillment_ref, '')), '');
  v_reason text := NULLIF(trim(COALESCE(p_reason, '')), '');
  v_title text;
  v_title_ne text;
BEGIN
  SELECT role INTO v_role FROM public.users WHERE id = p_actor_id;
  IF v_role IS NULL OR v_role NOT IN ('admin', 'super_admin') THEN
    RAISE EXCEPTION 'FORBIDDEN: admin role required';
  END IF;

  v_target := CASE p_action
    WHEN 'process' THEN 'processing' WHEN 'fulfill' THEN 'fulfilled'
    WHEN 'fail' THEN 'failed' WHEN 'refund' THEN 'refunded' END;
  IF v_target IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: action must be process, fulfill, fail or refund';
  END IF;

  SELECT * INTO v_o FROM public.store_orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: store order not found'; END IF;

  IF v_o.status = v_target THEN
    RETURN jsonb_build_object('order', to_jsonb(v_o), 'replayed', true);
  END IF;

  IF NOT (
    (p_action = 'process' AND v_o.status = 'pending')
    OR (p_action IN ('fulfill', 'fail') AND v_o.status IN ('pending', 'processing'))
    OR (p_action = 'refund' AND v_o.status IN ('pending', 'processing', 'fulfilled'))
  ) THEN
    RAISE EXCEPTION 'INVALID_STATE_TRANSITION: cannot % an order that is %', p_action, v_o.status;
  END IF;
  IF p_action = 'fulfill' AND v_ref IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: fulfillment_ref is required to fulfill';
  END IF;
  IF p_action IN ('fail', 'refund') AND v_reason IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: reason is required to % an order', p_action;
  END IF;

  v_before := to_jsonb(v_o);
  IF p_action IN ('fail', 'refund') THEN
    v_refund := public.store_refund_order(v_o, v_reason);   -- refund is mandatory
  END IF;

  UPDATE public.store_orders SET
    status = v_target,
    fulfillment_ref = COALESCE(v_ref, fulfillment_ref),
    failure_reason = COALESCE(v_reason, failure_reason),
    admin_notes = COALESCE(NULLIF(trim(COALESCE(p_notes, '')), ''), admin_notes),
    processed_by = p_actor_id,
    processing_at = CASE WHEN v_target = 'processing' THEN now() ELSE processing_at END,
    fulfilled_at = CASE WHEN v_target = 'fulfilled' THEN now() ELSE fulfilled_at END,
    failed_at = CASE WHEN v_target = 'failed' THEN now() ELSE failed_at END,
    refunded_at = CASE WHEN v_target = 'refunded' THEN now() ELSE refunded_at END,
    refund_ledger_id = COALESCE(v_refund, refund_ledger_id),
    updated_at = now()
  WHERE id = v_o.id
  RETURNING * INTO v_o;

  INSERT INTO public.audit_logs (actor_id, action, resource_type, resource_id, before_state, after_state)
  VALUES (p_actor_id, 'store_order.' || p_action, 'store_order', v_o.id::text, v_before, to_jsonb(v_o));

  v_title := CASE v_target WHEN 'processing' THEN 'Order is being processed'
    WHEN 'fulfilled' THEN 'Order delivered' WHEN 'failed' THEN 'Order failed — coins refunded'
    ELSE 'Order refunded' END;
  v_title_ne := CASE v_target WHEN 'processing' THEN 'अर्डर प्रक्रियामा छ'
    WHEN 'fulfilled' THEN 'अर्डर पठाइयो' WHEN 'failed' THEN 'अर्डर असफल — सिक्का फिर्ता गरियो'
    ELSE 'अर्डर फिर्ता गरियो' END;
  PERFORM public.queue_notification(
    v_o.user_id, 'store_order', v_title,
    COALESCE(v_o.item_snapshot->>'title_en', 'Your order') ||
      CASE WHEN v_target IN ('failed', 'refunded') THEN format(' — %s coins returned to your wallet.', v_o.coins_spent) ELSE '' END,
    jsonb_build_object('order_id', v_o.id, 'status', v_target, 'fulfillment_ref', v_o.fulfillment_ref),
    v_title_ne,
    COALESCE(v_o.item_snapshot->>'title_ne', v_o.item_snapshot->>'title_en', 'तपाईंको अर्डर') ||
      CASE WHEN v_target IN ('failed', 'refunded') THEN format(' — %s सिक्का वालेटमा फिर्ता।', v_o.coins_spent) ELSE '' END,
    'store_order:' || v_o.id || ':' || v_target);

  RETURN jsonb_build_object('order', to_jsonb(v_o), 'replayed', false,
    'refunded_coins', CASE WHEN v_refund IS NOT NULL THEN v_o.coins_spent ELSE 0 END,
    'refund_ledger_id', v_refund);
END;
$$;

-- ─── Leaderboards ────────────────────────────────────────────────────────────
-- NPT calendar windows. all_time starts 2026-01-01 NPT and never ends.
CREATE OR REPLACE FUNCTION public.leaderboard_window(p_period public.leaderboard_period, p_at timestamptz DEFAULT now())
RETURNS TABLE (starts_at timestamptz, ends_at timestamptz)
LANGUAGE sql STABLE SET search_path = public AS $$
  WITH b AS (
    SELECT CASE p_period
             WHEN 'daily' THEN date_trunc('day', p_at AT TIME ZONE 'Asia/Kathmandu')
             WHEN 'weekly' THEN date_trunc('week', p_at AT TIME ZONE 'Asia/Kathmandu')   -- ISO: Monday
             WHEN 'monthly' THEN date_trunc('month', p_at AT TIME ZONE 'Asia/Kathmandu')
             ELSE timestamp '2026-01-01 00:00'
           END AS s
  )
  SELECT s AT TIME ZONE 'Asia/Kathmandu',
         CASE p_period
           WHEN 'daily' THEN (s + interval '1 day') AT TIME ZONE 'Asia/Kathmandu'
           WHEN 'weekly' THEN (s + interval '1 week') AT TIME ZONE 'Asia/Kathmandu'
           WHEN 'monthly' THEN (s + interval '1 month') AT TIME ZONE 'Asia/Kathmandu'
         END
  FROM b;
$$;

-- Raw scores per user for a metric over [p_from, p_to).
CREATE OR REPLACE FUNCTION public.leaderboard_scores(
  p_metric public.leaderboard_metric, p_from timestamptz, p_to timestamptz
)
RETURNS TABLE (user_id uuid, score bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_to timestamptz := COALESCE(p_to, 'infinity'::timestamptz);
BEGIN
  IF p_metric = 'coins_earned' THEN
    -- real earnings only: no refunds, admin adjustments or leaderboard prizes
    RETURN QUERY SELECT l.user_id, sum(l.amount)::bigint FROM public.ledger_entries l
      WHERE l.entry_type = 'credit' AND l.created_at >= p_from AND l.created_at < v_to
        AND l.source NOT IN ('store_refund', 'withdrawal_refund', 'admin_adjustment', 'leaderboard')
      GROUP BY l.user_id;
  ELSIF p_metric = 'referrals' THEN
    -- qualified referrals only (anti-abuse)
    RETURN QUERY SELECT r.referrer_id, count(*)::bigint FROM public.referrals r
      WHERE r.qualified_at >= p_from AND r.qualified_at < v_to GROUP BY r.referrer_id;
  ELSIF p_metric = 'checkin_streak' THEN
    -- live streak of users who checked in during the window
    RETURN QUERY SELECT s.user_id, s.current_streak::bigint FROM public.user_streaks s
      WHERE s.last_checkin_date >= public.npt_date(p_from)
        AND (p_to IS NULL OR s.last_checkin_date < public.npt_date(p_to));
  ELSIF p_metric = 'missions_completed' THEN
    -- mission_progress resets daily, so count mission reward claims in the ledger
    RETURN QUERY SELECT l.user_id, count(*)::bigint FROM public.ledger_entries l
      WHERE l.entry_type = 'credit' AND l.source = 'mission' AND l.created_at >= p_from AND l.created_at < v_to
      GROUP BY l.user_id;
  ELSIF p_metric = 'playtime_minutes' THEN
    RETURN QUERY SELECT p.user_id, sum(p.credited_minutes)::bigint FROM public.playtime_sessions p
      WHERE p.validated AND p.started_at >= p_from AND p.started_at < v_to GROUP BY p.user_id;
  END IF;
END;
$$;

-- Upserts scores + ranks for one open board. Ineligible users (not active, fraud >= threshold)
-- keep a score but get rank NULL. Claimed entries are frozen.
CREATE OR REPLACE FUNCTION public.leaderboard_recalculate_one(p_board public.leaderboards)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_max int;
  v_stamp timestamptz := clock_timestamp();
  v_n int;
BEGIN
  SELECT COALESCE((value->>'max_fraud_score')::int, 70) INTO v_max FROM public.app_config WHERE key = 'leaderboard_config';
  v_max := COALESCE(v_max, 70);

  WITH s AS (
    SELECT x.user_id, x.score FROM public.leaderboard_scores(p_board.metric, p_board.starts_at, p_board.ends_at) x
     WHERE x.score > 0
  ), e AS (
    SELECT s.user_id, s.score, u.created_at,
           (u.status = 'active' AND NOT u.is_deleted AND COALESCE(u.fraud_score, 0) < v_max) AS eligible
      FROM s JOIN public.users u ON u.id = s.user_id
  ), r AS (
    SELECT e.user_id, e.score,
           CASE WHEN e.eligible THEN row_number() OVER (PARTITION BY e.eligible ORDER BY e.score DESC, e.created_at, e.user_id) END AS rnk
      FROM e
  )
  INSERT INTO public.leaderboard_entries (leaderboard_id, user_id, score, rank, updated_at)
  SELECT p_board.id, r.user_id, r.score, r.rnk::int, v_stamp FROM r
  ON CONFLICT (leaderboard_id, user_id) DO UPDATE
    SET score = EXCLUDED.score, rank = EXCLUDED.rank, updated_at = EXCLUDED.updated_at
    WHERE NOT public.leaderboard_entries.claimed;
  GET DIAGNOSTICS v_n = ROW_COUNT;

  -- users who dropped to zero (e.g. reversals) leave the ranking
  UPDATE public.leaderboard_entries
     SET score = 0, rank = NULL, updated_at = v_stamp
   WHERE leaderboard_id = p_board.id AND NOT claimed AND updated_at < v_stamp
     AND (score <> 0 OR rank IS NOT NULL);
  RETURN v_n;
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_leaderboard_recalculate(p_leaderboard_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_b public.leaderboards%ROWTYPE;
  v_boards int := 0;
  v_rows int := 0;
BEGIN
  FOR v_b IN SELECT * FROM public.leaderboards
              WHERE closed_at IS NULL AND active AND starts_at <= now()
                AND (p_leaderboard_id IS NULL OR id = p_leaderboard_id)
              ORDER BY starts_at LOOP
    v_rows := v_rows + public.leaderboard_recalculate_one(v_b);
    v_boards := v_boards + 1;
  END LOOP;
  RETURN jsonb_build_object('boards', v_boards, 'entries_upserted', v_rows);
END;
$$;

-- Final recalc, pay prize tiers (idempotent: claimed flag + ledger idempotency key), close.
CREATE OR REPLACE FUNCTION public.rpc_leaderboard_close(p_leaderboard_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_b public.leaderboards%ROWTYPE;
  v_tier jsonb;
  v_e public.leaderboard_entries%ROWTYPE;
  v_coins int;
  v_credit jsonb;
  v_paid int := 0;
  v_total bigint := 0;
BEGIN
  SELECT * INTO v_b FROM public.leaderboards WHERE id = p_leaderboard_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: leaderboard not found'; END IF;
  IF v_b.closed_at IS NOT NULL THEN
    RETURN jsonb_build_object('leaderboard_id', v_b.id, 'replayed', true, 'closed_at', v_b.closed_at);
  END IF;
  IF v_b.period = 'all_time' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: all-time boards never close';
  END IF;

  PERFORM public.leaderboard_recalculate_one(v_b);

  FOR v_tier IN SELECT value FROM jsonb_array_elements(v_b.prize_pool) LOOP
    v_coins := COALESCE((v_tier->>'coins')::int, 0);
    CONTINUE WHEN v_coins <= 0;
    FOR v_e IN SELECT * FROM public.leaderboard_entries
                WHERE leaderboard_id = v_b.id AND NOT claimed AND rank IS NOT NULL
                  AND rank BETWEEN (v_tier->>'rank_from')::int AND (v_tier->>'rank_to')::int
                ORDER BY rank FOR UPDATE LOOP
      v_credit := public.rpc_wallet_credit(
        v_e.user_id, v_coins::bigint, 'leaderboard', v_b.id::text, 'leaderboard_prize:' || v_b.id::text,
        format('Leaderboard prize: %s (rank #%s)', v_b.name_en, v_e.rank),
        jsonb_build_object('leaderboard_id', v_b.id, 'rank', v_e.rank, 'score', v_e.score));
      UPDATE public.leaderboard_entries
         SET prize_coins = v_coins, claimed = true, claimed_at = now(),
             ledger_entry_id = NULLIF(v_credit->'ledger_entry'->>'id', '')::uuid
       WHERE id = v_e.id;
      PERFORM public.queue_notification(
        v_e.user_id, 'leaderboard_prize',
        format('You won %s coins!', v_coins), format('Rank #%s on %s.', v_e.rank, v_b.name_en),
        jsonb_build_object('leaderboard_id', v_b.id, 'rank', v_e.rank, 'coins', v_coins),
        format('तपाईंले %s सिक्का जित्नुभयो!', v_coins),
        format('%s मा #%s स्थान।', COALESCE(v_b.name_ne, v_b.name_en), v_e.rank),
        'leaderboard_prize:' || v_b.id || ':' || v_e.user_id);
      v_paid := v_paid + 1;
      v_total := v_total + v_coins;
    END LOOP;
  END LOOP;

  UPDATE public.leaderboards SET closed_at = now(), active = false WHERE id = v_b.id;
  RETURN jsonb_build_object('leaderboard_id', v_b.id, 'replayed', false, 'winners_paid', v_paid, 'coins_paid', v_total);
END;
$$;

-- Close every expired board, then make sure each enabled template has a current board.
CREATE OR REPLACE FUNCTION public.rpc_leaderboard_rollover()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_id uuid;
  v_t jsonb;
  v_w record;
  v_closed int := 0;
  v_created int := 0;
  v_paid bigint := 0;
  v_res jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('leaderboard_rollover', 0));

  FOR v_id IN SELECT id FROM public.leaderboards
               WHERE closed_at IS NULL AND ends_at IS NOT NULL AND ends_at <= now()
               ORDER BY ends_at LOOP
    v_res := public.rpc_leaderboard_close(v_id);
    v_closed := v_closed + 1;
    v_paid := v_paid + COALESCE((v_res->>'coins_paid')::bigint, 0);
  END LOOP;

  FOR v_t IN SELECT value FROM jsonb_array_elements(COALESCE(
               (SELECT value FROM public.app_config WHERE key = 'leaderboard_templates'), '[]'::jsonb)) LOOP
    CONTINUE WHEN NOT COALESCE((v_t->>'enabled')::boolean, true);
    SELECT * INTO v_w FROM public.leaderboard_window((v_t->>'period')::public.leaderboard_period);
    INSERT INTO public.leaderboards (name_en, name_ne, period, metric, starts_at, ends_at, prize_pool)
    VALUES (v_t->>'name_en', v_t->>'name_ne', (v_t->>'period')::public.leaderboard_period,
            (v_t->>'metric')::public.leaderboard_metric, v_w.starts_at, v_w.ends_at,
            COALESCE(v_t->'prize_pool', '[]'::jsonb))
    ON CONFLICT (period, metric, starts_at) DO NOTHING;
    IF FOUND THEN v_created := v_created + 1; END IF;
  END LOOP;

  RETURN jsonb_build_object('closed', v_closed, 'created', v_created, 'coins_paid', v_paid);
END;
$$;

-- Public view: top N (first name only) + the caller's own entry.
CREATE OR REPLACE FUNCTION public.rpc_leaderboard_view(p_leaderboard_id uuid, p_user_id uuid DEFAULT NULL, p_limit int DEFAULT 100)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_b public.leaderboards%ROWTYPE;
BEGIN
  SELECT * INTO v_b FROM public.leaderboards WHERE id = p_leaderboard_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: leaderboard not found'; END IF;
  RETURN jsonb_build_object(
    'leaderboard', jsonb_build_object('id', v_b.id, 'name_en', v_b.name_en, 'name_ne', v_b.name_ne,
      'period', v_b.period, 'metric', v_b.metric, 'starts_at', v_b.starts_at, 'ends_at', v_b.ends_at,
      'prize_pool', v_b.prize_pool, 'closed_at', v_b.closed_at),
    'top', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'rank', e.rank, 'score', e.score, 'prize_coins', e.prize_coins,
               'display_name', COALESCE(NULLIF(split_part(trim(u.full_name), ' ', 1), ''), 'Player'),
               'profile_image', u.profile_image, 'is_me', e.user_id = p_user_id) ORDER BY e.rank)
        FROM (SELECT * FROM public.leaderboard_entries
               WHERE leaderboard_id = v_b.id AND rank IS NOT NULL
               ORDER BY rank LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500)) e
        JOIN public.users u ON u.id = e.user_id), '[]'::jsonb),
    'me', (SELECT jsonb_build_object('rank', e.rank, 'score', e.score, 'prize_coins', e.prize_coins, 'claimed', e.claimed)
             FROM public.leaderboard_entries e WHERE e.leaderboard_id = v_b.id AND e.user_id = p_user_id)
  );
END;
$$;

-- ─── Quests ──────────────────────────────────────────────────────────────────
-- Progress for one step type over [p_from, p_to), from durable history (not mission_progress,
-- which resets daily).
CREATE OR REPLACE FUNCTION public.quest_step_value(p_user_id uuid, p_type text, p_from timestamptz, p_to timestamptz)
RETURNS bigint LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_to timestamptz := COALESCE(p_to, 'infinity'::timestamptz);
  v bigint := 0;
BEGIN
  IF p_type = 'watch_ads' THEN
    SELECT count(*) INTO v FROM public.ledger_entries WHERE user_id = p_user_id AND entry_type = 'credit'
       AND source = 'ad_reward' AND created_at >= p_from AND created_at < v_to;
  ELSIF p_type IN ('complete_survey', 'complete_offer') THEN
    SELECT count(*) INTO v FROM public.offer_clicks c JOIN public.offers o ON o.id = c.offer_id
     WHERE c.user_id = p_user_id AND c.status = 'converted'
       AND c.converted_at >= p_from AND c.converted_at < v_to
       AND ((p_type = 'complete_survey') = (o.type = 'survey'));
  ELSIF p_type = 'playtime_minutes' THEN
    SELECT COALESCE(sum(credited_minutes), 0) INTO v FROM public.playtime_sessions
     WHERE user_id = p_user_id AND validated AND started_at >= p_from AND started_at < v_to;
  ELSIF p_type = 'play_games' THEN
    SELECT count(*) INTO v FROM public.game_sessions
     WHERE user_id = p_user_id AND status = 'completed' AND started_at >= p_from AND started_at < v_to;
  ELSIF p_type = 'checkin_streak' THEN
    SELECT COALESCE(max(current_streak), 0) INTO v FROM public.user_streaks
     WHERE user_id = p_user_id AND last_checkin_date >= public.npt_date(p_from);
  ELSIF p_type = 'refer_friend' THEN
    SELECT count(*) INTO v FROM public.referrals
     WHERE referrer_id = p_user_id AND qualified_at >= p_from AND qualified_at < v_to;
  ELSIF p_type = 'watch_video' THEN
    SELECT COALESCE(sum(videos_watched), 0) INTO v FROM public.video_sessions
     WHERE user_id = p_user_id AND coins_credited > 0 AND created_at >= p_from AND created_at < v_to;
  ELSIF p_type = 'spend_coins' THEN
    SELECT COALESCE(sum(coins_spent), 0) INTO v FROM public.store_orders
     WHERE user_id = p_user_id AND status IN ('pending', 'processing', 'fulfilled')
       AND requested_at >= p_from AND requested_at < v_to;
  ELSIF p_type = 'spin' THEN
    SELECT count(*) INTO v FROM public.spin_claims_v2
     WHERE user_id = p_user_id AND created_at >= p_from AND created_at < v_to;
  END IF;
  RETURN COALESCE(v, 0);
END;
$$;

-- Steps are sequential: current_step = number of leading steps already satisfied.
CREATE OR REPLACE FUNCTION public.quest_evaluate(p_user_id uuid, p_q public.quest_chains)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_from timestamptz := p_q.start_date::timestamp AT TIME ZONE 'Asia/Kathmandu';
  v_to timestamptz := CASE WHEN p_q.end_date IS NULL THEN NULL
                           ELSE (p_q.end_date + 1)::timestamp AT TIME ZONE 'Asia/Kathmandu' END;
  v_step jsonb;
  v_idx int := 0;
  v_val bigint;
  v_target bigint;
  v_done boolean;
  v_current int := 0;
  v_chain_ok boolean := true;
  v_steps jsonb := '[]'::jsonb;
BEGIN
  FOR v_step IN SELECT value FROM jsonb_array_elements(p_q.steps) LOOP
    v_target := (v_step->>'target')::bigint;
    v_val := public.quest_step_value(p_user_id, v_step->>'type', v_from, v_to);
    v_done := v_val >= v_target;
    IF v_chain_ok AND v_done THEN v_current := v_current + 1; ELSE v_chain_ok := false; END IF;
    v_steps := v_steps || jsonb_build_object('index', v_idx, 'type', v_step->>'type', 'target', v_target,
      'progress', LEAST(v_val, v_target), 'done', v_done,
      'title_en', v_step->>'title_en', 'title_ne', v_step->>'title_ne');
    v_idx := v_idx + 1;
  END LOOP;
  RETURN jsonb_build_object('steps', v_steps, 'current_step', v_current,
                            'total_steps', v_idx, 'completed', v_current = v_idx);
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_quest_list(p_user_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_today date := public.npt_date(now());
  v_q public.quest_chains%ROWTYPE;
  v_eval jsonb;
  v_claimed boolean;
  v_out jsonb := '[]'::jsonb;
BEGIN
  FOR v_q IN SELECT * FROM public.quest_chains
              WHERE active AND start_date <= v_today AND (end_date IS NULL OR end_date >= v_today)
              ORDER BY sort_order, created_at LOOP
    SELECT claimed INTO v_claimed FROM public.quest_progress WHERE user_id = p_user_id AND quest_id = v_q.id;
    v_claimed := COALESCE(v_claimed, false);
    v_eval := public.quest_evaluate(p_user_id, v_q);
    IF NOT v_claimed THEN
      INSERT INTO public.quest_progress (user_id, quest_id, current_step, completed, updated_at)
      VALUES (p_user_id, v_q.id, (v_eval->>'current_step')::int, (v_eval->>'completed')::boolean, now())
      ON CONFLICT (user_id, quest_id) DO UPDATE
        SET current_step = EXCLUDED.current_step, completed = EXCLUDED.completed, updated_at = now()
        WHERE NOT public.quest_progress.claimed;
    END IF;
    v_out := v_out || (jsonb_build_object('id', v_q.id, 'title_en', v_q.title_en, 'title_ne', v_q.title_ne,
      'description_en', v_q.description_en, 'description_ne', v_q.description_ne,
      'reward_coins', v_q.reward_coins, 'start_date', v_q.start_date, 'end_date', v_q.end_date,
      'claimed', v_claimed) || v_eval);
  END LOOP;
  RETURN v_out;
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_quest_claim(p_user_id uuid, p_quest_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_today date := public.npt_date(now());
  v_q public.quest_chains%ROWTYPE;
  v_p public.quest_progress%ROWTYPE;
  v_eval jsonb;
  v_credit jsonb;
BEGIN
  PERFORM public.assert_user_active(p_user_id);
  SELECT * INTO v_q FROM public.quest_chains WHERE id = p_quest_id AND active;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: quest not found'; END IF;
  IF v_q.start_date > v_today THEN RAISE EXCEPTION 'NOT_STARTED: quest has not started'; END IF;
  IF v_q.end_date IS NOT NULL AND v_q.end_date < v_today THEN RAISE EXCEPTION 'MISSION_EXPIRED: quest has ended'; END IF;

  INSERT INTO public.quest_progress (user_id, quest_id) VALUES (p_user_id, p_quest_id)
  ON CONFLICT (user_id, quest_id) DO NOTHING;
  SELECT * INTO v_p FROM public.quest_progress WHERE user_id = p_user_id AND quest_id = p_quest_id FOR UPDATE;
  IF v_p.claimed THEN RAISE EXCEPTION 'ALREADY_CLAIMED: quest reward already claimed'; END IF;

  v_eval := public.quest_evaluate(p_user_id, v_q);
  IF NOT (v_eval->>'completed')::boolean THEN
    RAISE EXCEPTION 'NOT_COMPLETED: step % of % is not complete',
      (v_eval->>'current_step')::int + 1, (v_eval->>'total_steps')::int;
  END IF;

  v_credit := public.rpc_wallet_credit(
    p_user_id, v_q.reward_coins::bigint, 'quest', v_q.id::text, 'quest:' || v_q.id::text,
    'Quest reward: ' || v_q.title_en, jsonb_build_object('quest_id', v_q.id));

  UPDATE public.quest_progress
     SET current_step = (v_eval->>'current_step')::int, completed = true, claimed = true,
         claimed_at = now(), ledger_entry_id = NULLIF(v_credit->'ledger_entry'->>'id', '')::uuid, updated_at = now()
   WHERE id = v_p.id;

  PERFORM public.queue_notification(
    p_user_id, 'quest_complete', 'Quest complete!',
    format('%s — %s coins added.', v_q.title_en, v_q.reward_coins),
    jsonb_build_object('quest_id', v_q.id, 'coins', v_q.reward_coins),
    'क्वेस्ट पूरा भयो!', format('%s — %s सिक्का थपियो।', COALESCE(v_q.title_ne, v_q.title_en), v_q.reward_coins),
    'quest_complete:' || v_q.id || ':' || p_user_id);

  RETURN jsonb_build_object('quest_id', v_q.id, 'reward_coins', v_q.reward_coins,
    'wallet', v_credit->'wallet', 'ledger_entry_id', v_credit->'ledger_entry'->>'id') || v_eval;
END;
$$;

-- ─── Grants ──────────────────────────────────────────────────────────────────
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.store_validate_fields(jsonb, jsonb)',
    'public.rpc_store_order_create(uuid, uuid, int, jsonb, text)',
    'public.store_refund_order(public.store_orders, text)',
    'public.rpc_store_order_action(uuid, text, uuid, text, text, text)',
    'public.leaderboard_window(public.leaderboard_period, timestamptz)',
    'public.leaderboard_scores(public.leaderboard_metric, timestamptz, timestamptz)',
    'public.leaderboard_recalculate_one(public.leaderboards)',
    'public.rpc_leaderboard_recalculate(uuid)',
    'public.rpc_leaderboard_close(uuid)',
    'public.rpc_leaderboard_rollover()',
    'public.rpc_leaderboard_view(uuid, uuid, int)',
    'public.quest_step_value(uuid, text, timestamptz, timestamptz)',
    'public.quest_evaluate(uuid, public.quest_chains)',
    'public.rpc_quest_list(uuid)',
    'public.rpc_quest_claim(uuid, uuid)',
    'public.trg_quest_chains_validate()'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;

-- Open the current boards now (cron keeps them rolling).
SELECT public.rpc_leaderboard_rollover();
