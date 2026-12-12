import { Injectable } from '@nestjs/common';
import { getKathmanduDate } from '@app/common/constants/economy.constants';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';
import { PaginatedResult, paginationOptions } from '../repository/pagination.type';

export interface MissionRecord {
  id: string;
  code: string;
  title: string;
  title_ne: string | null;
  description: string | null;
  mission_type: 'daily' | 'weekly' | 'one_time';
  target_count: number;
  reward_coins: number;
  is_active: boolean;
  sort_order: number;
  is_deleted: boolean;
  deleted_at: string | null;
  created_at: string;
}

export interface MissionV2Record {
  id: string;
  title_en: string;
  title_ne: string | null;
  description_en: string | null;
  description_ne: string | null;
  type: string;
  target_count: number;
  reward_coins: number;
  active: boolean;
  start_date: string;
  end_date: string | null;
  created_at: string;
}

export interface MissionProgressRecord {
  id: string;
  user_id: string;
  mission_id: string;
  progress_count: number;
  completed: boolean;
  claimed: boolean;
  updated_at: string;
}

@Injectable()
export class MissionsRepository extends BaseRepo<MissionRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'missions', { softDelete: true, primaryKey: 'id' });
  }

  /** List missions from the new missions_v2 table with progress and claim status */
  async listForUser(
    userId: string,
    pageMeta: paginationOptions,
  ): Promise<
    PaginatedResult<
      MissionV2Record & {
        current_period: string;
        claimed: boolean;
        progress_count: number;
        completed: boolean;
      }
    >
  > {
    const todayNpt = getKathmanduDate();

    const [paginated, { data: progress, error: pErr }] = await Promise.all([
      this.supabase.admin
        .from('missions_v2')
        .select('*', { count: 'exact' })
        .eq('active', true)
        .lte('start_date', todayNpt)
        .or(`end_date.is.null,end_date.gte.${todayNpt}`)
        .order('created_at', { ascending: true })
        .range(pageMeta.skip ?? 0, (pageMeta.skip ?? 0) + (pageMeta.limit ?? 20) - 1),
      this.supabase.admin
        .from('mission_progress')
        .select('mission_id, progress_count, completed, claimed')
        .eq('user_id', userId),
    ]);

    if (pErr) {
      throw new AppException(ErrorCode.INTERNAL_ERROR, pErr.message);
    }

    const progressMap = new Map((progress || []).map((p) => [p.mission_id, p]));

    const data = (paginated.data || []).map((m: MissionV2Record) => {
      const prog = progressMap.get(m.id);
      return {
        ...m,
        current_period: todayNpt,
        claimed: prog?.claimed ?? false,
        progress_count: prog?.progress_count ?? 0,
        completed: prog?.completed ?? false,
      };
    });

    return {
      data,
      pagination: {
        total: paginated.count ?? data.length,
        hasNextPage: data.length >= (pageMeta.limit ?? 20),
      },
    };
  }

  async claimMission(userId: string, missionId: string) {
    return this.callRpc<any>('rpc_claim_mission_v2', {
      p_user_id: userId,
      p_mission_id: missionId,
    });
  }

  /** Update mission progress for a specific mission type (called by postback, checkin, spin) */
  async updateProgress(userId: string, missionType: string, increment: number = 1) {
    return this.callRpc<any>('rpc_update_mission_progress', {
      p_user_id: userId,
      p_mission_type: missionType,
      p_increment: increment,
    });
  }
}
