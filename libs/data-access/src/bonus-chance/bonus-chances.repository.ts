import { Injectable } from '@nestjs/common';
import { getKathmanduDate } from '@app/common/constants/economy.constants';
import { mapSupabaseError, SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';

/** Limited games whose daily plays can be extended by watching a rewarded ad. */
export const BONUS_CHANCE_GAMES = ['spin', 'scratch', 'slots', 'cups'] as const;
export type BonusChanceGame = (typeof BONUS_CHANCE_GAMES)[number];

export interface BonusChanceAttemptRecord {
  nonce: string;
  user_id: string;
  game: BonusChanceGame;
  status: 'issued' | 'granted';
  chance_date: string | null;
  ad_transaction_id: string | null;
  ad_network: string | null;
  created_at: string;
  granted_at: string | null;
}

export interface BonusChanceStartResult {
  nonce: string;
  game: BonusChanceGame;
  granted_today: number;
  max_per_day: number;
}

export interface BonusChanceSettleResult {
  granted: boolean;
  replayed: boolean;
  game: BonusChanceGame;
  chance_date: string;
  granted_today: number;
}

export interface GameplayState {
  game: BonusChanceGame;
  free_plays_per_day: number;
  free_plays_used_today: number;
  free_plays_remaining: number;
  bonus_chances_granted_today: number;
  bonus_plays_used_today: number;
  bonus_plays_available: number;
  total_plays_limit: number;
  plays_used_today: number;
  plays_remaining: number;
  can_play: boolean;
  can_watch_rewarded_ad: boolean;
  rewarded_ad_pending: boolean;
  last_attempt_at: string | null;
  next_eligible_at: string | null;
  cooldown_minutes: number | null;
  cooldown_remaining_seconds: number;
  server_time: string;
}

/**
 * `bonus_chance_attempts`: one extra play of a limited game per verified
 * rewarded ad. Migration 20261212160000.
 */
@Injectable()
export class BonusChancesRepository extends BaseRepo<BonusChanceAttemptRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'bonus_chance_attempts', { softDelete: false, primaryKey: 'nonce' });
  }

  /** Extra plays of [game] granted today (Nepal day); added to the daily limit. */
  async grantedToday(userId: string, game: BonusChanceGame): Promise<number> {
    const { count, error } = await this.supabase.admin
      .from(this.tableName)
      .select('nonce', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('game', game)
      .eq('status', 'granted')
      .eq('chance_date', getKathmanduDate());
    if (error) throw mapSupabaseError(error);
    return count ?? 0;
  }

  async findAttempt(userId: string, game: BonusChanceGame, nonce: string): Promise<BonusChanceAttemptRecord | null> {
    const { data, error } = await this.supabase.admin
      .from(this.tableName)
      .select('*')
      .eq('user_id', userId)
      .eq('game', game)
      .eq('nonce', nonce)
      .maybeSingle();
    if (error) throw mapSupabaseError(error);
    return (data as BonusChanceAttemptRecord) ?? null;
  }

  gameplayState(userId: string, game: BonusChanceGame): Promise<GameplayState> {
    return this.callRpc<GameplayState>('rpc_gameplay_state', { p_user_id: userId, p_game: game });
  }

  start(userId: string, game: BonusChanceGame): Promise<BonusChanceStartResult> {
    return this.callRpc<BonusChanceStartResult>('rpc_bonus_chance_start', { p_user_id: userId, p_game: game });
  }

  settle(userId: string, nonce: string, adTransactionId: string, adNetwork: string | null): Promise<BonusChanceSettleResult> {
    return this.callRpc<BonusChanceSettleResult>('rpc_bonus_chance_settle', {
      p_user_id: userId,
      p_nonce: nonce,
      p_ad_transaction_id: adTransactionId,
      p_ad_network: adNetwork,
    });
  }
}
