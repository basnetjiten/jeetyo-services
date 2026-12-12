-- Sprint 7 part 2: RPCs, cron helpers, grants. Schema + header notes are in
-- 20261129155004_sprint7_playtime_games_video.sql.

-- ─── 5. Helpers ──────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.npt_date(p_ts timestamptz)
RETURNS date LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT (p_ts AT TIME ZONE 'Asia/Kathmandu')::date;
$$;

CREATE OR REPLACE FUNCTION public.assert_user_active(p_user_id uuid)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_status public.account_status;
BEGIN
  SELECT status INTO v_status FROM public.users WHERE id = p_user_id AND NOT is_deleted;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: user not found'; END IF;
  IF v_status = 'banned' THEN RAISE EXCEPTION 'ACCOUNT_BANNED: account is banned'; END IF;
  IF v_status = 'suspended' THEN RAISE EXCEPTION 'ACCOUNT_SUSPENDED: account is suspended'; END IF;
  IF v_status <> 'active' THEN RAISE EXCEPTION 'ACCOUNT_NOT_ACTIVE: account is %', v_status; END IF;
END;
$$;

-- ─── 6. PlayTime sync ────────────────────────────────────────────────────────
-- p_sessions: [{package_name, minutes, started_at, ended_at, interaction_count?, idle_minutes?}]
-- p_device:   {device_id_hash?, is_emulator?, is_rooted?, platform?} as reported by the client
CREATE OR REPLACE FUNCTION public.rpc_playtime_sync(
  p_user_id uuid,
  p_sessions jsonb,
  p_source public.playtime_source DEFAULT 'custom',
  p_device jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_rules jsonb;
  v_max_day int;
  v_gap interval;
  v_max_age interval;
  v_skew interval;
  v_max_batch int;
  v_reject_idle boolean;
  v_today date := public.npt_date(now());
  v_device_hash text := NULLIF(trim(COALESCE(p_device->>'device_id_hash', '')), '');
  v_device_block text;
  v_item jsonb;
  v_idx int := -1;
  v_pkg text;
  v_cfg public.playtime_config%ROWTYPE;
  v_started timestamptz;
  v_ended timestamptz;
  v_minutes int;
  v_interactions int;
  v_idle int;
  v_active int;
  v_credit int;
  v_date date;
  v_used_pkg int;
  v_used_day int;
  v_flags jsonb;
  v_reason text;
  v_session_id uuid;
  v_coins int;
  v_accepted int := 0;
  v_coins_total int := 0;
  v_minutes_total int := 0;
  v_rejected jsonb := '[]'::jsonb;
  v_accepted_list jsonb := '[]'::jsonb;
  v_mission jsonb := NULL;
BEGIN
  PERFORM public.assert_user_active(p_user_id);

  IF p_sessions IS NULL OR jsonb_typeof(p_sessions) <> 'array' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: sessions must be an array';
  END IF;

  SELECT value INTO v_rules FROM public.app_config WHERE key = 'playtime_rules';
  v_rules := COALESCE(v_rules, '{}'::jsonb);
  v_max_day := COALESCE((v_rules->>'max_minutes_per_day')::int, 480);
  v_gap := make_interval(mins => COALESCE((v_rules->>'min_gap_minutes_per_package')::int, 5));
  v_max_age := make_interval(hours => COALESCE((v_rules->>'max_session_age_hours')::int, 48));
  v_skew := make_interval(secs => COALESCE((v_rules->>'clock_skew_seconds')::int, 300));
  v_max_batch := COALESCE((v_rules->>'max_sessions_per_sync')::int, 50);
  v_reject_idle := COALESCE((v_rules->>'reject_if_no_interaction')::boolean, true);

  IF jsonb_array_length(p_sessions) > v_max_batch THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: at most % sessions per sync', v_max_batch;
  END IF;

  -- Serialize syncs per user so overlap/cap checks see each other's rows.
  PERFORM pg_advisory_xact_lock(hashtextextended('playtime_sync:' || p_user_id::text, 0));

  -- Device integrity: client-reported flags, the reporting device, or any registered device.
  IF COALESCE((p_device->>'is_emulator')::boolean, false) THEN
    v_device_block := 'emulator';
  ELSIF COALESCE((p_device->>'is_rooted')::boolean, false) THEN
    v_device_block := 'rooted';
  ELSIF lower(COALESCE(p_device->>'platform', 'android')) <> 'android' THEN
    v_device_block := 'platform_not_supported';
  ELSE
    SELECT CASE
             WHEN bool_or(d.is_emulator OR 'emulator' = ANY (d.fraud_flags)) THEN 'emulator'
             WHEN bool_or(d.is_rooted OR 'rooted' = ANY (d.fraud_flags)) THEN 'rooted'
           END
      INTO v_device_block
      FROM public.user_devices d
     WHERE d.user_id = p_user_id
       AND (v_device_hash IS NULL OR d.device_id_hash = v_device_hash);
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_sessions) LOOP
    v_idx := v_idx + 1;
    v_reason := NULL;
    v_flags := '[]'::jsonb;
    v_pkg := NULLIF(trim(COALESCE(v_item->>'package_name', '')), '');
    v_cfg := NULL;

    -- Shape validation (bad shapes are reported, not stored)
    BEGIN
      v_started := (v_item->>'started_at')::timestamptz;
      v_ended := (v_item->>'ended_at')::timestamptz;
      v_minutes := (v_item->>'minutes')::int;
      v_interactions := (v_item->>'interaction_count')::int;
      v_idle := COALESCE((v_item->>'idle_minutes')::int, 0);
    EXCEPTION WHEN others THEN
      v_rejected := v_rejected || jsonb_build_object('index', v_idx, 'package_name', v_pkg, 'reason', 'invalid_payload');
      CONTINUE;
    END;

    IF v_pkg IS NULL OR v_started IS NULL OR v_ended IS NULL OR v_minutes IS NULL
       OR v_minutes <= 0 OR v_ended <= v_started OR v_idle < 0 OR length(v_pkg) > 255 THEN
      v_rejected := v_rejected || jsonb_build_object('index', v_idx, 'package_name', v_pkg, 'reason', 'invalid_payload');
      CONTINUE;
    END IF;

    -- Exact retry of an already-credited session: report, don't store again.
    IF EXISTS (SELECT 1 FROM public.playtime_sessions s
                WHERE s.user_id = p_user_id AND s.validated
                  AND s.package_name = v_pkg AND s.started_at = v_started) THEN
      v_rejected := v_rejected || jsonb_build_object('index', v_idx, 'package_name', v_pkg, 'reason', 'duplicate');
      CONTINUE;
    END IF;

    SELECT * INTO v_cfg FROM public.playtime_config WHERE package_name = v_pkg;
    v_date := public.npt_date(v_started);

    -- Rule order: first failing rule wins.
    IF v_device_block IS NOT NULL THEN
      v_reason := v_device_block;
    ELSIF v_cfg.package_name IS NULL OR NOT v_cfg.enabled THEN
      v_reason := 'package_not_enabled';
    ELSIF v_ended > now() + v_skew THEN
      v_reason := 'future_session';
    ELSIF v_started < now() - v_max_age THEN
      v_reason := 'stale_session';
    ELSIF v_minutes > ceil(extract(epoch FROM (v_ended - v_started)) / 60.0) THEN
      v_reason := 'minutes_exceed_duration';
    ELSIF v_minutes > v_cfg.daily_cap_minutes THEN
      v_reason := 'exceeds_daily_cap';
    ELSIF EXISTS (SELECT 1 FROM public.playtime_sessions s
                   WHERE s.user_id = p_user_id AND s.validated
                     AND tstzrange(s.started_at, s.ended_at, '[)') && tstzrange(v_started, v_ended, '[)')) THEN
      -- one foreground app at a time: overlap with ANY credited session is invalid
      v_reason := 'overlapping_session';
    ELSIF EXISTS (SELECT 1 FROM public.playtime_sessions s
                   WHERE s.user_id = p_user_id AND s.validated AND s.package_name = v_pkg
                     AND s.started_at > v_started - v_gap AND s.started_at < v_started + v_gap) THEN
      v_reason := 'too_frequent';
    ELSIF v_reject_idle AND v_interactions IS NOT NULL AND v_interactions <= 0 THEN
      v_reason := 'idle';
    END IF;

    IF v_reason IS NULL THEN
      v_active := v_minutes - LEAST(v_idle, v_minutes);
      IF v_active <= 0 THEN
        v_reason := 'idle';
      ELSE
        IF v_idle > 0 THEN v_flags := v_flags || '"idle_minutes_deducted"'::jsonb; END IF;

        SELECT COALESCE(sum(credited_minutes) FILTER (WHERE package_name = v_pkg), 0),
               COALESCE(sum(credited_minutes), 0)
          INTO v_used_pkg, v_used_day
          FROM public.playtime_sessions
         WHERE user_id = p_user_id AND validated AND play_date = v_date;

        v_credit := LEAST(v_active, v_cfg.daily_cap_minutes - v_used_pkg, v_max_day - v_used_day);
        IF v_credit <= 0 THEN
          v_reason := CASE WHEN v_cfg.daily_cap_minutes - v_used_pkg <= 0
                           THEN 'package_daily_cap_reached' ELSE 'daily_total_cap_reached' END;
        ELSIF v_credit < v_active THEN
          v_flags := v_flags || '"capped"'::jsonb;
        END IF;
      END IF;
    END IF;

    IF v_reason IS NOT NULL THEN
      INSERT INTO public.playtime_sessions (user_id, package_name, app_name, minutes, credited_minutes,
        started_at, ended_at, play_date, source, validated, coins_credited, interaction_count,
        idle_minutes, device_id_hash, fraud_flags)
      VALUES (p_user_id, v_pkg, v_cfg.app_name, v_minutes, 0, v_started, v_ended, v_date, p_source,
        false, 0, v_interactions, NULLIF(v_idle, 0), v_device_hash, jsonb_build_array(v_reason));
      v_rejected := v_rejected || jsonb_build_object('index', v_idx, 'package_name', v_pkg, 'reason', v_reason);
      CONTINUE;
    END IF;

    v_coins := v_credit * v_cfg.coins_per_minute;
    INSERT INTO public.playtime_sessions (user_id, package_name, app_name, minutes, credited_minutes,
      started_at, ended_at, play_date, source, validated, coins_credited, interaction_count,
      idle_minutes, device_id_hash, fraud_flags)
    VALUES (p_user_id, v_pkg, v_cfg.app_name, v_minutes, v_credit, v_started, v_ended, v_date, p_source,
      true, v_coins, v_interactions, NULLIF(v_idle, 0), v_device_hash, v_flags)
    RETURNING id INTO v_session_id;

    PERFORM public.rpc_wallet_credit(
      p_user_id, v_coins::bigint, 'playtime', v_session_id::text,
      'playtime:' || v_session_id::text,
      format('PlayTime: %s (%s min)', v_cfg.app_name, v_credit),
      jsonb_build_object('package_name', v_pkg, 'minutes', v_credit, 'play_date', v_date));

    v_accepted := v_accepted + 1;
    v_coins_total := v_coins_total + v_coins;
    v_minutes_total := v_minutes_total + v_credit;
    v_accepted_list := v_accepted_list || jsonb_build_object(
      'index', v_idx, 'session_id', v_session_id, 'package_name', v_pkg,
      'credited_minutes', v_credit, 'coins', v_coins, 'flags', v_flags);
  END LOOP;

  IF v_minutes_total > 0 THEN
    v_mission := public.rpc_update_mission_progress(p_user_id, 'playtime_minutes', v_minutes_total);
  END IF;

  RETURN jsonb_build_object(
    'total_minutes_today', (SELECT COALESCE(sum(credited_minutes), 0) FROM public.playtime_sessions
                             WHERE user_id = p_user_id AND validated AND play_date = v_today),
    'daily_limit_minutes', v_max_day,
    'coins_credited', v_coins_total,
    'minutes_credited', v_minutes_total,
    'sessions_accepted', v_accepted,
    'sessions_rejected', v_rejected,
    'accepted', v_accepted_list,
    'mission', v_mission,
    'wallet', (SELECT jsonb_build_object('balance_cached', balance_cached, 'locked_balance', locked_balance)
                 FROM public.wallets WHERE user_id = p_user_id)
  );
