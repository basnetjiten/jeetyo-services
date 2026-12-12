import { Injectable } from '@nestjs/common';
import { mapSupabaseError, SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';

export interface ArcadeWallet {
  balance_cached: number;
  locked_balance: number;
  lifetime_earned: number;
  lifetime_withdrawn: number;
}

export interface ScratchPrizeRecord {
  id: string;
  label: string;
  symbol: string;
  reward_coins: number;
  weight: number;
  sort_order: number;
}

export interface SlotOutcomeRecord {
  id: string;
  label: string;
  symbol: string | null;
  match_count: number | null;
  multiplier: number;
  weight: number;
  sort_order: number;
}

export interface ScratchBuyResult {
  play_id: string;
  prize_label: string;
  symbol: string;
  cost_coins: number;
  reward_coins: number;
  plays_remaining: number;
  wallet: ArcadeWallet;
}

export interface SlotSpinResult {
  spin_id: string;
  outcome_label: string;
  symbol: string | null;
  match_count: number | null;
  multiplier: number;
  bet_coins: number;
  payout_coins: number;
  spins_remaining: number;
  wallet: ArcadeWallet;
}

/** One Three Cups round as the API generates it; pearl_cup never leaves the server. */
export interface CupsRoundSecret {
  start_cup: number;
  swaps: [number, number][];
  swap_ms: number;
  pearl_cup: number;
}

export type TttStatus = 'waiting' | 'active' | 'finished' | 'cancelled';

export interface TttMatchRecord {
  id: string;
  stake_coins: number;
  status: TttStatus;
  is_private: boolean;
  invite_code: string | null;
  player_x: string;
  player_o: string | null;
  player_x_name: string;
  player_o_name: string | null;
  board: string;
  next_turn: 'X' | 'O';
  move_count: number;
  turn_seconds: number;
  turn_deadline: string | null;
  winner_id: string | null;
  end_reason: string | null;
  winning_line: number[] | null;
  payout_coins: number;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  my_symbol?: 'X' | 'O' | null;
  server_time?: string;
  wallet?: ArcadeWallet;
}

export type ArcadeRulesKey = 'scratch_rules' | 'slots_rules' | 'cups_rules' | 'ttt_rules';

/**
 * Arcade games (Scratch Card, Mega Slots, Three Cups, Tic-Tac-Toe). Every coin movement and
 * random draw happens inside the rpc_* functions (migration 20261208150800_arcade_games); this class only
 * reads config/history and forwards calls.
 */
@Injectable()
export class ArcadeRepository extends BaseRepo<TttMatchRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'ttt_matches', { softDelete: false, primaryKey: 'id' });
  }

  async getRules<T extends object>(key: ArcadeRulesKey): Promise<Partial<T>> {
    const { data, error } = await this.supabase.admin
      .from('app_config')
      .select('value')
      .eq('key', key)
      .maybeSingle();
    if (error) throw mapSupabaseError(error);
    return ((data?.value as Partial<T>) ?? {}) as Partial<T>;
  }

  /** Plays of today (NPT date) in one of the per-play tables. */
  async countToday(
    table: 'scratch_plays' | 'slot_spins' | 'cups_sessions',
    userId: string,
    nptDate: string,
  ): Promise<number> {
    const { count, error } = await this.supabase.admin
      .from(table)
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('play_date', nptDate);
    if (error) throw mapSupabaseError(error);
    return count ?? 0;
  }

  async getScratchPrizes(): Promise<ScratchPrizeRecord[]> {
    const { data, error } = await this.supabase.admin
      .from('scratch_prizes')
      .select('id, label, symbol, reward_coins, weight, sort_order')
      .eq('is_active', true)
      .order('sort_order', { ascending: true });
    if (error) throw mapSupabaseError(error);
    return ((data ?? []) as ScratchPrizeRecord[]).map((r) => ({
      ...r,
      reward_coins: Number(r.reward_coins),
      weight: Number(r.weight),
    }));
  }

  async getSlotPaytable(): Promise<SlotOutcomeRecord[]> {
    const { data, error } = await this.supabase.admin
      .from('slot_paytable')
      .select('id, label, symbol, match_count, multiplier, weight, sort_order')
      .eq('is_active', true)
      .order('sort_order', { ascending: true });
    if (error) throw mapSupabaseError(error);
    return ((data ?? []) as SlotOutcomeRecord[]).map((r) => ({
      ...r,
      multiplier: Number(r.multiplier),
      weight: Number(r.weight),
    }));
  }

  // ── Plays ──────────────────────────────────────────────────────────────────
  buyScratch(userId: string): Promise<ScratchBuyResult> {
    return this.callRpc('rpc_scratch_buy', { p_user_id: userId });
  }

  spinSlots(userId: string, bet: number): Promise<SlotSpinResult> {
    return this.callRpc('rpc_slots_spin', { p_user_id: userId, p_bet: bet });
  }

  startCups(
    userId: string,
    bet: number,
    rounds: CupsRoundSecret[],
  ): Promise<Record<string, unknown>> {
    return this.callRpc('rpc_cups_start', { p_user_id: userId, p_bet: bet, p_rounds: rounds });
  }

  pickCup(userId: string, sessionId: string, cup: number): Promise<Record<string, unknown>> {
    return this.callRpc('rpc_cups_pick', {
      p_user_id: userId,
      p_session_id: sessionId,
      p_cup: cup,
    });
  }

  nextCupsRound(userId: string, sessionId: string): Promise<Record<string, unknown>> {
    return this.callRpc('rpc_cups_next', { p_user_id: userId, p_session_id: sessionId });
  }

  cashOutCups(userId: string, sessionId: string): Promise<Record<string, unknown>> {
    return this.callRpc('rpc_cups_cashout', { p_user_id: userId, p_session_id: sessionId });
  }

  // ── Tic-Tac-Toe ────────────────────────────────────────────────────────────
  tttQuickJoin(userId: string, stake: number): Promise<TttMatchRecord> {
    return this.callRpc('rpc_ttt_quick_join', { p_user_id: userId, p_stake: stake });
  }

  tttCreatePrivate(userId: string, stake: number): Promise<TttMatchRecord> {
    return this.callRpc('rpc_ttt_create_private', { p_user_id: userId, p_stake: stake });
  }

  tttJoinCode(userId: string, code: string): Promise<TttMatchRecord> {
    return this.callRpc('rpc_ttt_join_code', { p_user_id: userId, p_code: code });
  }

  tttGet(userId: string, matchId: string): Promise<TttMatchRecord> {
    return this.callRpc('rpc_ttt_get', { p_user_id: userId, p_match_id: matchId });
  }

  tttCurrent(userId: string): Promise<TttMatchRecord | null> {
    return this.callRpc('rpc_ttt_current', { p_user_id: userId });
  }

  tttMove(userId: string, matchId: string, cell: number, moveNo: number): Promise<TttMatchRecord> {
    return this.callRpc('rpc_ttt_move', {
      p_user_id: userId,
      p_match_id: matchId,
      p_cell: cell,
      p_move_no: moveNo,
    });
  }

  tttCancel(userId: string, matchId: string): Promise<TttMatchRecord> {
    return this.callRpc('rpc_ttt_cancel', { p_user_id: userId, p_match_id: matchId });
  }

  tttForfeit(userId: string, matchId: string): Promise<TttMatchRecord> {
    return this.callRpc('rpc_ttt_forfeit', { p_user_id: userId, p_match_id: matchId });
  }

  /** Finished/cancelled matches of the user, newest first. */
  async tttHistory(userId: string, limit: number, skip: number) {
    const { data, count, error } = await this.supabase.admin
      .from('ttt_matches')
      .select(
        'id, stake_coins, status, player_x, player_o, player_x_name, player_o_name, board, winner_id, end_reason, payout_coins, created_at, finished_at',
        { count: 'exact' },
      )
      .or(`player_x.eq.${userId},player_o.eq.${userId}`)
      .in('status', ['finished', 'cancelled'])
      .order('created_at', { ascending: false })
      .range(skip, skip + limit - 1);
    if (error) throw mapSupabaseError(error);
    const total = count ?? 0;
    return {
      data: (data ?? []) as Partial<TttMatchRecord>[],
      pagination: { total, hasNextPage: total > skip + limit },
    };
  }

  /** Cron: cancel unmatched games (refund), resolve turn timeouts, close idle Three Cups games. */
  expire(): Promise<{ ttt_cancelled: number; ttt_timeouts: number; cups_closed: number }> {
    return this.callRpc('rpc_arcade_expire', {});
  }
}
