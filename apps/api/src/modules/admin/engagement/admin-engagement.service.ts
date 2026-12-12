import { Injectable } from '@nestjs/common';
import { GamesRepository, PlaytimeRepository } from '@app/data-access';
import {
  CreateGameDto,
  CreatePlaytimeConfigDto,
  ListGamesAdminQueryDto,
  ListPlaytimeConfigQueryDto,
  ListPlaytimeSessionsQueryDto,
  UpdateGameDto,
  UpdatePlaytimeConfigDto,
} from './engagement.dto';

/** CMS for PlayTime eligible apps and the games catalog. Deletes are soft (disable). */
@Injectable()
export class AdminEngagementService {
  constructor(
    private readonly playtimeRepo: PlaytimeRepository,
    private readonly gamesRepo: GamesRepository,
  ) {}

  private page(q: {
    limit?: number;
    skip?: number;
    searchText?: string;
    orderBy?: string;
    order?: string;
  }) {
    return {
      limit: q.limit ?? 20,
      skip: q.skip ?? 0,
      searchText: q.searchText,
      orderBy: q.orderBy,
      order: q.order,
    };
  }

  // ── PlayTime config ─────────────────────────────────────────────────────────
  listPlaytimeConfig(q: ListPlaytimeConfigQueryDto) {
    return this.playtimeRepo.listConfig(this.page(q), { enabled: q.enabled, category: q.category });
  }

  createPlaytimeConfig(dto: CreatePlaytimeConfigDto) {
    return this.playtimeRepo.createConfig({
      enabled: true,
      source: 'custom',
      sort_order: 0,
      ...dto,
    });
  }

  updatePlaytimeConfig(packageName: string, dto: UpdatePlaytimeConfigDto) {
    return this.playtimeRepo.updateConfig(packageName, dto);
  }

  disablePlaytimeConfig(packageName: string) {
    return this.playtimeRepo.updateConfig(packageName, { enabled: false });
  }

  listPlaytimeSessions(q: ListPlaytimeSessionsQueryDto) {
    return this.playtimeRepo.listSessions(
      { limit: q.limit ?? 20, skip: q.skip ?? 0 },
      { validated: q.validated, userId: q.user_id, packageName: q.package_name },
      true,
    );
  }

  // ── Games catalog ───────────────────────────────────────────────────────────
  listGames(q: ListGamesAdminQueryDto) {
    const orderBy = !q.orderBy || q.orderBy === 'created_at' ? 'sort_order' : q.orderBy;
    return this.gamesRepo.listAll({ ...this.page(q), orderBy, order: q.order ?? 'asc' }, q.active);
  }

  createGame(dto: CreateGameDto) {
    return this.gamesRepo.createGame({
      provider_id: 'gamezop',
      active: true,
      sort_order: 0,
      ...dto,
    });
  }

  updateGame(id: string, dto: UpdateGameDto) {
    return this.gamesRepo.updateGame(id, dto);
  }

  deactivateGame(id: string) {
    return this.gamesRepo.updateGame(id, { active: false });
  }
}
