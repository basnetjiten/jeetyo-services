import { getCachedAppConfig } from '../config/app-config.cache';
import { Injectable } from '@nestjs/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { mapSupabaseError, SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';
import { Order } from '../repository/pagination.enum';
import { PaginatedResult, paginationOptions } from '../repository/pagination.type';

export type WithdrawalMethod = 'esewa' | 'khalti' | 'bank' | 'paypal' | 'upi';
export type PayoutCurrency = 'NPR' | 'USD' | 'INR';

export const PAYOUT_CURRENCIES: PayoutCurrency[] = ['NPR', 'USD', 'INR'];
export const WITHDRAWAL_METHODS: WithdrawalMethod[] = ['esewa', 'khalti', 'bank', 'paypal', 'upi'];

/** Each payout method pays out in exactly one currency. */
export const METHOD_CURRENCY: Record<WithdrawalMethod, PayoutCurrency> = {
  esewa: 'NPR',
  khalti: 'NPR',
  bank: 'NPR',
  paypal: 'USD',
  upi: 'INR',
};

/** Fallbacks if app_config.coin_rate.currencies is missing (keep in sync with the migration). */
export const DEFAULT_COINS_PER_UNIT: Record<PayoutCurrency, number> = { NPR: 100, USD: 100, INR: 100 };

/** Coins → payout amount in [currency], rounded to cents/paise/paisa. */
export const coinsToCurrency = (coins: number, coinsPerUnit: number): number =>
  Number((coins / coinsPerUnit).toFixed(2));

export const methodsForCurrency = (currency: PayoutCurrency): WithdrawalMethod[] =>
  WITHDRAWAL_METHODS.filter((m) => METHOD_CURRENCY[m] === currency);
export type WithdrawalStatus =
  | 'requested'
  | 'under_review'
  | 'approved'
  | 'processing'
  | 'paid'
  | 'rejected'
  | 'cancelled'
  | 'failed';
export type WithdrawalAction =
  'cancel' | 'review' | 'approve' | 'reject' | 'process' | 'mark_paid' | 'mark_failed';

export const OPEN_WITHDRAWAL_STATUSES: WithdrawalStatus[] = [
  'requested',
  'under_review',
  'approved',
  'processing',
];

export interface WithdrawalRecord {
  id: string;
  user_id: string;
  method: WithdrawalMethod;
  payout_account_snapshot: Record<string, unknown>;
  coins_amount: number;
  /** NPR value of the coins at the internal rate (accounting). */
  npr_amount: number;
  /** What is actually paid out, in [currency]. */
  currency: PayoutCurrency;
  payout_amount: number | null;
  fee_coins: number;
  bonus_coins: number;
  status: WithdrawalStatus;
  fraud_score_snapshot: number;
  fraud_reasons: string[];
  account_id_hash: string | null;
  account_last4: string | null;
  account_name: string | null;
  tx_reference: string | null;
  rejection_reason: string | null;
  admin_notes: string | null;
  user_reason: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  requested_at: string;
  approved_at: string | null;
  processing_at: string | null;
  paid_at: string | null;
  rejected_at: string | null;
  cancelled_at: string | null;
  failed_at: string | null;
  batch_id: string | null;
  idempotency_key: string | null;
  created_at: string;
  updated_at: string;
}

export interface WithdrawalEventRecord {
  id: string;
  withdrawal_id: string;
  from_status: WithdrawalStatus | null;
  to_status: WithdrawalStatus;
  actor_id: string | null;
  actor_role: string;
  notes: string | null;
  created_at: string;
}

export interface WithdrawalTier {
  coins: number;
  bonus_coins: number;
  /** Missing on legacy tiers → NPR. */
  currency?: PayoutCurrency;
  methods?: WithdrawalMethod[];
}

export interface WithdrawalConfig {
  tiers: WithdrawalTier[];
  max_open_requests: number;
  max_requests_per_day: number;
}

