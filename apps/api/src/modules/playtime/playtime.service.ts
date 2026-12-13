import { Injectable } from '@nestjs/common';
import { BasePaginationParams } from '@app/common';
import { PlaytimeRepository } from '@app/data-access';
import { PlaytimeSyncDto } from './playtime.dto';

/**
 * PlayTime: summary, history and session upload (Android only —
 * PACKAGE_USAGE_STATS); iOS shows games/video instead.
 */
@Injectable()
export class PlaytimeService {
  constructor(private readonly playtimeRepo: PlaytimeRepository) {}

  /** Enabled apps with today's usage, remaining minutes, and the 480 min/day limit. */
  summary(userId: string) {
    return this.playtimeRepo.summary(userId);
  }

  listSessions(userId: string, pageMeta: BasePaginationParams) {
    return this.playtimeRepo.listSessions(
      { limit: pageMeta.limit ?? 20, skip: pageMeta.skip ?? 0 },
      { userId },
    );
  }

  /** iOS cannot read usage stats; the RPC rejects those sessions as platform_not_supported. */
  sync(userId: string, dto: PlaytimeSyncDto) {
    return this.playtimeRepo.sync(userId, {
      source: dto.source ?? 'custom',
      device: dto.device ?? {},
      sessions: dto.sessions.map((s) => ({
        package_name: s.package_name,
        minutes: s.minutes,
        started_at: s.started_at,
        ended_at: s.ended_at,
        interaction_count: s.interaction_count,
        idle_minutes: s.idle_minutes,
      })),
    });
  }
}