END;
$$;

-- Per-user daily PlayTime summary (for GET /v1/playtime/summary).
CREATE OR REPLACE FUNCTION public.rpc_playtime_summary(p_user_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH today AS (
    SELECT package_name, sum(credited_minutes)::int AS minutes, sum(coins_credited)::int AS coins
      FROM public.playtime_sessions
     WHERE user_id = p_user_id AND validated AND play_date = public.npt_date(now())
     GROUP BY package_name
  )
  SELECT jsonb_build_object(
    'play_date', public.npt_date(now()),
    'total_minutes_today', COALESCE((SELECT sum(minutes) FROM today), 0),
    'coins_today', COALESCE((SELECT sum(coins) FROM today), 0),
    'daily_limit_minutes', COALESCE((SELECT (value->>'max_minutes_per_day')::int FROM public.app_config WHERE key = 'playtime_rules'), 480),
    'apps', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'package_name', c.package_name, 'app_name', c.app_name, 'category', c.category,
               'icon_url', c.icon_url, 'store_url', c.store_url,
               'coins_per_minute', c.coins_per_minute, 'daily_cap_minutes', c.daily_cap_minutes,
               'minutes_today', COALESCE(t.minutes, 0),
               'remaining_minutes', GREATEST(c.daily_cap_minutes - COALESCE(t.minutes, 0), 0))
             ORDER BY c.sort_order, c.app_name)
        FROM public.playtime_config c LEFT JOIN today t USING (package_name)
       WHERE c.enabled), '[]'::jsonb)
  );
