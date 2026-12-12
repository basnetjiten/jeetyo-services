import { Injectable } from '@nestjs/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { mapSupabaseError, SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';
import { paginationOptions } from '../repository/pagination.type';

export type LeaderboardPeriod = 'daily' | 'weekly' | 'monthly' | 'all_time';
export type LeaderboardMetric =
  'coins_earned' | 'referrals' | 'checkin_streak' | 'missions_completed' | 'playtime_minutes';

export interface PrizeTier {
  rank_from: number;
  rank_to: number;
  coins: number;
}

export interface LeaderboardRecord {
  id: string;
  name_en: string;
  name_ne: string | null;
  period: LeaderboardPeriod;
  metric: LeaderboardMetric;
  starts_at: string;
  ends_at: string | null;
  prize_pool: PrizeTier[];
  active: boolean;
  closed_at: string | null;
  created_at: string;
}

@Injectable()
export class LeaderboardRepository extends BaseRepo<LeaderboardRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'leaderboards', { softDelete: false, primaryKey: 'id' });
  }

  async listOpen(): Promise<LeaderboardRecord[]> {
    const { data, error } = await this.supabase.admin
      .from('leaderboards')
      .select('*')
      .eq('active', true)
      .is('closed_at', null)
      .lte('starts_at', new Date().toISOString())
      .order('period')
      .order('metric');
    if (error) throw mapSupabaseError(error);
    return (data || []) as LeaderboardRecord[];
  }

  listAll(pageMeta: paginationOptions, filters: { period?: LeaderboardPeriod; open?: boolean }) {
    return this.findWithPaginate(
      {
        period: filters.period,
        closed_at: filters.open === undefined ? undefined : filters.open ? null : { $ne: null },
      },
      { ...pageMeta, orderBy: pageMeta.orderBy || 'starts_at', order: pageMeta.order || 'desc' },
    );
  }

  view(leaderboardId: string, userId: string | null, limit = 100) {
    return this.callRpc<Record<string, unknown>>('rpc_leaderboard_view', {
      p_leaderboard_id: leaderboardId,
      p_user_id: userId,
      p_limit: limit,
    });
  }

  async createBoard(row: Partial<LeaderboardRecord>): Promise<LeaderboardRecord> {
    const { data, error } = await this.table().insert(row).select('*').single();
    if (error) {
      if (error.code === '23505') {
        throw new AppException(
          ErrorCode.VALIDATION_ERROR,
          'A board with this period, metric and start already exists.',
        );
      }
      throw mapSupabaseError(error);
    }
    return data as LeaderboardRecord;
  }

  async updateBoard(id: string, patch: Partial<LeaderboardRecord>): Promise<LeaderboardRecord> {
    const row = await this.updateOne({ id, closed_at: null }, patch);
    if (!row) throw new AppException(ErrorCode.NOT_FOUND, 'Open leaderboard not found.');
    return row;
  }

  recalculate(leaderboardId?: string) {
    return this.callRpc<{ boards: number; entries_upserted: number }>(
      'rpc_leaderboard_recalculate',
      {
        p_leaderboard_id: leaderboardId ?? null,
      },
    );
  }

  /** Closes expired boards (idempotent prize payout) and opens the current ones from templates. */
  rollover() {
    return this.callRpc<{ closed: number; created: number; coins_paid: number }>(
      'rpc_leaderboard_rollover',
      {},
    );
  }

  close(leaderboardId: string) {
    return this.callRpc<Record<string, unknown>>('rpc_leaderboard_close', {
      p_leaderboard_id: leaderboardId,
    });
  }
}
