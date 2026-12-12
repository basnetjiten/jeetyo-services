import { Injectable } from '@nestjs/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';
import { Order } from '../repository/pagination.enum';
import { PaginatedResult, paginationOptions } from '../repository/pagination.type';

export type FraudSeverity = 'low' | 'medium' | 'high' | 'critical';

export interface FraudFlagRecord {
  id: string;
  user_id: string;
  flag_type: string;
  severity: FraudSeverity;
  details: Record<string, unknown>;
  resolved: boolean;
  resolved_by: string | null;
  resolved_at: string | null;
  created_at: string;
}

export interface FraudScoreResult {
  score: number;
  raw_score: number;
  severity: FraudSeverity;
  reasons: string[];
  signals: Record<string, unknown>;
}

@Injectable()
export class FraudRepository extends BaseRepo<FraudFlagRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'fraud_flags', { softDelete: false, primaryKey: 'id' });
  }

  /** Fraud scoring v2 (weights in app_config.fraud_config); also refreshes users.fraud_score. */
  computeScore(userId: string): Promise<FraudScoreResult> {
    return this.callRpc<FraudScoreResult>('rpc_compute_fraud_score', { p_user_id: userId });
  }

  listFlags(
    pageMeta: paginationOptions,
    filters: { resolved?: boolean; severity?: FraudSeverity; userId?: string },
  ): Promise<PaginatedResult<FraudFlagRecord>> {
    return this.findWithPaginate(
      { resolved: filters.resolved, severity: filters.severity, user_id: filters.userId },
      {
        ...pageMeta,
        orderBy: pageMeta.orderBy || 'created_at',
        order: pageMeta.order || Order.DESC,
      },
      '*, users!fraud_flags_user_id_fkey(email, full_name, status, fraud_score)',
      ['flag_type'],
    );
  }

  async resolve(flagId: string, actorId: string): Promise<FraudFlagRecord> {
    const row = await this.updateOne(
      { id: flagId, resolved: false },
      { resolved: true, resolved_by: actorId, resolved_at: new Date().toISOString() },
    );
    if (!row) throw new AppException(ErrorCode.NOT_FOUND, 'Open fraud flag not found.');
    return row;
  }
}
