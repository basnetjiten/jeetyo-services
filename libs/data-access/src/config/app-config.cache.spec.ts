import { escapeOrFilterValue } from '../repository/base.repo';
import { getPublicAppConfig, invalidateAppConfig } from './app-config.cache';

describe('app_config cache + public allowlist', () => {
  const rows = [
    { key: 'economy', value: { coins_per_npr: 100 } },
    { key: 'fraud_config', value: { review_at: 70 } },
    { key: 'ops_config', value: { user_revenue_share: 0.5 } },
    {
      key: 'referral_config',
      value: { referee_bonus_coins: 250, commission_pct: 5, qualification_threshold_coins: 500 },
    },
    { key: 'withdrawal_config', value: { tiers: [] } },
  ];
  const select = jest.fn().mockResolvedValue({ data: rows, error: null });
  const supabase: any = { admin: { from: () => ({ select }) } };

  beforeEach(() => {
    invalidateAppConfig();
    select.mockClear();
  });

  it('never exposes internal keys (fraud/ops) and trims referral config', async () => {
    const cfg = await getPublicAppConfig(supabase);
    expect(Object.keys(cfg).sort()).toEqual(['economy', 'referral', 'withdrawal_config']);
    expect(cfg.referral).toEqual({ referee_bonus_coins: 250, commission_pct: 5 });
  });

  it('caches for the TTL and single-flights concurrent misses', async () => {
    await Promise.all([
      getPublicAppConfig(supabase),
      getPublicAppConfig(supabase),
      getPublicAppConfig(supabase),
    ]);
    await getPublicAppConfig(supabase);
    expect(select).toHaveBeenCalledTimes(1);
    invalidateAppConfig();
    await getPublicAppConfig(supabase);
    expect(select).toHaveBeenCalledTimes(2);
  });

  it('escapeOrFilterValue neutralises PostgREST filter injection', () => {
    expect(escapeOrFilterValue('x),id.eq.(1')).toBe('x),id.eq.(1'); // quoted by caller → literal text
    expect(escapeOrFilterValue('a"b\\c')).toBe('a\\"b\\\\c');
    expect(escapeOrFilterValue('100%_*off')).toBe('100off');
    expect(escapeOrFilterValue('x'.repeat(500))).toHaveLength(100);
  });
});
