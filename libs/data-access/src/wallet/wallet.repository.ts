import { Injectable } from '@nestjs/common';
import { KATHMANDU_TZ } from '@app/common/constants/economy.constants';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';
import { Order } from '../repository/pagination.enum';
import { PaginatedResult, paginationOptions } from '../repository/pagination.type';

export interface WalletRecord {
  user_id: string;
  balance_cached: number;
  locked_balance: number;
  lifetime_earned: number;
  lifetime_withdrawn: number;
  updated_at: string;
}

export interface LedgerEntryRecord {
  id: string;
  user_id: string;
  entry_type: string;
  source: string;
  amount: number;
  balance_before: number;
  balance_after: number;
  locked_before: number;
  locked_after: number;
  reference_id: string | null;
  idempotency_key: string | null;
  description: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface WalletMutationResult {
  replayed: boolean;
  ledger_entry: LedgerEntryRecord;
  wallet: WalletRecord;
}

@Injectable()
export class LedgerRepository extends BaseRepo<LedgerEntryRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'ledger_entries', { softDelete: false, primaryKey: 'id' });
  }
}

@Injectable()
export class WalletRepository extends BaseRepo<WalletRecord> {
  constructor(
    supabase: SupabaseService,
    private readonly ledgerRepo: LedgerRepository,
  ) {
    super(supabase, 'wallets', { softDelete: false, primaryKey: 'user_id' });
  }

  async getWallet(userId: string): Promise<WalletRecord> {
    const wallet = await this.findById(userId);
    if (!wallet) {
      throw new AppException(ErrorCode.NOT_FOUND, 'Wallet not found.');
    }
    return wallet;
  }

  async credit(params: {
    userId: string;
    amount: number;
    source: string;
    referenceId?: string;
    idempotencyKey?: string;
    description?: string;
    metadata?: Record<string, unknown>;
  }): Promise<WalletMutationResult> {
    return this.callRpc<WalletMutationResult>('rpc_wallet_credit', {
      p_user_id: params.userId,
      p_amount: params.amount,
      p_source: params.source,
      p_reference_id: params.referenceId ?? null,
      p_idempotency_key: params.idempotencyKey ?? null,
      p_description: params.description ?? null,
      p_metadata: params.metadata ?? {},
    });
  }

  async debit(params: {
    userId: string;
    amount: number;
    source: string;
    referenceId?: string;
    idempotencyKey?: string;
    description?: string;
    metadata?: Record<string, unknown>;
  }): Promise<WalletMutationResult> {
    return this.callRpc<WalletMutationResult>('rpc_wallet_debit', {
      p_user_id: params.userId,
      p_amount: params.amount,
      p_source: params.source,
      p_reference_id: params.referenceId ?? null,
      p_idempotency_key: params.idempotencyKey ?? null,
      p_description: params.description ?? null,
      p_metadata: params.metadata ?? {},
    });
  }

  async listTransactions(
    userId: string,
    pageMeta: paginationOptions,
    filters: { source?: string; type?: string } = {},
  ): Promise<PaginatedResult<LedgerEntryRecord>> {
    const repoFilters: Record<string, unknown> = { user_id: userId };
    if (filters.source) repoFilters.source = filters.source;
    if (filters.type) repoFilters.entry_type = filters.type;

    return this.ledgerRepo.findWithPaginate(
      repoFilters,
      {
        ...pageMeta,
        orderBy: pageMeta.orderBy || 'created_at',
        order: pageMeta.order || Order.DESC,
      },
      '*',
      ['description', 'reference_id'],
    );
  }

  async getTransactionById(userId: string, txId: string): Promise<LedgerEntryRecord> {
    const tx = await this.ledgerRepo.findOne({ user_id: userId, id: txId });
    if (!tx) {
      throw new AppException(ErrorCode.NOT_FOUND, 'Transaction not found.');
    }
    return tx;
  }

  async getSummary(userId: string): Promise<{
    todayEarnedCoins: number;
    weekEarnedCoins: number;
    lifetimeEarnedCoins: number;
    balanceCoins: number;
    lockedCoins: number;
  }> {
    const wallet = await this.getWallet(userId);
    const now = new Date();
    const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const todayNpt = new Intl.DateTimeFormat('en-CA', {
      timeZone: KATHMANDU_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);

    const recentCredits = await this.ledgerRepo.find(
      {
        user_id: userId,
        entry_type: 'credit',
        created_at: { $gte: weekAgo },
      },
      'amount, created_at',
    );

    let todayEarnedCoins = 0;
    let weekEarnedCoins = 0;

    for (const row of recentCredits) {
      const amt = Number(row.amount || 0);
      weekEarnedCoins += amt;
      const rowNpt = new Intl.DateTimeFormat('en-CA', {
        timeZone: KATHMANDU_TZ,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(row.created_at));
      if (rowNpt === todayNpt) {
        todayEarnedCoins += amt;
      }
    }

    return {
      todayEarnedCoins,
      weekEarnedCoins,
      lifetimeEarnedCoins: Number(wallet.lifetime_earned),
      balanceCoins: Number(wallet.balance_cached),
      lockedCoins: Number(wallet.locked_balance),
    };
  }
}