export interface PayoutBatchRecord {
  id: string;
  method: WithdrawalMethod;
  total_npr: number;
  currency: PayoutCurrency;
  total_amount: number | null;
  count: number;
  status: 'draft' | 'exported' | 'paid';
  tx_reference: string | null;
  created_by: string | null;
  created_at: string;
  paid_at: string | null;
}

export interface PayoutBatchItem {
  withdrawal_id: string;
  user_email: string;
  method: WithdrawalMethod;
  account_id: string | null;
  account_number_encrypted: string | null;
  bank_name: string | null;
  account_name: string | null;
  amount_npr: number;
  currency: PayoutCurrency;
  /** Amount to pay, in [currency]. */
  amount: number;
  status: WithdrawalStatus;
}

export interface WithdrawalMutationResult {
  withdrawal: WithdrawalRecord;
  wallet: {
    balance_cached: number;
    locked_balance: number;
    lifetime_earned: number;
    lifetime_withdrawn: number;
  };
  replayed?: boolean;
  from_status?: WithdrawalStatus;
  fraud?: { score: number; severity: string; reasons: string[]; signals: Record<string, unknown> };
}

@Injectable()
export class WithdrawalsRepository extends BaseRepo<WithdrawalRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'withdrawals', { softDelete: false, primaryKey: 'id' });
  }

  listByUser(
    userId: string,
    pageMeta: paginationOptions,
  ): Promise<PaginatedResult<WithdrawalRecord>> {
    return this.findWithPaginate(
      { user_id: userId },
      {
        ...pageMeta,
        orderBy: pageMeta.orderBy || 'created_at',
        order: pageMeta.order || Order.DESC,
      },
      '*',
      ['tx_reference'],
    );
  }

  async findByIdForUser(userId: string, id: string): Promise<WithdrawalRecord> {
    const item = await this.findOne({ id, user_id: userId });
    if (!item) {
      throw new AppException(ErrorCode.NOT_FOUND, 'Withdrawal not found.');
    }
    return item;
  }

  async findOpenForUser(userId: string): Promise<WithdrawalRecord | null> {
    const rows = await this.find(
      { user_id: userId, status: { $in: OPEN_WITHDRAWAL_STATUSES } },
      '*',
      {
        orderBy: 'created_at',
        order: Order.DESC,
        limit: 1,
      },
    );
    return rows[0] ?? null;
  }

  async listEvents(withdrawalId: string): Promise<WithdrawalEventRecord[]> {
    const { data, error } = await this.supabase.admin
      .from('withdrawal_events')
      .select('*')
      .eq('withdrawal_id', withdrawalId)
      .order('created_at', { ascending: true });
    if (error) throw mapSupabaseError(error);
    return (data || []) as WithdrawalEventRecord[];
  }

  async getConfig(): Promise<WithdrawalConfig> {
    const v = ((await getCachedAppConfig(this.supabase, 'withdrawal_config')) ||
      {}) as Partial<WithdrawalConfig>;
    return {
      tiers: Array.isArray(v.tiers) ? v.tiers : [],
      max_open_requests: Number(v.max_open_requests ?? 1),
      max_requests_per_day: Number(v.max_requests_per_day ?? 1),
    };
  }

  /** Coins per 1 unit of each payout currency (app_config.coin_rate.currencies). */
  async getCoinRates(): Promise<Record<PayoutCurrency, number>> {
    const v = ((await getCachedAppConfig(this.supabase, 'coin_rate')) || {}) as {
      coins_per_npr?: number;
      currencies?: Partial<Record<PayoutCurrency, { coins_per_unit?: number }>>;
    };
    const rate = (c: PayoutCurrency, fallback: number) => {
      const n = Number(v.currencies?.[c]?.coins_per_unit);
      return Number.isFinite(n) && n > 0 ? n : fallback;
    };
    const npr = rate('NPR', Number(v.coins_per_npr) > 0 ? Number(v.coins_per_npr) : 100);
    return { NPR: npr, USD: rate('USD', DEFAULT_COINS_PER_UNIT.USD), INR: rate('INR', DEFAULT_COINS_PER_UNIT.INR) };
  }

  async getPayoutCurrency(userId: string): Promise<PayoutCurrency> {
    const { data, error } = await this.supabase.admin
      .from('users')
      .select('payout_currency')
      .eq('id', userId)
      .maybeSingle();
    if (error) throw mapSupabaseError(error);
    const c = (data as { payout_currency?: string } | null)?.payout_currency;
    return PAYOUT_CURRENCIES.includes(c as PayoutCurrency) ? (c as PayoutCurrency) : 'NPR';
  }

  /** Locks coins, scores fraud, auto-reviews/rejects — atomically in SQL. */
  request(params: {
    userId: string;
    method: WithdrawalMethod;
    /** `null` = the whole available balance, read under the wallet lock. */
    coins: number | null;
    idempotencyKey?: string;
  }): Promise<WithdrawalMutationResult> {
    return this.callRpc<WithdrawalMutationResult>('rpc_withdrawal_request', {
      p_user_id: params.userId,
      p_method: params.method,
      p_coins: params.coins,
      p_idempotency_key: params.idempotencyKey ?? null,
    });
  }

  /** State machine; authorization (owner vs admin) is re-checked in SQL. */
  transition(params: {
    withdrawalId: string;
    action: WithdrawalAction;
    actorId: string;
    reason?: string;
    txRef?: string;
    notes?: string;
  }): Promise<WithdrawalMutationResult> {
    return this.callRpc<WithdrawalMutationResult>('rpc_withdrawal_transition', {
      p_withdrawal_id: params.withdrawalId,
      p_action: params.action,
      p_actor_id: params.actorId,
      p_reason: params.reason ?? null,
      p_tx_ref: params.txRef ?? null,
      p_notes: params.notes ?? null,
    });
  }

  // ── Payout batches ──────────────────────────────────────────────────────────
  createBatch(params: { method: WithdrawalMethod; actorId: string; limit?: number }) {
    return this.callRpc<{ batch: PayoutBatchRecord; items: PayoutBatchItem[] }>(
      'rpc_create_payout_batch',
      {
        p_method: params.method,
        p_actor_id: params.actorId,
        p_limit: params.limit ?? 500,
      },
    );
  }

  async getBatch(batchId: string): Promise<{ batch: PayoutBatchRecord; items: PayoutBatchItem[] }> {
    const { data, error } = await this.supabase.admin
      .from('payout_batches')
      .select('*')
      .eq('id', batchId)
      .maybeSingle();
    if (error) throw mapSupabaseError(error);
    if (!data) throw new AppException(ErrorCode.NOT_FOUND, 'Payout batch not found.');
    const items = await this.callRpc<PayoutBatchItem[]>('payout_batch_items', {
      p_batch_id: batchId,
    });
    return { batch: data as PayoutBatchRecord, items: items || [] };
  }

  async listBatches(pageMeta: paginationOptions): Promise<PaginatedResult<PayoutBatchRecord>> {
    const limit = Math.min(Math.max(Number(pageMeta.limit) || 20, 1), 100);
    const skip = Math.max(Number(pageMeta.skip) || 0, 0);
    const { data, count, error } = await this.supabase.admin
      .from('payout_batches')
      .select('*', { count: 'exact' })
      .order('created_at', { ascending: false })
      .range(skip, skip + limit - 1);
    if (error) throw mapSupabaseError(error);
    const total = count ?? 0;
    return {
      data: (data || []) as PayoutBatchRecord[],
      pagination: { total, hasNextPage: total > skip + limit },
    };
  }

  markBatchPaid(params: { batchId: string; actorId: string; txRef: string }) {
    return this.callRpc<{ batch: PayoutBatchRecord; paid: number }>('rpc_mark_payout_batch_paid', {
      p_batch_id: params.batchId,
      p_actor_id: params.actorId,
      p_tx_ref: params.txRef,
    });
  }
}
