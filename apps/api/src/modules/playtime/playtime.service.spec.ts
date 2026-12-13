import { PlaytimeService } from './playtime.service';

describe('PlaytimeService', () => {
  const playtimeRepo = { summary: jest.fn(), listSessions: jest.fn(), sync: jest.fn() };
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

  it('syncs sessions with the custom source by default and only whitelisted fields', async () => {
    const session = {
      package_name: 'com.game',
      minutes: 5,
      started_at: '2026-12-13T10:00:00Z',
      ended_at: '2026-12-13T10:05:00Z',
    };
    await service.sync('u1', { sessions: [{ ...session, extra: 'x' } as any] });
    expect(playtimeRepo.sync).toHaveBeenCalledWith('u1', {
      source: 'custom',
      device: {},
      sessions: [{ ...session, interaction_count: undefined, idle_minutes: undefined }],
    });
  });
});
