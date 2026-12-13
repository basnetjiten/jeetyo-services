import { AppException } from '@app/common/exceptions/app.exception';
import { ChancesService } from './chances.service';

describe('ChancesService', () => {
  const repo = {
    start: jest.fn(),
    settle: jest.fn(),
    findAttempt: jest.fn(),
    grantedToday: jest.fn(),
  };
  const env: Record<string, string | undefined> = {};
  const config = { get: (k: string) => env[k] };
  const NONCE = 'ABCDEF00-0000-4000-8000-000000000000';
  const attempt = (over: Record<string, unknown> = {}) => ({
    nonce: NONCE.toLowerCase(),
    user_id: 'u1',
    game: 'spin',
    status: 'issued',
    ...over,
  });
  let service: ChancesService;

  beforeEach(() => {
    jest.clearAllMocks();
    for (const k of Object.keys(env)) delete env[k];
    service = new ChancesService(repo as any, config as any);
  });

  it('start returns the nonce and the SSV custom_data', async () => {
    repo.start.mockResolvedValue({ nonce: 'n1', game: 'scratch', granted_today: 1, max_per_day: 20 });
    const out = await service.start('u1', 'scratch');
    expect(repo.start).toHaveBeenCalledWith('u1', 'scratch');
    expect(out).toEqual({ nonce: 'n1', custom_data: 'chance:n1', game: 'scratch', granted_today: 1, max_per_day: 20 });
  });

  it('rejects games without a daily limit', async () => {
    await expect(service.start('u1', 'tic_tac_toe')).rejects.toBeInstanceOf(AppException);
    expect(repo.start).not.toHaveBeenCalled();
  });

  it('confirm never grants without the dev flag: awaiting_verification until SSV lands', async () => {
    repo.findAttempt.mockResolvedValue(attempt());
    repo.grantedToday.mockResolvedValue(0);
    const out = await service.confirm('u1', 'spin', { nonce: NONCE });
    expect(repo.findAttempt).toHaveBeenCalledWith('u1', 'spin', NONCE.toLowerCase());
    expect(repo.settle).not.toHaveBeenCalled();
    expect(out.status).toBe('awaiting_verification');
  });

  it('confirm reports granted once the postback settled it', async () => {
    repo.findAttempt.mockResolvedValue(attempt({ status: 'granted' }));
    repo.grantedToday.mockResolvedValue(1);
    const out = await service.confirm('u1', 'spin', { nonce: NONCE });
    expect(out).toEqual({ status: 'granted', game: 'spin', granted_today: 1 });
    expect(repo.settle).not.toHaveBeenCalled();
  });

  it('confirm settles on the client word only with REWARD_CLAIM_TRUST_CLIENT outside production', async () => {
    env.REWARD_CLAIM_TRUST_CLIENT = 'true';
    env.NODE_ENV = 'development';
    repo.findAttempt.mockResolvedValue(attempt());
    repo.settle.mockResolvedValue({ granted: true, replayed: false, game: 'spin', granted_today: 1 });
    const out = await service.confirm('u1', 'spin', { nonce: NONCE, ad_network: 'AdMob' });
    expect(repo.settle).toHaveBeenCalledWith('u1', NONCE.toLowerCase(), `client-trusted:${NONCE.toLowerCase()}`, 'AdMob');
    expect(out.status).toBe('granted');

    env.NODE_ENV = 'production';
    repo.settle.mockClear();
    const prod = await service.confirm('u1', 'spin', { nonce: NONCE });
    expect(repo.settle).not.toHaveBeenCalled();
    expect(prod.status).toBe('awaiting_verification');
  });

  it('confirm rejects a nonce that was not issued to this user for this game', async () => {
    repo.findAttempt.mockResolvedValue(null);
    await expect(service.confirm('u1', 'slots', { nonce: NONCE })).rejects.toBeInstanceOf(AppException);
  });
});
