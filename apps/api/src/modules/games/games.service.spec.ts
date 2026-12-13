import { GamesService } from './games.service';

describe('GamesService', () => {
  const gamesRepo = {
    listActive: jest.fn(),
    listGameSessions: jest.fn(),
    listVideoSessions: jest.fn(),
    findBuiltinId: jest.fn(),
    startSession: jest.fn(),
    endSession: jest.fn(),
  };
  const rewardsRepo = { listForUser: jest.fn() };
  let service: GamesService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new GamesService(gamesRepo as any, rewardsRepo as any);
  });

  it('lists the active catalog with defaults and category filter', async () => {
    gamesRepo.listActive.mockResolvedValue({
      data: [],
      pagination: { total: 0, hasNextPage: false },
    });
    await service.listActive({ searchText: 'tower' } as any, 'arcade');
    expect(gamesRepo.listActive).toHaveBeenCalledWith(
      { limit: 20, skip: 0, searchText: 'tower' },
      'arcade',
    );
  });

  it('scopes game and video history to the caller', async () => {
    await service.listGameSessions('u1', { limit: 5, skip: 10 } as any);
    await service.listVideoSessions('u1', {} as any);
    expect(gamesRepo.listGameSessions).toHaveBeenCalledWith('u1', { limit: 5, skip: 10 });
    expect(gamesRepo.listVideoSessions).toHaveBeenCalledWith('u1', { limit: 20, skip: 0 });
  });

  it('starts an in-app game session by code', async () => {
    gamesRepo.findBuiltinId.mockResolvedValue('g1');
    gamesRepo.startSession.mockResolvedValue({ session_id: 's1' });
    await expect(service.startSession('u1', { game_code: 'sudoku' })).resolves.toEqual({ session_id: 's1' });
    expect(gamesRepo.startSession).toHaveBeenCalledWith('u1', 'g1');
  });

  it('refuses an unknown game code', async () => {
    gamesRepo.findBuiltinId.mockResolvedValue(null);
    await expect(service.startSession('u1', { game_code: 'nope' })).rejects.toThrow();
    expect(gamesRepo.startSession).not.toHaveBeenCalled();
  });

  it('ends a session and returns the held reward to claim', async () => {
    gamesRepo.endSession.mockResolvedValue({ session_id: 's1', status: 'completed', coins_credited: 3 });
    rewardsRepo.listForUser.mockResolvedValue({
      data: [{ id: 'r1', source: 'game', amount: '3', reference_id: 's1', status: 'unclaimed', metadata: {} }],
      pagination: { total: 1, hasNextPage: false },
    });
    const out = await service.endSession('u1', 's1', 95);
    expect(gamesRepo.endSession).toHaveBeenCalledWith('u1', 's1', 95, 0);
    expect(rewardsRepo.listForUser).toHaveBeenCalledWith('u1', { source: 'game', referenceId: 's1' }, { limit: 1, skip: 0 });
    expect(out.pending_reward).toMatchObject({ id: 'r1', amount: 3 });
  });

  it('ends a rejected session with no reward', async () => {
    gamesRepo.endSession.mockResolvedValue({ session_id: 's1', status: 'rejected', coins_credited: 0 });
    rewardsRepo.listForUser.mockResolvedValue({ data: [], pagination: { total: 0, hasNextPage: false } });
    expect((await service.endSession('u1', 's1', 5)).pending_reward).toBeNull();
  });
});
