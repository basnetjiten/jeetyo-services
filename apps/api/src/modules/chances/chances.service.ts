import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { BONUS_CHANCE_GAMES, BonusChanceGame, BonusChancesRepository } from '@app/data-access';
import { ConfirmBonusChanceDto } from './chances.dto';

/** `awaiting_verification`: the ad finished, Google's signed postback has not arrived yet. */
export type BonusChanceStatus = 'granted' | 'awaiting_verification';

export const isBonusChanceGame = (game: string): game is BonusChanceGame =>
  (BONUS_CHANCE_GAMES as readonly string[]).includes(game);

/**
 * Extra plays earned with a rewarded ad (product decision 2026-12-12):
 * 1. POST /v1/chances/:game/start → nonce; the app shows a rewarded ad with SSV custom_data `chance:<nonce>`.
 * 2. Google's signed SSV postback (ad-reward-callback) grants one extra play of that game today.
 * 3. POST /v1/chances/:game/confirm reports the ad finished and returns whether the chance is granted yet.
 *
 * Only (2) grants. Outside production REWARD_CLAIM_TRUST_CLIENT=true lets (3) grant for testing,
 * because Google's sample ad units never send SSV.
 */
@Injectable()
export class ChancesService {
  constructor(
    private readonly repo: BonusChancesRepository,
    private readonly config: ConfigService,
  ) {}

  get trustClientConfirm(): boolean {
    return (
      String(this.config.get('REWARD_CLAIM_TRUST_CLIENT') ?? '').toLowerCase() === 'true' &&
      String(this.config.get('NODE_ENV') ?? process.env.NODE_ENV ?? '') !== 'production'
    );
  }

  private game(raw: string): BonusChanceGame {
    if (!isBonusChanceGame(raw)) {
      throw new AppException(ErrorCode.VALIDATION_ERROR, `Unknown game: ${raw}.`);
    }
    return raw;
  }

  async start(userId: string, rawGame: string) {
    const game = this.game(rawGame);
    const out = await this.repo.start(userId, game);
    return {
      nonce: out.nonce,
      custom_data: `chance:${out.nonce}`,
      game,
      granted_today: Number(out.granted_today ?? 0),
      max_per_day: Number(out.max_per_day ?? 0),
    };
  }

  async confirm(userId: string, rawGame: string, dto: ConfirmBonusChanceDto) {
    const game = this.game(rawGame);
    const nonce = dto.nonce.toLowerCase();
    const attempt = await this.repo.findAttempt(userId, game, nonce);
    if (!attempt) {
      throw new AppException(ErrorCode.NOT_FOUND, 'Chance attempt not found.');
    }
    if (attempt.status === 'granted') {
      return { status: 'granted' as BonusChanceStatus, game, granted_today: await this.repo.grantedToday(userId, game) };
    }
    if (this.trustClientConfirm) {
      const settled = await this.repo.settle(userId, nonce, `client-trusted:${nonce}`, dto.ad_network?.trim() || null);
      return { status: 'granted' as BonusChanceStatus, game, granted_today: Number(settled.granted_today ?? 0) };
    }
    return { status: 'awaiting_verification' as BonusChanceStatus, game, granted_today: await this.repo.grantedToday(userId, game) };
  }
}
