import { PlaytimeService } from './playtime.service';

describe('PlaytimeService', () => {
  const playtimeRepo = { summary: jest.fn(), listSessions: jest.fn() };
  let service: PlaytimeService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new PlaytimeService(playtimeRepo as any);
  });

  it('returns the server-computed daily summary', async () => {
    const summary = { total_minutes_today: 42, daily_limit_minutes: 480, apps: [] };
    playtimeRepo.summary.mockResolvedValue(summary);
    await expect(service.summary('u1')).resolves.toBe(summary);
    expect(playtimeRepo.summary).toHaveBeenCalledWith('u1');
  });

  it('lists only the caller’s sessions (public columns)', async () => {
    await service.listSessions('u1', { limit: 10 } as any);
    expect(playtimeRepo.listSessions).toHaveBeenCalledWith(
      { limit: 10, skip: 0 },
      { userId: 'u1' },
    );
  });
});
