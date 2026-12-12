import { AppException } from '@app/common/exceptions/app.exception';
import { RewardsService, toRewardView } from './rewards.service';

describe('RewardsService', () => {
  const repo = {
    listForUser: jest.fn(),
    unclaimedSummary: jest.fn(),
    findForUser: jest.fn(),
    attemptExists: jest.fn(),
    startClaim: jest.fn(),
    settleClaim: jest.fn(),
  };
  const env: Record<string, string | undefined> = {};
  const config = { get: (k: string) => env[k] };
  let service: RewardsService;

  const reward = (over: Record<string, unknown> = {}) => ({
    id: 'r1',
    user_id: 'u1',
    source: 'scratch',
    amount: '50',
    reference_id: 'play1',
    idempotency_key: 'scratch:play1:win',
    description: 'Scratch card win',
    metadata: null,
    status: 'unclaimed',
    ledger_entry_id: null,
    ad_transaction_id: null,
    created_at: '2026-12-12T10:00:00Z',
    claimed_at: null,
    ...over,
  });
  const NONCE = 'ABCDEF00-0000-4000-8000-000000000000';

  beforeEach(() => {
    jest.clearAllMocks();
    for (const k of Object.keys(env)) delete env[k];
    service = new RewardsService(repo as any, config as any);
  });

  it('lists unclaimed rewards by default, filtered by source and reference', async () => {
    repo.listForUser.mockResolvedValue({ data: [reward()], pagination: { total: 1, hasNextPage: false } });
    const out = await service.list('u1', { source: 'scratch', reference_id: 'play1', limit: 5, skip: 0 } as any);
    expect(repo.listForUser).toHaveBeenCalledWith(
      'u1',
      { status: 'unclaimed', source: 'scratch', referenceId: 'play1' },
      { limit: 5, skip: 0 },
    );
    expect(out.data[0]).toMatchObject({ id: 'r1', amount: 50, metadata: {}, status: 'unclaimed' });
  });

  it('start returns the nonce and the SSV custom_data', async () => {
    repo.startClaim.mockResolvedValue({ nonce: 'n1', reward: reward() });
    const out = await service.startClaim('u1', 'r1');
    expect(out).toMatchObject({ nonce: 'n1', custom_data: 'claim:n1', reward: { id: 'r1' } });
  });

  it('confirm never credits without the dev flag: awaiting_verification until SSV lands', async () => {
    repo.attemptExists.mockResolvedValue(true);
    repo.findForUser.mockResolvedValue(reward());
    const out = await service.confirmClaim('u1', 'r1', { nonce: NONCE });
    expect(repo.attemptExists).toHaveBeenCalledWith('u1', 'r1', NONCE.toLowerCase());
    expect(repo.settleClaim).not.toHaveBeenCalled();
    expect(out.status).toBe('awaiting_verification');
  });

  it('confirm reports claimed once the SSV postback settled it', async () => {
    repo.attemptExists.mockResolvedValue(true);
    repo.findForUser.mockResolvedValue(reward({ status: 'claimed', claimed_at: '2026-12-12T10:01:00Z' }));
    const out = await service.confirmClaim('u1', 'r1', { nonce: NONCE });
    expect(out.status).toBe('claimed');
  });

  it('confirm rejects a nonce that was not issued for this reward', async () => {
    repo.attemptExists.mockResolvedValue(false);
    await expect(service.confirmClaim('u1', 'r1', { nonce: NONCE })).rejects.toBeInstanceOf(AppException);
    expect(repo.settleClaim).not.toHaveBeenCalled();
  });

  it('dev flag settles on confirm outside production', async () => {
    env.REWARD_CLAIM_TRUST_CLIENT = 'true';
    env.NODE_ENV = 'development';
    repo.attemptExists.mockResolvedValue(true);
    repo.settleClaim.mockResolvedValue({
      claimed: true,
      replayed: false,
      reward: reward({ status: 'claimed' }),
      wallet: { balance_cached: 150, locked_balance: 0 },
    });
    const out = await service.confirmClaim('u1', 'r1', { nonce: NONCE, ad_network: ' AdMob ' });
    expect(repo.settleClaim).toHaveBeenCalledWith('u1', NONCE.toLowerCase(), `client-trusted:${NONCE.toLowerCase()}`, 'AdMob');
    expect(out).toMatchObject({ status: 'claimed', wallet: { balance_cached: 150 } });
  });

  it('dev flag is ignored in production', async () => {
    env.REWARD_CLAIM_TRUST_CLIENT = 'true';
    env.NODE_ENV = 'production';
    repo.attemptExists.mockResolvedValue(true);
    repo.findForUser.mockResolvedValue(reward());
    const out = await service.confirmClaim('u1', 'r1', { nonce: NONCE });
    expect(repo.settleClaim).not.toHaveBeenCalled();
    expect(out.status).toBe('awaiting_verification');
  });

  it('get throws NOT_FOUND for another user', async () => {
    repo.findForUser.mockResolvedValue(null);
    await expect(service.get('u2', 'r1')).rejects.toBeInstanceOf(AppException);
  });

  it('toRewardView coerces bigint amounts', () => {
    expect(toRewardView(reward({ amount: '1200' }) as any).amount).toBe(1200);
  });
});
