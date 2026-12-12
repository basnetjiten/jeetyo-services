import { AppException } from '@app/common/exceptions/app.exception';
import { AD_CLAIMS_PER_DAY_CAP, AdRewardsService, toView } from './ad-rewards.service';

describe('AdRewardsService', () => {
  const claimsRepo = {
    recordPending: jest.fn(),
    countSince: jest.fn(),
    listForUser: jest.fn(),
  };
  let service: AdRewardsService;

  const row = (over: Record<string, unknown> = {}) => ({
    id: 'c1',
    user_id: 'u1',
    nonce: 'n1',
    ad_network: 'AdMob',
    perk: 'streak_shield',
    status: 'pending',
    transaction_id: null,
    reject_reason: null,
    created_at: new Date().toISOString(),
    settled_at: null,
    ...over,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    service = new AdRewardsService(claimsRepo as any);
  });

  it('records a pending claim with a lower-cased nonce', async () => {
    claimsRepo.countSince.mockResolvedValue(0);
    claimsRepo.recordPending.mockResolvedValue(row());
    const out = await service.recordPending('u1', { nonce: 'ABCDEF00-0000-4000-8000-000000000000', ad_network: ' AdMob ' });
    expect(claimsRepo.recordPending).toHaveBeenCalledWith('u1', 'abcdef00-0000-4000-8000-000000000000', 'AdMob');
    expect(out.status).toBe('pending');
  });

  it('refuses past the daily cap', async () => {
    claimsRepo.countSince.mockResolvedValue(AD_CLAIMS_PER_DAY_CAP);
    await expect(service.recordPending('u1', { nonce: 'abcdef00-0000-4000-8000-000000000000' })).rejects.toBeInstanceOf(
      AppException,
    );
    expect(claimsRepo.recordPending).not.toHaveBeenCalled();
  });

  it('shows a pending claim older than an hour as expired, settled ones unchanged', () => {
    const now = Date.parse('2026-12-12T12:00:00Z');
    expect(toView(row({ created_at: '2026-12-12T10:00:00Z' }) as any, now).status).toBe('expired');
    expect(toView(row({ created_at: '2026-12-12T11:30:00Z' }) as any, now).status).toBe('pending');
    expect(toView(row({ created_at: '2026-12-12T10:00:00Z', status: 'granted' }) as any, now).status).toBe('granted');
  });

  it('lists claims as views with pagination', async () => {
    claimsRepo.listForUser.mockResolvedValue({ data: [row({ status: 'capped' })], pagination: { total: 1, hasNextPage: false } });
    const out = await service.listForUser('u1', { limit: 20, skip: 0 } as any);
    expect(out.data[0]).toMatchObject({ id: 'c1', status: 'capped', perk: 'streak_shield' });
    expect(out.pagination.total).toBe(1);
  });
});
