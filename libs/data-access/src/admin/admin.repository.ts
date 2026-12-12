import { Injectable } from '@nestjs/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { SupabaseService } from '@app/supabase';
import { KycRepository } from '../kyc/kyc.repository';
import { BaseRepo } from '../repository/base.repo';
import { Order } from '../repository/pagination.enum';
import { paginationOptions } from '../repository/pagination.type';
import { UsersRepository } from '../user/user.repository';
import { WithdrawalsRepository } from '../withdrawal/withdrawal.repository';
import { ProvidersRepository } from '../provider/provider.repository';

export interface PostbackEventRecord {
  id: string;
  provider_code: string;
  provider_tx_id: string;
  user_id: string | null;
  offer_id: string | null;
  payout_coins: number;
  raw_payload: Record<string, unknown>;
  signature_valid: boolean;
  status: string;
  created_at: string;
}

export interface AuditLogRecord {
  id: string;
  actor_id: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  before_state: Record<string, unknown> | null;
  after_state: Record<string, unknown> | null;
  ip: string | null;
  request_id: string | null;
  created_at: string;
}

@Injectable()
export class PostbackEventRepository extends BaseRepo<PostbackEventRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'postback_events', { softDelete: false, primaryKey: 'id' });
  }
}

@Injectable()
export class AuditLogRepository extends BaseRepo<AuditLogRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'audit_logs', { softDelete: false, primaryKey: 'id' });
  }
}

@Injectable()
export class AdminRepository {
  constructor(
    private readonly usersRepo: UsersRepository,
    private readonly withdrawalsRepo: WithdrawalsRepository,
    private readonly kycRepo: KycRepository,
    private readonly postbackRepo: PostbackEventRepository,
    private readonly auditLogRepo: AuditLogRepository,
    private readonly providersRepo: ProvidersRepository,
  ) {}

  async getDashboardStats() {
    const [totalUsers, pendingWithdrawals, pendingKyc] = await Promise.all([
      this.usersRepo.total({}),
      this.withdrawalsRepo.total({ status: { $in: ['requested', 'under_review', 'approved'] } }),
      this.kycRepo.total({ review_status: 'pending' }),
    ]);

    return {
      totalUsers,
      pendingWithdrawals,
      pendingKyc,
    };
  }

  async listUsers(pageMeta: paginationOptions, status?: string) {
    const filter: Record<string, unknown> = {};
    if (status) filter.status = status;
    return this.usersRepo.getAllUsers(pageMeta, filter);
  }

  async listWithdrawals(pageMeta: paginationOptions, status?: string) {
    const filter: Record<string, unknown> = {};
    if (status) filter.status = status;
    return this.withdrawalsRepo.findWithPaginate(
      filter,
      {
        ...pageMeta,
        orderBy: pageMeta.orderBy || 'created_at',
        order: pageMeta.order || Order.DESC,
      },
      'id, user_id, method, coins_amount, npr_amount, bonus_coins, status, fraud_score_snapshot, fraud_reasons, account_last4, account_name, tx_reference, rejection_reason, requested_at, approved_at, paid_at, batch_id, created_at, users!withdrawals_user_id_fkey(email, full_name, kyc_status, fraud_score)',
      ['tx_reference', 'status'],
    );
  }

  async listPostbacks(pageMeta: paginationOptions) {
    return this.postbackRepo.findWithPaginate(
      {},
      {
        ...pageMeta,
        orderBy: pageMeta.orderBy || 'created_at',
        order: pageMeta.order || Order.DESC,
      },
      '*',
      ['provider_code', 'provider_tx_id'],
    );
  }

  async listAuditLogs(pageMeta: paginationOptions) {
    return this.auditLogRepo.findWithPaginate(
      {},
      {
        ...pageMeta,
        orderBy: pageMeta.orderBy || 'created_at',
        order: pageMeta.order || Order.DESC,
      },
      '*',
      ['action', 'resource_type'],
    );
  }

  // Provider admin methods
  async listProvidersAdmin() {
    return this.providersRepo.listProvidersAdmin();
  }

  async createProvider(params: {
    code: string;
    name: string;
    type: 'offerwall' | 'survey' | 'video' | 'ads';
    secret_key?: string;
    ip_allowlist?: string[];
    config?: Record<string, unknown>;
  }) {
    return this.providersRepo.createProvider(params);
  }

  async updateProvider(
    providerId: string,
    params: {
      name?: string;
      is_enabled?: boolean;
      secret_key?: string;
      ip_allowlist?: string[];
      config?: Record<string, unknown>;
    },
  ) {
    return this.providersRepo.updateProvider(providerId, params);
  }

  async testProviderPostback(
    providerId: string,
    params: { user_id: string; payout_coins: number; offer_id?: string },
  ) {
    // Get provider
    const provider = await this.providersRepo.findOne({ id: providerId });
    if (!provider) {
      throw new AppException(ErrorCode.NOT_FOUND, 'Provider not found');
    }

    // Send test postback to self (loopback)
    return this.providersRepo.processPostback({
      providerCode: provider.code,
      providerTxId: `test_${Date.now()}`,
      userId: params.user_id,
      offerId: params.offer_id,
      payoutCoins: params.payout_coins,
      rawPayload: { test: true, source: 'admin_test' },
      signatureValid: false,
    });
  }
}
