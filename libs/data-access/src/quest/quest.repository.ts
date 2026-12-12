import { Injectable } from '@nestjs/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { mapSupabaseError, SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';
import { paginationOptions } from '../repository/pagination.type';

export interface QuestStep {
  type: string; // mission_type_enum
  target: number;
  title_en?: string;
  title_ne?: string;
}

export interface QuestChainRecord {
  id: string;
  title_en: string;
  title_ne: string | null;
  description_en: string | null;
  description_ne: string | null;
  steps: QuestStep[];
  reward_coins: number;
  active: boolean;
  start_date: string;
  end_date: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

@Injectable()
export class QuestRepository extends BaseRepo<QuestChainRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'quest_chains', { softDelete: false, primaryKey: 'id' });
  }

  /** Active quests with per-step progress evaluated server-side. */
  listForUser(userId: string) {
    return this.callRpc<Array<Record<string, unknown>>>('rpc_quest_list', { p_user_id: userId });
  }

  claim(userId: string, questId: string) {
    return this.callRpc<Record<string, unknown>>('rpc_quest_claim', {
      p_user_id: userId,
      p_quest_id: questId,
    });
  }

  listAll(pageMeta: paginationOptions, active?: boolean) {
    return this.findWithPaginate(
      { active },
      { ...pageMeta, orderBy: pageMeta.orderBy || 'sort_order', order: pageMeta.order || 'asc' },
      '*',
      ['title_en'],
    );
  }

  async createQuest(row: Partial<QuestChainRecord>): Promise<QuestChainRecord> {
    const { data, error } = await this.table().insert(row).select('*').single();
    if (error) throw mapSupabaseError(error); // trigger raises VALIDATION_ERROR for bad steps
    return data as QuestChainRecord;
  }

  async updateQuest(id: string, patch: Partial<QuestChainRecord>): Promise<QuestChainRecord> {
    const row = await this.updateById(id, { ...patch, updated_at: new Date().toISOString() });
    if (!row) throw new AppException(ErrorCode.NOT_FOUND, 'Quest not found.');
    return row;
  }
}
