-- The `me` Edge Function reads app_config.coin_rate with the user's JWT.
ALTER POLICY app_config_read_authenticated ON public.app_config
  USING (key IN ('economy', 'legal', 'spin_rules', 'withdrawal_config', 'coin_rate'));
