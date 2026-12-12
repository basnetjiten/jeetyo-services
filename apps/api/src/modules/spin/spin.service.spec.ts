import { ConfigService } from '@nestjs/config';
import { SpinService } from './spin.service';

describe('SpinService', () => {
  const spinRepo = {
    getActiveSegments: jest.fn(),
    getSpinsUsedToday: jest.fn(),
    getDailyLimit: jest.fn(),
    claimSpin: jest.fn(),
  };
  const configService = {
    get: (key: string) => (key === 'SPIN_DAILY_LIMIT' ? 3 : undefined),
  } as unknown as ConfigService;

  let service: SpinService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new SpinService(spinRepo as any, configService);
  });

  describe('getState', () => {
    it('returns spin state with segments and remaining spins', async () => {
      const segments = [
        {
          id: 'seg-1',
          label: '10 Coins',
          reward_coins: 10,
          weight: 80,
          color_hex: '#000',
          sort_order: 1,
        },
        {
          id: 'seg-2',
          label: '100 Coins',
          reward_coins: 100,
          weight: 20,
          color_hex: '#fff',
          sort_order: 2,
        },
      ];
      spinRepo.getActiveSegments.mockResolvedValue(segments);
      spinRepo.getSpinsUsedToday.mockResolvedValue(1);
      spinRepo.getDailyLimit.mockResolvedValue(3);

      const result = await service.getState('user-1');

      expect(result).toEqual({
        daily_limit: 3,
        spins_used_today: 1,
        spins_remaining: 2,
        segments,
      });
      expect(spinRepo.getActiveSegments).toHaveBeenCalled();
      expect(spinRepo.getSpinsUsedToday).toHaveBeenCalledWith('user-1');
      expect(spinRepo.getDailyLimit).toHaveBeenCalledWith(3);
    });

    it('uses the server-side limit from app_config over the env fallback', async () => {
      spinRepo.getActiveSegments.mockResolvedValue([]);
      spinRepo.getSpinsUsedToday.mockResolvedValue(4);
      spinRepo.getDailyLimit.mockResolvedValue(5);

      const result = await service.getState('user-1');
      expect(result.daily_limit).toBe(5);
      expect(result.spins_remaining).toBe(1);
    });
  });

  describe('claim', () => {
    it('delegates to repository with daily limit (server-side RNG)', async () => {
      const mockResponse = {
        segment_index: 1,
        segment_label: '10 Coins',
        coins_awarded: 10,
        spins_remaining: 2,
        wallet: {
          balance_cached: 10,
          locked_balance: 0,
          lifetime_earned: 10,
          lifetime_withdrawn: 0,
        },
      };
      spinRepo.claimSpin.mockResolvedValue(mockResponse);

      const result = await service.claim('user-1');

      expect(result).toEqual(mockResponse);
      // Server-side RNG: repository called with just userId and dailyLimit
      expect(spinRepo.claimSpin).toHaveBeenCalledWith('user-1', 3);
    });

    it('uses default daily limit of 3 when config not set', async () => {
      const configServiceNoLimit = {
        get: () => undefined,
      } as unknown as ConfigService;
      const serviceNoLimit = new SpinService(spinRepo as any, configServiceNoLimit);
      spinRepo.claimSpin.mockResolvedValue({
        segment_index: 1,
        coins_awarded: 10,
        spins_remaining: 2,
      });

      await serviceNoLimit.claim('user-1');

      expect(spinRepo.claimSpin).toHaveBeenCalledWith('user-1', 3);
    });

    it('propagates DAILY_CAP_REACHED error from repository', async () => {
      const error = new Error('DAILY_CAP_REACHED: max 3 spins reached for today');
      spinRepo.claimSpin.mockRejectedValue(error);

      await expect(service.claim('user-1')).rejects.toThrow('DAILY_CAP_REACHED');
    });

    it('propagates ACCOUNT_NOT_ACTIVE error from repository', async () => {
      const error = new Error('ACCOUNT_NOT_ACTIVE: user account is not active');
      spinRepo.claimSpin.mockRejectedValue(error);

      await expect(service.claim('user-1')).rejects.toThrow('ACCOUNT_NOT_ACTIVE');
    });
  });
});