$$;

-- ─── 7. Game sessions ────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.rpc_game_session_start(p_user_id uuid, p_game_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_rules jsonb;
  v_game public.game_catalog%ROWTYPE;
  v_count int;
  v_session public.game_sessions%ROWTYPE;
BEGIN
  PERFORM public.assert_user_active(p_user_id);
  SELECT * INTO v_game FROM public.game_catalog WHERE id = p_game_id AND active;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: game not found'; END IF;

  SELECT value INTO v_rules FROM public.app_config WHERE key = 'game_rules';
  v_rules := COALESCE(v_rules, '{}'::jsonb);

  PERFORM pg_advisory_xact_lock(hashtextextended('game_session:' || p_user_id::text, 0));

  SELECT count(*) INTO v_count FROM public.game_sessions
   WHERE user_id = p_user_id AND public.npt_date(started_at) = public.npt_date(now());
  IF v_count >= COALESCE((v_rules->>'max_sessions_per_day')::int, 60) THEN
    RAISE EXCEPTION 'DAILY_CAP_REACHED: daily game session limit reached';
  END IF;

  -- One game at a time: any still-open session is abandoned (no coins).
  UPDATE public.game_sessions
     SET status = 'expired', ended_at = now(), reject_reason = 'superseded'
   WHERE user_id = p_user_id AND status = 'active';

  INSERT INTO public.game_sessions (user_id, game_id) VALUES (p_user_id, p_game_id)
  RETURNING * INTO v_session;

  RETURN jsonb_build_object(
    'session_id', v_session.id,
    'started_at', v_session.started_at,
    'game', jsonb_build_object('id', v_game.id, 'title', v_game.title, 'game_url', v_game.game_url,
                               'provider_id', v_game.provider_id),
    'coins_per_minute', COALESCE(v_game.coins_per_minute, (v_rules->>'coins_per_minute')::int, 2),
    'min_duration_seconds', COALESCE((v_rules->>'min_duration_seconds')::int, 30),
    'max_duration_seconds', COALESCE((v_rules->>'max_duration_seconds')::int, 3600)
  );
END;
$$;

-- Ends a session. Invalid durations close the session as 'rejected' (0 coins) and are
-- returned with status='rejected' rather than raised, so the rejection is persisted.
CREATE OR REPLACE FUNCTION public.rpc_game_session_end(
  p_user_id uuid,
  p_session_id uuid,
  p_duration_seconds int,
  p_ad_impressions int DEFAULT 0
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_rules jsonb;
  v_s public.game_sessions%ROWTYPE;
  v_game public.game_catalog%ROWTYPE;
  v_min int; v_max int; v_skew int; v_cap int; v_cpm int;
  v_elapsed numeric;
  v_reason text;
  v_coins int := 0;
  v_earned_today int;
  v_mission jsonb := NULL;
  v_capped boolean := false;
BEGIN
  PERFORM public.assert_user_active(p_user_id);
  IF p_duration_seconds IS NULL OR p_duration_seconds < 0 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: duration_seconds must be a non-negative integer';
  END IF;
  IF p_ad_impressions IS NULL OR p_ad_impressions < 0 OR p_ad_impressions > 1000 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: ad_impressions must be between 0 and 1000';
  END IF;

  SELECT * INTO v_s FROM public.game_sessions WHERE id = p_session_id FOR UPDATE;
  IF NOT FOUND OR v_s.user_id <> p_user_id THEN
    RAISE EXCEPTION 'NOT_FOUND: game session not found';
  END IF;

  -- Idempotent replay of an already-closed session
  IF v_s.status <> 'active' THEN
    RETURN jsonb_build_object('session_id', v_s.id, 'status', v_s.status, 'replayed', true,
      'duration_seconds', v_s.duration_seconds, 'coins_credited', v_s.coins_credited,
      'reason', v_s.reject_reason);
  END IF;

  SELECT value INTO v_rules FROM public.app_config WHERE key = 'game_rules';
  v_rules := COALESCE(v_rules, '{}'::jsonb);
  v_min := COALESCE((v_rules->>'min_duration_seconds')::int, 30);
  v_max := COALESCE((v_rules->>'max_duration_seconds')::int, 3600);
  v_skew := COALESCE((v_rules->>'elapsed_skew_seconds')::int, 15);
  v_cap := COALESCE((v_rules->>'daily_coin_cap')::int, 300);
  SELECT * INTO v_game FROM public.game_catalog WHERE id = v_s.game_id;
  v_cpm := COALESCE(v_game.coins_per_minute, (v_rules->>'coins_per_minute')::int, 2);

  v_elapsed := extract(epoch FROM (clock_timestamp() - v_s.started_at));

  IF p_duration_seconds < v_min THEN
    v_reason := 'duration_too_short';
  ELSIF p_duration_seconds > v_max THEN
    v_reason := 'duration_too_long';
  ELSIF p_duration_seconds > v_elapsed + v_skew THEN
    v_reason := 'duration_exceeds_elapsed';
  END IF;

  IF v_reason IS NOT NULL THEN
    UPDATE public.game_sessions
       SET status = 'rejected', ended_at = now(), duration_seconds = p_duration_seconds,
           ad_impressions = p_ad_impressions, reject_reason = v_reason
     WHERE id = v_s.id;
    RETURN jsonb_build_object('session_id', v_s.id, 'status', 'rejected', 'reason', v_reason,
      'duration_seconds', p_duration_seconds, 'coins_credited', 0);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('game_session:' || p_user_id::text, 0));
  SELECT COALESCE(sum(coins_credited), 0) INTO v_earned_today FROM public.game_sessions
   WHERE user_id = p_user_id AND status = 'completed'
     AND public.npt_date(started_at) = public.npt_date(now());

  v_coins := floor(p_duration_seconds / 60.0 * v_cpm)::int;
  IF v_coins > v_cap - v_earned_today THEN
    v_coins := GREATEST(v_cap - v_earned_today, 0);
    v_capped := true;
  END IF;

  UPDATE public.game_sessions
     SET status = 'completed', ended_at = now(), duration_seconds = p_duration_seconds,
         ad_impressions = p_ad_impressions, coins_credited = v_coins,
         reject_reason = CASE WHEN v_capped THEN 'daily_coin_cap' END
   WHERE id = v_s.id;

  IF v_coins > 0 THEN
    PERFORM public.rpc_wallet_credit(
      p_user_id, v_coins::bigint, 'game', v_s.id::text, 'game_session:' || v_s.id::text,
      format('Game: %s (%s s)', v_game.title, p_duration_seconds),
      jsonb_build_object('game_id', v_game.id, 'duration_seconds', p_duration_seconds,
                         'ad_impressions', p_ad_impressions));
  END IF;

  v_mission := public.rpc_update_mission_progress(p_user_id, 'play_games', 1);

  RETURN jsonb_build_object('session_id', v_s.id, 'status', 'completed',
    'duration_seconds', p_duration_seconds, 'coins_credited', v_coins, 'capped', v_capped,
    'mission', v_mission,
    'wallet', (SELECT jsonb_build_object('balance_cached', balance_cached, 'locked_balance', locked_balance)
                 FROM public.wallets WHERE user_id = p_user_id));
END;
$$;

-- ─── 8. Video reward (called by video-reward-callback after signature check) ─
CREATE OR REPLACE FUNCTION public.rpc_video_reward_credit(
  p_postback_event_id uuid,
  p_user_id uuid,
  p_provider text,
  p_external_session_id text,
  p_videos int,
  p_minutes int,
  p_coins int
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_existing public.video_sessions%ROWTYPE;
  v_cap int;
  v_today int;
  v_coins int;
  v_credit jsonb;
  v_ledger_id uuid;
  v_session_id uuid;
  v_mission jsonb := NULL;
BEGIN
  PERFORM public.assert_user_active(p_user_id);
  IF p_coins IS NULL OR p_coins <= 0 THEN RAISE EXCEPTION 'INVALID_AMOUNT: coins must be positive'; END IF;
  IF COALESCE(p_videos, 0) < 0 OR COALESCE(p_minutes, 0) < 0 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: videos/minutes must be non-negative';
  END IF;
  IF NULLIF(trim(COALESCE(p_external_session_id, '')), '') IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: external_session_id required';
  END IF;

  SELECT * INTO v_existing FROM public.video_sessions
   WHERE provider_id = p_provider AND external_session_id = p_external_session_id;
  IF FOUND THEN
    RETURN jsonb_build_object('status', 'duplicate', 'video_session_id', v_existing.id,
                              'coins_credited', v_existing.coins_credited);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('video_reward:' || p_user_id::text, 0));
  SELECT COALESCE((value->>'daily_coin_cap')::int, 500) INTO v_cap FROM public.app_config WHERE key = 'video_rules';
  v_cap := COALESCE(v_cap, 500);
  SELECT COALESCE(sum(coins_credited), 0) INTO v_today FROM public.video_sessions
   WHERE user_id = p_user_id AND public.npt_date(created_at) = public.npt_date(now());
  v_coins := LEAST(p_coins, GREATEST(v_cap - v_today, 0));

  INSERT INTO public.video_sessions (user_id, provider_id, external_session_id, videos_watched,
    minutes_watched, coins_credited, postback_event_id)
  VALUES (p_user_id, p_provider, p_external_session_id, COALESCE(p_videos, 0), COALESCE(p_minutes, 0),
    v_coins, p_postback_event_id)
  RETURNING id INTO v_session_id;

  IF v_coins > 0 THEN
    v_credit := public.rpc_wallet_credit(
      p_user_id, v_coins::bigint, 'video', p_postback_event_id::text,
      'video:' || p_provider || ':' || p_external_session_id,
      format('Video reward (%s)', p_provider),
      jsonb_build_object('provider', p_provider, 'external_session_id', p_external_session_id,
                         'videos', p_videos, 'minutes', p_minutes));
    v_ledger_id := NULLIF(v_credit->'ledger_entry'->>'id', '')::uuid;
  END IF;

  IF p_postback_event_id IS NOT NULL THEN
    UPDATE public.postback_events
       SET status = CASE WHEN v_coins > 0 THEN 'credited' ELSE 'rejected' END,
           rejection_reason = CASE WHEN v_coins > 0 THEN NULL ELSE 'DAILY_CAP_REACHED: video daily cap' END,
           payout_coins = v_coins, ledger_entry_id = v_ledger_id, user_id = p_user_id, updated_at = now()
     WHERE id = p_postback_event_id;
  END IF;

  IF COALESCE(p_videos, 0) > 0 AND v_coins > 0 THEN
    v_mission := public.rpc_update_mission_progress(p_user_id, 'watch_video', p_videos);
  END IF;

  RETURN jsonb_build_object('status', CASE WHEN v_coins > 0 THEN 'credited' ELSE 'capped' END,
    'video_session_id', v_session_id, 'coins_credited', v_coins, 'requested_coins', p_coins,
    'ledger_entry_id', v_ledger_id, 'mission', v_mission);
END;
$$;

-- ─── 9. Cron helpers ─────────────────────────────────────────────────────────
-- Hourly: abandon game sessions left open past session_expiry_minutes.
CREATE OR REPLACE FUNCTION public.rpc_expire_stale_sessions()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_minutes int;
  v_n int;
BEGIN
  SELECT COALESCE((value->>'session_expiry_minutes')::int, 120) INTO v_minutes
    FROM public.app_config WHERE key = 'game_rules';
  v_minutes := COALESCE(v_minutes, 120);
  UPDATE public.game_sessions
     SET status = 'expired', ended_at = now(), reject_reason = 'expired'
   WHERE status = 'active' AND started_at < now() - make_interval(mins => v_minutes);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('expired_game_sessions', v_n);
END;
$$;

-- Daily 00:00 NPT: also reset daily PlayTime / game missions (caps are per NPT date already).
CREATE OR REPLACE FUNCTION public.expire_old_missions_and_reset_daily()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Kathmandu')::date;
BEGIN
  UPDATE public.missions_v2
  SET active = false
  WHERE active = true AND end_date IS NOT NULL AND end_date < v_today;

  UPDATE public.mission_progress mp
  SET progress_count = 0, completed = false, claimed = false, updated_at = now()
  FROM public.missions_v2 m
  WHERE mp.mission_id = m.id
    AND m.type IN ('spin', 'watch_video', 'playtime_minutes', 'play_games')
    AND (mp.progress_count > 0 OR mp.completed OR mp.claimed);

  PERFORM public.rpc_expire_stale_sessions();
END;
$$;

-- ─── 10. Grants ──────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.npt_date(timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_user_active(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_playtime_sync(uuid, jsonb, public.playtime_source, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_playtime_summary(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_game_session_start(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_game_session_end(uuid, uuid, int, int) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_video_reward_credit(uuid, uuid, text, text, int, int, int) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_expire_stale_sessions() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.expire_old_missions_and_reset_daily() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.npt_date(timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.assert_user_active(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_playtime_sync(uuid, jsonb, public.playtime_source, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_playtime_summary(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_game_session_start(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_game_session_end(uuid, uuid, int, int) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_video_reward_credit(uuid, uuid, text, text, int, int, int) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_expire_stale_sessions() TO service_role;
GRANT EXECUTE ON FUNCTION public.expire_old_missions_and_reset_daily() TO service_role;
