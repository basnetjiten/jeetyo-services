-- 11_security_audit.test.sql
-- Sprint 9 security audit, as repeatable checks:
--   * RLS penetration: a signed-in user sees only their own rows in every table/view,
--     anon sees nothing, no table is writable by client roles, every table has RLS.
--   * No SECURITY DEFINER function is executable by anon/authenticated.
--   * Secrets: provider secrets live in Vault, never readable by clients; password_hash and
--     internal config are not readable by users.
--   * SQL injection: hostile strings reach RPCs as data, never as SQL.
--   * Rate limits: the counter is atomic and the N+1th call is refused.

BEGIN;
SELECT extensions.plan(22);

CREATE FUNCTION pg_temp.mk_user(p_id uuid, p_email text) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
  VALUES ('00000000-0000-0000-0000-000000000000', p_id, 'authenticated', 'authenticated', p_email,
    extensions.crypt('Password123!', extensions.gen_salt('bf')), now(),
    '{"provider":"email","providers":["email"]}'::jsonb, '{"full_name":"Sec Tester"}'::jsonb, now(), now());
$$;

-- Victim B with data in many user-scoped tables; attacker A with none.
SELECT pg_temp.mk_user('59000000-0000-0000-0000-00000000000a', 's9_attacker@jeetyo.test');
SELECT pg_temp.mk_user('59000000-0000-0000-0000-00000000000b', 's9_victim@jeetyo.test');
SELECT public.rpc_wallet_credit('59000000-0000-0000-0000-00000000000b', 500, 'offerwall', NULL, 's9-victim');
SELECT public.queue_notification('59000000-0000-0000-0000-00000000000b', 'system', 'Hi', 'Secret', '{}', NULL, NULL, 's9-n');
INSERT INTO public.user_devices (user_id, device_id_hash, platform) VALUES ('59000000-0000-0000-0000-00000000000b', 's9-victim-device', 'android');

-- Visible rows that are NOT the caller's, per table/view, evaluated as p_role.
CREATE FUNCTION pg_temp.leaks(p_role text, p_sub uuid) RETURNS text[]
LANGUAGE plpgsql AS $$
DECLARE r record; n bigint; v_out text[] := ARRAY[]::text[]; v_key text;
BEGIN
  PERFORM set_config('request.jwt.claims', json_build_object('sub', p_sub, 'role', p_role)::text, true);
  EXECUTE format('SET LOCAL ROLE %I', p_role);
  FOR r IN SELECT c.relname::text AS t FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
            WHERE ns.nspname = 'public' AND c.relkind IN ('r', 'v', 'm') LOOP
    SELECT CASE WHEN r.t IN ('users', 'profiles') THEN 'id'
                WHEN EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                               AND table_name = r.t AND column_name = 'user_id') THEN 'user_id' END INTO v_key;
    CONTINUE WHEN v_key IS NULL;
    BEGIN
      EXECUTE format('SELECT count(*) FROM public.%I WHERE %I IS DISTINCT FROM %L::uuid', r.t, v_key, p_sub) INTO n;
      IF n > 0 THEN v_out := array_append(v_out, r.t || '=' || n); END IF;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  RESET ROLE;
  RETURN v_out;
END;
$$;

-- ── RLS penetration ──────────────────────────────────────────────────────────
SELECT extensions.is(pg_temp.leaks('authenticated', '59000000-0000-0000-0000-00000000000a'), ARRAY[]::text[],
  'signed-in user A cannot read any other user''s rows (all tables + views)');
SELECT extensions.is(pg_temp.leaks('anon', '59000000-0000-0000-0000-00000000000a'), ARRAY[]::text[],
  'anon cannot read any user-scoped rows');

SELECT extensions.is(
  (SELECT array_agg(c.relname::text ORDER BY 1) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity),
  NULL, 'every public table has RLS enabled');

SELECT extensions.is(
  (SELECT array_agg(DISTINCT c.relname::text || ':' || r.role || ':' || cmd.cmd)
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     CROSS JOIN (VALUES ('anon'), ('authenticated')) r(role)
     CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE')) cmd(cmd)
    WHERE n.nspname = 'public' AND c.relkind = 'r'
      AND has_table_privilege(r.role, c.oid, cmd.cmd)
      AND EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname
                    AND p.cmd IN (cmd.cmd, 'ALL') AND (r.role = ANY (p.roles) OR 'public' = ANY (p.roles)))),
  NULL, 'no table is writable by anon or authenticated (no write grant + policy combination)');

SELECT extensions.is(
  (SELECT array_agg(c.relname::text) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'v')
      AND has_table_privilege('anon', c.oid, 'SELECT')
      AND (NOT c.relrowsecurity OR EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public'
            AND p.tablename = c.relname AND p.cmd IN ('SELECT', 'ALL') AND ('anon' = ANY (p.roles) OR 'public' = ANY (p.roles))))
      AND c.relkind = 'r'),
  NULL, 'anon has no readable table');

