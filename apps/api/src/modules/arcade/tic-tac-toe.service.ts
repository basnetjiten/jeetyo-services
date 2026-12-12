import { Injectable } from '@nestjs/common';
import { BasePaginationParams } from '@app/common';
import { ArcadeRepository } from '@app/data-access';

interface TttRules {
  enabled: boolean;
  stake_options: number[];
  default_stake: number;
  turn_seconds: number;
  waiting_minutes: number;
  rake_percent: number;
}

/**
 * Online Tic-Tac-Toe for two players. Both pay the stake, the winner takes the pot (minus
 * rake_percent), a draw refunds both. Moves are validated in rpc_ttt_move; players get the
 * board live from Supabase Realtime on public.ttt_matches (RLS: the two players) and can
 * fall back to polling GET /v1/ttt/matches/:id, which also resolves missed turn deadlines.
 */
@Injectable()
export class TicTacToeService {
  constructor(private readonly repo: ArcadeRepository) {}

  async rules(): Promise<TttRules> {
    const r = await this.repo.getRules<TttRules>('ttt_rules');
    const stakeOptions =
      Array.isArray(r.stake_options) && r.stake_options.length
        ? r.stake_options.map(Number).filter(Number.isFinite)
        : [10, 25, 50, 100];
    const def = Number(r.default_stake);
    return {
      enabled: r.enabled !== false,
      stake_options: stakeOptions,
      default_stake: stakeOptions.includes(def) ? def : stakeOptions[0],
      turn_seconds: Number(r.turn_seconds) || 20,
      waiting_minutes: Number(r.waiting_minutes) || 10,
      rake_percent: Number(r.rake_percent) || 0,
    };
  }

  async state(userId: string) {
    const [rules, current] = await Promise.all([this.rules(), this.repo.tttCurrent(userId)]);
    return { ...rules, current_match: current ?? null };
  }

  quickMatch(userId: string, stake: number) {
    return this.repo.tttQuickJoin(userId, stake);
  }

  createPrivate(userId: string, stake: number) {
    return this.repo.tttCreatePrivate(userId, stake);
  }

  joinByCode(userId: string, code: string) {
    return this.repo.tttJoinCode(userId, code.trim().toUpperCase());
  }

  get(userId: string, matchId: string) {
    return this.repo.tttGet(userId, matchId);
  }

  move(userId: string, matchId: string, cell: number, moveNo: number) {
    return this.repo.tttMove(userId, matchId, cell, moveNo);
  }

  cancel(userId: string, matchId: string) {
    return this.repo.tttCancel(userId, matchId);
  }

  forfeit(userId: string, matchId: string) {
    return this.repo.tttForfeit(userId, matchId);
  }

  history(userId: string, pageMeta: BasePaginationParams) {
    const limit = Math.min(Math.max(Number(pageMeta.limit) || 20, 1), 100);
    const skip = Math.max(Number(pageMeta.skip) || 0, 0);
    return this.repo.tttHistory(userId, limit, skip);
  }
}
