import { Injectable } from '@nestjs/common';
import { BasePaginationParams } from '@app/common';
import { PlaytimeRepository } from '@app/data-access';

/**
 * PlayTime read side. Sessions are uploaded via the Edge Function /playtime-sync
 * (Android only — PACKAGE_USAGE_STATS); iOS shows games/video instead.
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
}
