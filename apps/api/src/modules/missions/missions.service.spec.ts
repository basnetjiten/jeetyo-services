import { MissionsService } from './missions.service';

describe('MissionsService', () => {
  const missionsRepo = {
    listForUser: jest.fn(),
    claimMission: jest.fn(),
    updateProgress: jest.fn(),
  };

  let service: MissionsService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new MissionsService(missionsRepo as any);
  });

  describe('listForUser', () => {
    it('returns paginated missions with progress and claim status', async () => {
      const mockMissions = [
        {
          id: 'mission-1',
          title_en: '7-Day Check-in Streak',
          title_ne: '७ दिन चेक-इन स्ट्रिक',
          description_en: 'Complete check-in for 7 consecutive days',
          description_ne: '७ दिन सम्म निरन्तर चेक-इन गर्नुहोस्',
          type: 'checkin_streak',
          target_count: 7,
          reward_coins: 500,
          active: true,
          start_date: '2026-01-01',
          end_date: null,
          created_at: '2026-01-01T00:00:00Z',
          current_period: '2026-11-28',
          claimed: false,
          progress_count: 3,
          completed: false,
        },
        {
          id: 'mission-2',
          title_en: 'Spin the Wheel Daily',
          title_ne: 'दैनिक ह्वील घुमाउनुहोस्',
          description_en: 'Use at least one spin today',
          description_ne: 'आज कम्तिमा एक स्पिन प्रयोग गर्नुहोस्',
          type: 'spin',
          target_count: 1,
          reward_coins: 50,
          active: true,
          start_date: '2026-01-01',
          end_date: null,
          created_at: '2026-01-01T00:00:00Z',
          current_period: '2026-11-28',
          claimed: false,
          progress_count: 1,
          completed: true,
        },
      ];
      missionsRepo.listForUser.mockResolvedValue({
        data: mockMissions,
        pagination: { total: 2, hasNextPage: false },
      });

      const result = await service.listForUser('user-1', { limit: 20, skip: 0 });

      expect(result.data).toHaveLength(2);
      expect(result.data[0].type).toBe('checkin_streak');
      expect(result.data[0].progress_count).toBe(3);
      expect(result.data[1].completed).toBe(true);
      expect(missionsRepo.listForUser).toHaveBeenCalledWith('user-1', {
        limit: 20,
        skip: 0,
        orderBy: undefined,
        order: undefined,
        searchText: undefined,
      });
    });
  });

  describe('claimMission', () => {
    it('delegates to repository and returns claim response', async () => {
      const mockResponse = {
        coins_awarded: 500,
        wallet: {
          balance_cached: 500,
          locked_balance: 0,
          lifetime_earned: 500,
          lifetime_withdrawn: 0,
        },
        ledger_entry: {
          id: 'le-1',
          amount: 500,
          balance_before: 0,
          balance_after: 500,
          created_at: '2026-11-28T00:00:00Z',
        },
      };
      missionsRepo.claimMission.mockResolvedValue(mockResponse);

      const result = await service.claimMission('user-1', 'mission-1');

      expect(result).toEqual(mockResponse);
      expect(missionsRepo.claimMission).toHaveBeenCalledWith('user-1', 'mission-1');
    });

    it('propagates NOT_COMPLETED error from repository', async () => {
      const error = new Error('NOT_COMPLETED: mission target not yet reached');
      missionsRepo.claimMission.mockRejectedValue(error);

      await expect(service.claimMission('user-1', 'mission-1')).rejects.toThrow('NOT_COMPLETED');
    });

    it('propagates ALREADY_CLAIMED error from repository', async () => {
      const error = new Error('ALREADY_CLAIMED: mission reward already claimed');
      missionsRepo.claimMission.mockRejectedValue(error);

      await expect(service.claimMission('user-1', 'mission-1')).rejects.toThrow('ALREADY_CLAIMED');
    });

    it('propagates MISSION_EXPIRED error from repository', async () => {
      const error = new Error('MISSION_EXPIRED: mission is not available today');
      missionsRepo.claimMission.mockRejectedValue(error);

      await expect(service.claimMission('user-1', 'mission-1')).rejects.toThrow('MISSION_EXPIRED');
    });
  });

  describe('updateMissionProgress', () => {
    it('calls repository with mission type and increment', async () => {
      const mockResponse = {
        updated: true,
        mission_id: 'mission-1',
        mission_type: 'checkin_streak',
        progress_count: 4,
        target_count: 7,
        completed: false,
        just_completed: false,
      };
      missionsRepo.updateProgress.mockResolvedValue(mockResponse);

      const result = await service.updateMissionProgress('user-1', 'checkin_streak', 1);

      expect(result).toEqual(mockResponse);
      expect(missionsRepo.updateProgress).toHaveBeenCalledWith('user-1', 'checkin_streak', 1);
    });

    it('uses default increment of 1', async () => {
      missionsRepo.updateProgress.mockResolvedValue({ updated: true });

      await service.updateMissionProgress('user-1', 'spin');

      expect(missionsRepo.updateProgress).toHaveBeenCalledWith('user-1', 'spin', 1);
    });

    it('handles no active mission for type', async () => {
      const mockResponse = { updated: false, reason: 'no_active_mission' };
      missionsRepo.updateProgress.mockResolvedValue(mockResponse);

      const result = await service.updateMissionProgress('user-1', 'watch_ads', 1);

      expect(result.updated).toBe(false);
      expect(result.reason).toBe('no_active_mission');
    });
  });
});
