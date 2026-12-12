import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { AdminEngagementService } from './admin-engagement.service';
import {
  CreateGameDto,
  CreatePlaytimeConfigDto,
  ListPlaytimeSessionsQueryDto,
} from './engagement.dto';

describe('AdminEngagementService', () => {
  const playtimeRepo = {
    listConfig: jest.fn(),
    createConfig: jest.fn(),
    updateConfig: jest.fn(),
    listSessions: jest.fn(),
  };
  const gamesRepo = { listAll: jest.fn(), createGame: jest.fn(), updateGame: jest.fn() };
  let service: AdminEngagementService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new AdminEngagementService(playtimeRepo as any, gamesRepo as any);
  });

  it('creates PlayTime config with safe defaults', async () => {
    await service.createPlaytimeConfig({
      package_name: 'com.king.candycrushsaga',
      app_name: 'Candy Crush',
      coins_per_minute: 1,
      daily_cap_minutes: 60,
    });
    expect(playtimeRepo.createConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: true,
        source: 'custom',
        sort_order: 0,
        package_name: 'com.king.candycrushsaga',
      }),
    );
  });

  it('disabling a package is a soft delete', async () => {
    await service.disablePlaytimeConfig('com.a.b');
    expect(playtimeRepo.updateConfig).toHaveBeenCalledWith('com.a.b', { enabled: false });
  });

  it('admin session listing uses the admin view with filters', async () => {
    await service.listPlaytimeSessions({ validated: false, user_id: 'u1' } as any);
    expect(playtimeRepo.listSessions).toHaveBeenCalledWith(
      { limit: 20, skip: 0 },
      { validated: false, userId: 'u1', packageName: undefined },
      true,
    );
  });

  it('games default to gamezop + active; listing sorts by sort_order', async () => {
    await service.createGame({
      external_game_id: 'x1',
      title: 'X',
      game_url: 'https://g.example/x1',
    });
    expect(gamesRepo.createGame).toHaveBeenCalledWith(
      expect.objectContaining({ provider_id: 'gamezop', active: true }),
    );
    await service.listGames({ orderBy: 'created_at' } as any);
    expect(gamesRepo.listAll).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: 'sort_order', order: 'asc' }),
      undefined,
    );
    await service.deactivateGame('g1');
    expect(gamesRepo.updateGame).toHaveBeenCalledWith('g1', { active: false });
  });

  describe('DTO validation', () => {
    const errorsOf = (cls: any, obj: object) =>
      validateSync(plainToInstance(cls, obj)).map((e) => e.property);

    it('rejects invalid package names, caps over 480, and non-https URLs', () => {
      expect(
        errorsOf(CreatePlaytimeConfigDto, {
          package_name: 'not a package',
          app_name: 'A',
          coins_per_minute: 1,
          daily_cap_minutes: 600,
        }),
      ).toEqual(expect.arrayContaining(['package_name', 'daily_cap_minutes']));
      expect(
        errorsOf(CreateGameDto, { external_game_id: 'x', title: 'X', game_url: 'http://insecure' }),
      ).toContain('game_url');
    });

    it('accepts a valid config and coerces boolean query params', () => {
      expect(
        errorsOf(CreatePlaytimeConfigDto, {
          package_name: 'com.dts.freefireth',
          app_name: 'Free Fire',
          coins_per_minute: 1,
          daily_cap_minutes: 90,
        }),
      ).toEqual([]);
      const q = plainToInstance(ListPlaytimeSessionsQueryDto, { validated: 'false' });
      expect(q.validated).toBe(false);
    });
  });
});
