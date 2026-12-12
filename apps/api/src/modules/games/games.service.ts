import { Injectable } from '@nestjs/common';
import { BasePaginationParams } from '@app/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { GamesRepository, PendingRewardsRepository } from '@app/data-access';
import { toRewardView } from '../rewards/rewards.service';
import { StartGameSessionDto } from './games.dto';

/**
 * Games catalog + history. Sessions are started/ended through the Edge Functions
 * game-session-start / game-session-end (server-side crediting); the Gamezop SDK is
 * stubbed — the app loads game_url in a WebView/iframe.
 */
@Injectable()
export class GamesService {
  constructor(
    private readonly gamesRepo: GamesRepository,
    private readonly rewardsRepo: PendingRewardsRepository,
  ) {}

  async startSession(userId: string, dto: StartGameSessionDto) {
    const gameId = dto.game_id ?? (dto.game_code ? await this.gamesRepo.findBuiltinId(dto.game_code) : null);
    if (!gameId) throw new AppException(ErrorCode.NOT_FOUND, 'Game not found.');
    return this.gamesRepo.startSession(userId, gameId);
  }

  /** Ends a session; coins earned are held: `pending_reward` is what the Claim button claims. */
  async endSession(userId: string, sessionId: string, durationSeconds: number) {
    const out = await this.gamesRepo.endSession(userId, sessionId, durationSeconds);
    const page = await this.rewardsRepo.listForUser(
      userId,
      { source: 'game', referenceId: sessionId },
      { limit: 1, skip: 0 },
    );
    return { ...out, pending_reward: page.data[0] ? toRewardView(page.data[0]) : null };
  }

  listActive(pageMeta: BasePaginationParams, category?: string) {
    return this.gamesRepo.listActive(
      { limit: pageMeta.limit ?? 20, skip: pageMeta.skip ?? 0, searchText: pageMeta.searchText },
      category,
    );
  }

  listBuiltin() {
    return this.gamesRepo.listBuiltin();
  }

  listGameSessions(userId: string, pageMeta: BasePaginationParams) {
    return this.gamesRepo.listGameSessions(userId, {
      limit: pageMeta.limit ?? 20,
      skip: pageMeta.skip ?? 0,
    });
  }

  listVideoSessions(userId: string, pageMeta: BasePaginationParams) {
    return this.gamesRepo.listVideoSessions(userId, {
      limit: pageMeta.limit ?? 20,
      skip: pageMeta.skip ?? 0,
    });
  }
}
