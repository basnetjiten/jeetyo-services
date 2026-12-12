-- Sprint 9 part 2: provider postback secrets → Supabase Vault

-- ─── 2. Provider secrets in Vault ────────────────────────────────────────────
-- Writing providers.secret_key (admin API, SQL) stores the value in vault.secrets as
-- 'provider_secret:<code>' and nulls the column, so no plaintext secret is ever at rest.
CREATE OR REPLACE FUNCTION public.trg_providers_secret_to_vault()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_name text := 'provider_secret:' || NEW.code;
  v_id uuid;
BEGIN
  IF NEW.secret_key IS NULL OR btrim(NEW.secret_key) = '' THEN
    NEW.secret_key := NULL;
    RETURN NEW;
  END IF;
  SELECT id INTO v_id FROM vault.secrets WHERE name = v_name;
  IF v_id IS NULL THEN
    PERFORM vault.create_secret(NEW.secret_key, v_name, 'Postback signing secret: ' || NEW.code);
  ELSE
    PERFORM vault.update_secret(v_id, NEW.secret_key);
  END IF;
  NEW.secret_key := NULL;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER providers_secret_to_vault
  BEFORE INSERT OR UPDATE OF secret_key ON public.providers
  FOR EACH ROW EXECUTE FUNCTION public.trg_providers_secret_to_vault();

-- Move the existing plaintext secrets.
UPDATE public.providers SET secret_key = secret_key WHERE secret_key IS NOT NULL;

CREATE OR REPLACE FUNCTION public.get_provider_secret(p_code text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'provider_secret:' || p_code;
$$;

CREATE OR REPLACE FUNCTION public.provider_has_secret(p_code text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'provider_secret:' || p_code);
$$;

-- ─── Grants ──────────────────────────────────────────────────────────────────
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.trg_providers_secret_to_vault()',
    'public.get_provider_secret(text)',
    'public.provider_has_secret(text)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;
