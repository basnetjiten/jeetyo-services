import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BonusChancesRepository, GameplayState, SpinRepository, SpinSegmentRecord } from '@app/data-access';
import { COINS_PER_NPR } from '@app/common/constants/economy.constants';

export interface SpinOddsRow {
  label: string;
  reward_coins: number;
  weight: number;
  /** Exact chance of this segment per spin, 0–1 (weight / total weight). */
  probability: number;
  /** Same, as a percentage rounded to 2 decimals (display only). */
  percent: number;
}

export interface SpinOdds {
  method: string;
  total_weight: number;
  coins_per_npr: number;
  /** Average coins per spin: Σ reward × probability. */
  expected_coins: number;
  segments: SpinOddsRow[];
}

/**
 * Published odds = exactly the weights the draw uses (rpc_claim_spin_v2 selects
 * among the same active spin_configs rows), so disclosure cannot drift from reality.
 * Play policy (Gamified loyalty programs, non-game apps): disclose odds of
 * chance-based rewards.
 */
export function spinOdds(segments: SpinSegmentRecord[]): SpinOdds {
  const total = segments.reduce((sum, s) => sum + Math.max(0, Number(s.weight) || 0), 0);
  const rows = segments.map((s) => {
    const weight = Math.max(0, Number(s.weight) || 0);
    const probability = total > 0 ? weight / total : 0;
    return {
      label: s.label,
      reward_coins: Number(s.reward_coins) || 0,
      weight,
      probability,
      percent: Math.round(probability * 10000) / 100,
    };
  });
  const expected = rows.reduce((sum, r) => sum + r.reward_coins * r.probability, 0);
  return {
    method:
      'Each spin draws one segment at random on our server using a cryptographically secure random number, ' +
      'with chance proportional to the segment weight shown. Results cannot be influenced by the app.',
    total_weight: total,
    coins_per_npr: COINS_PER_NPR,
    expected_coins: Math.round(expected * 100) / 100,
    segments: rows,
  };
}

export interface SpinClaimResponse {
  /** 0-based position of the winning segment in `GET /v1/spin` `segments` (sort_order). */
  segment_index: number;
  segment_id: string;
  /** Nth spin today (1-based). */
  spin_index: number;
  segment_label: string;
  coins_awarded: number;
  spins_remaining: number;
  gameplay_state?: GameplayState;
  wallet: {
    balance_cached: number;
    locked_balance: number;
    lifetime_earned: number;
    lifetime_withdrawn: number;
  };
}

@Injectable()
export class SpinService {
  /** Fallback only; app_config.spin_rules.daily_limit is authoritative. */
  private readonly fallbackDailyLimit: number;

  constructor(
    private readonly spinRepo: SpinRepository,
    configService: ConfigService,
    private readonly bonusChances: BonusChancesRepository,
  ) {
    this.fallbackDailyLimit = Math.max(10, Number(configService.get<number>('SPIN_DAILY_LIMIT') || 10));
  }

  async getState(userId: string) {
    const [segments, usedToday, configuredLimit, bonus, gameplay] = await Promise.all([
      this.spinRepo.getActiveSegments(),
      this.spinRepo.getSpinsUsedToday(userId),
      this.spinRepo.getDailyLimit(this.fallbackDailyLimit),
      this.bonusChances.grantedToday(userId, 'spin'),
      this.bonusChances.gameplayState(userId, 'spin'),
    ]);
    const dailyLimit = gameplay?.total_plays_limit ?? Math.max(10, configuredLimit) + bonus;
    const playsUsed = gameplay?.plays_used_today ?? usedToday;

    return {
      ...(gameplay ?? {}),
      daily_limit: dailyLimit,
      bonus_chances_today: gameplay?.bonus_chances_granted_today ?? bonus,
      spins_used_today: playsUsed,
      spins_remaining: gameplay?.plays_remaining ?? Math.max(0, dailyLimit - playsUsed),
      segments,
    };
  }

  async getOdds(): Promise<SpinOdds> {
    return spinOdds(await this.spinRepo.getActiveSegments());
  }

  async claim(userId: string): Promise<SpinClaimResponse> {
    // The database trigger validates and records the attempt in the same transaction as the spin.
    const result = await this.spinRepo.claimSpin(userId, this.fallbackDailyLimit);
    const gameplayState = await this.bonusChances.gameplayState(userId, 'spin');
    return gameplayState ? { ...result, gameplay_state: gameplayState } : result;
  }
}