-- Attempted writes/reads as A (run under the client role; SQLSTATE returned, '' = success)
CREATE FUNCTION pg_temp.as_user(p_sub uuid, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_state text := '';
BEGIN
  PERFORM set_config('request.jwt.claims', json_build_object('sub', p_sub, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN others THEN v_state := SQLSTATE;
  END;
  RESET ROLE;
  RETURN v_state;
END;
$$;
CREATE FUNCTION pg_temp.as_user_value(p_sub uuid, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  PERFORM set_config('request.jwt.claims', json_build_object('sub', p_sub, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  EXECUTE p_sql INTO v;
  RESET ROLE;
  RETURN v;
END;
$$;

SELECT extensions.is(pg_temp.as_user('59000000-0000-0000-0000-00000000000a',
  $$UPDATE public.wallets SET balance_cached = 999999 WHERE user_id = '59000000-0000-0000-0000-00000000000b'$$),
  '42501', 'A cannot update B''s wallet');
SELECT extensions.is(pg_temp.as_user('59000000-0000-0000-0000-00000000000a',
  $$INSERT INTO public.ledger_entries (user_id, entry_type, source, amount, balance_before, balance_after, locked_before, locked_after)
    VALUES ('59000000-0000-0000-0000-00000000000a', 'credit', 'bonus', 1000000, 0, 1000000, 0, 0)$$),
  '42501', 'A cannot mint coins by inserting ledger rows');
SELECT extensions.ok(pg_temp.as_user('59000000-0000-0000-0000-00000000000a',
  $$DELETE FROM public.notifications WHERE user_id = '59000000-0000-0000-0000-00000000000b'$$) IN ('42501', '')
  AND EXISTS (SELECT 1 FROM public.notifications WHERE user_id = '59000000-0000-0000-0000-00000000000b'),
  'A cannot delete B''s notifications (refused or 0 rows; B''s data intact)');
SELECT extensions.is(pg_temp.as_user('59000000-0000-0000-0000-00000000000a',
  $$SELECT public.rpc_wallet_credit('59000000-0000-0000-0000-00000000000a', 1000, 'bonus')$$),
  '42501', 'A cannot call wallet RPCs directly');
SELECT extensions.is(pg_temp.as_user('59000000-0000-0000-0000-00000000000a',
  $$SELECT password_hash FROM public.users WHERE id = '59000000-0000-0000-0000-00000000000a'$$),
  '42501', 'users cannot read their own password_hash');
SELECT extensions.is(pg_temp.as_user_value('59000000-0000-0000-0000-00000000000a',
  $$SELECT count(*)::text FROM public.app_config WHERE key IN ('fraud_config', 'ops_config', 'referral_config', 'store_config')$$),
  '0', 'internal config (fraud thresholds etc.) is not readable by users');
SELECT extensions.is(pg_temp.as_user_value('59000000-0000-0000-0000-00000000000a',
  $$SELECT COALESCE(fraud_score::text, 'null') FROM public.profiles WHERE id = '59000000-0000-0000-0000-00000000000a'$$),
  'null', 'profiles view does not expose fraud_score');
SELECT extensions.is(pg_temp.as_user('59000000-0000-0000-0000-00000000000a', $$SELECT * FROM vault.decrypted_secrets$$),
  '42501', 'users cannot read Vault');

-- ── Functions + secrets ──────────────────────────────────────────────────────
SELECT extensions.is(
  (SELECT array_agg(p.proname::text ORDER BY 1) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     LEFT JOIN pg_depend d ON d.objid = p.oid AND d.deptype = 'e'
    WHERE n.nspname = 'public' AND p.prosecdef AND d.objid IS NULL
      AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE'))),
  NULL, 'no SECURITY DEFINER function is executable by anon/authenticated');
SELECT extensions.is((SELECT count(*)::int FROM public.providers WHERE secret_key IS NOT NULL), 0,
  'no plaintext provider secret at rest');
UPDATE public.providers SET secret_key = 's9-rotated-secret' WHERE code = 'cpx_research';
SELECT extensions.is(
  (SELECT secret_key FROM public.providers WHERE code = 'cpx_research') IS NULL
    AND public.get_provider_secret('cpx_research') = 's9-rotated-secret',
  true, 'writing a provider secret stores it in Vault and nulls the column');

-- ── SQL injection (hostile input stays data) ─────────────────────────────────
SELECT extensions.throws_like(
  $$SELECT public.rpc_apply_referral('59000000-0000-0000-0000-00000000000a', $q$' OR 1=1; DROP TABLE public.users; --$q$)$$,
  'INVALID_REFERRAL_CODE%', 'referral code injection is just an unknown code');
SELECT extensions.is(
  public.rpc_playtime_sync('59000000-0000-0000-0000-00000000000a',
    jsonb_build_array(jsonb_build_object('package_name', $q$com.x'); DROP TABLE public.wallets; --$q$,
      'started_at', now() - interval '40 minutes', 'ended_at', now() - interval '10 minutes', 'minutes', 30)))
    ->'sessions_rejected'->0->>'reason',
  'package_not_enabled', 'package_name injection is rejected as an unknown package');
SELECT extensions.throws_like(
  $$SELECT public.store_validate_fields('[{"key":"player_tag","pattern":"^[0-9]+$"}]', $q${"player_tag":"1; DELETE FROM public.ledger_entries"}$q$)$$,
  'VALIDATION_ERROR: player_tag is invalid%', 'order field injection fails validation');
SELECT extensions.ok(to_regclass('public.users') IS NOT NULL AND to_regclass('public.wallets') IS NOT NULL,
  'tables survived the injection attempts');

-- ── Rate limit atomicity ─────────────────────────────────────────────────────
SELECT public.rpc_check_rate_limit('59000000-0000-0000-0000-00000000000a', 's9_test', 3600, 3) FROM generate_series(1, 3);
SELECT extensions.is(
  (public.rpc_check_rate_limit('59000000-0000-0000-0000-00000000000a', 's9_test', 3600, 3)->>'allowed')::boolean,
  false, 'the 4th call in a 3-per-hour window is refused');
SELECT extensions.is(
  (public.rpc_check_rate_limit('59000000-0000-0000-0000-00000000000b', 's9_test', 3600, 3)->>'allowed')::boolean,
  true, 'limits are per user');

SELECT * FROM extensions.finish();
ROLLBACK;
