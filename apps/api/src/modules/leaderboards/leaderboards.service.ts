import { Injectable } from '@nestjs/common';
import { LeaderboardRepository } from '@app/data-access';

@Injectable()
export class LeaderboardsService {
  constructor(private readonly leaderboardRepo: LeaderboardRepository) {}

  /** Open boards (daily / weekly / monthly / all-time). Scores refresh hourly. */
  listOpen() {
    return this.leaderboardRepo.listOpen();
  }

  /** Top N (first names only) plus the caller's own rank. */
  view(leaderboardId: string, userId: string, limit?: number) {
    return this.leaderboardRepo.view(
      leaderboardId,
      userId,
      Math.min(Math.max(limit ?? 100, 1), 100),
    );
  }
}
