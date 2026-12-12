-- 20261129104456_disable_unsafe_providers.sql
-- Providers must never be enabled with stub/test or missing secrets: their postbacks
-- would be forgeable. Applies to every environment; enable a provider only after setting
-- its real secret (PUT /v1/admin/providers/:id) and a passing test-postback.
-- admob_ssv: the API only checks a signature is present, not that it is valid
-- (Google ECDSA verification pending), so it stays disabled until that ships.
UPDATE public.providers
SET is_enabled = false
WHERE is_enabled
  AND (secret_key IS NULL OR secret_key LIKE 'stub-secret-%' OR secret_key LIKE 'test-secret-%' OR code = 'admob_ssv');
