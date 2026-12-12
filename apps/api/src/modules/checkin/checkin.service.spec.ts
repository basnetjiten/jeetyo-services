import { CheckinService } from './checkin.service';

describe('CheckinService', () => {
  const checkinRepo = {
    getState: jest.fn(),
    claim: jest.fn(),
  };

  let service: CheckinService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new CheckinService(checkinRepo as any);
  });

  describe('getState', () => {
    it('returns check-in state from repository', async () => {
      const mockState = {
        todayNpt: '2026-11-28',
        claimedToday: false,
        currentStreakDay: 0,
        ladder: [{ day_number: 1, reward_coins: 10, is_bonus: false }],
      };
      checkinRepo.getState.mockResolvedValue(mockState);

      const result = await service.getState('user-1');

      expect(result).toEqual(mockState);
      expect(checkinRepo.getState).toHaveBeenCalledWith('user-1');
    });
  });

  describe('claim', () => {
    it('delegates to repository and returns claim response', async () => {
      const mockResponse = {
        streak_day: 1,
        coins_awarded: 10,
        next_reward: 15,
        wallet: {
          balance_cached: 10,
          locked_balance: 0,
          lifetime_earned: 10,
          lifetime_withdrawn: 0,
        },
        ledger_entry: {
          id: 'le-1',
          amount: 10,
          balance_before: 0,
          balance_after: 10,
          created_at: '2026-11-28T00:00:00Z',
        },
      };
      checkinRepo.claim.mockResolvedValue(mockResponse);

      const result = await service.claim('user-1');

      expect(result).toEqual(mockResponse);
      expect(checkinRepo.claim).toHaveBeenCalledWith('user-1');
    });

    it('propagates ALREADY_CLAIMED error from repository', async () => {
      const error = new Error('ALREADY_CLAIMED: today (2026-11-28) check-in already claimed');
      checkinRepo.claim.mockRejectedValue(error);

      await expect(service.claim('user-1')).rejects.toThrow('ALREADY_CLAIMED');
    });

    it('propagates ACCOUNT_NOT_ACTIVE error from repository', async () => {
      const error = new Error('ACCOUNT_NOT_ACTIVE: user account is not active');
      checkinRepo.claim.mockRejectedValue(error);

      await expect(service.claim('user-1')).rejects.toThrow('ACCOUNT_NOT_ACTIVE');
    });
  });
});
