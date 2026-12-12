import { Injectable } from '@nestjs/common';
import { mapSupabaseError, SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';
import { PaginatedResult } from '../repository/pagination.type';

export type PendingRewardStatus = 'unclaimed' | 'claimed';

/** Ledger sources whose credits are held until claimed with a rewarded ad (see reward_requires_ad). */
export const CLAIMABLE_REWARD_SOURCES = [
  'checkin',
  'spin',
  'mission',
  'quest',
  'game',
  'scratch',
  'slots',
  'cups',
  'tic_tac_toe',
] as const;
export type ClaimableRewardSource = (typeof CLAIMABLE_REWARD_SOURCES)[number];

export interface PendingRewardRecord {
  id: string;
  user_id: string;
  source: ClaimableRewardSource;
  amount: number;
  reference_id: string | null;
  idempotency_key: string;
  description: string | null;
  metadata: Record<string, unknown>;
  status: PendingRewardStatus;
  ledger_entry_id: string | null;
  ad_transaction_id: string | null;
  created_at: string;
  claimed_at: string | null;
}

export interface RewardClaimStartResult {
  nonce: string;
  reward: PendingRewardRecord;
}

export interface RewardClaimSettleResult {
  claimed: boolean;
  replayed: boolean;
  reward: PendingRewardRecord;
  wallet: { balance_cached: number; locked_balance: number } | null;
}

export interface PendingRewardFilter {
  status?: PendingRewardStatus;
  source?: ClaimableRewardSource;
  referenceId?: string;
}

/**
 * `pending_rewards`: coins won in games and in-app rewards, held until the user
 * claims them with a completed rewarded ad. Migration 20261212130000.
 */
@Injectable()
export class PendingRewardsRepository extends BaseRepo<PendingRewardRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'pending_rewards', { softDelete: false, primaryKey: 'id' });
  }

  async listForUser(
    userId: string,
    filter: PendingRewardFilter,
    pageMeta: { limit: number; skip: number },
  ): Promise<PaginatedResult<PendingRewardRecord>> {
    const limit = Math.min(Math.max(Number(pageMeta.limit) || 20, 1), 100);
    const skip = Math.max(Number(pageMeta.skip) || 0, 0);
    let q = this.supabase.admin
      .from(this.tableName)
      .select('*', { count: 'exact' })
      .eq('user_id', userId);
    if (filter.status) q = q.eq('status', filter.status);
    if (filter.source) q = q.eq('source', filter.source);
    if (filter.referenceId) q = q.eq('reference_id', filter.referenceId);
    const { data, count, error } = await q
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(skip, skip + limit - 1);
    if (error) throw mapSupabaseError(error);
    const total = count ?? 0;
    return {
      data: (data || []) as PendingRewardRecord[],
      pagination: { total, hasNextPage: total > skip + limit },
    };
  }

  /** Unclaimed count and coin total, for badges. */
  async unclaimedSummary(userId: string): Promise<{ count: number; coins: number }> {
    const { data, error } = await this.supabase.admin
      .from(this.tableName)
      .select('amount')
      .eq('user_id', userId)
      .eq('status', 'unclaimed')
      .limit(1000);
    if (error) throw mapSupabaseError(error);
    const rows = (data || []) as { amount: number }[];
    return { count: rows.length, coins: rows.reduce((sum, r) => sum + Number(r.amount || 0), 0) };
  }

  async findForUser(userId: string, id: string): Promise<PendingRewardRecord | null> {
    const { data, error } = await this.supabase.admin
      .from(this.tableName)
      .select('*')
      .eq('user_id', userId)
      .eq('id', id)
      .maybeSingle();
    if (error) throw mapSupabaseError(error);
    return (data as PendingRewardRecord) ?? null;
  }

  /** Whether this nonce was issued to the user for this reward (before trusting a client confirm). */
  async attemptExists(userId: string, rewardId: string, nonce: string): Promise<boolean> {
    const { count, error } = await this.supabase.admin
      .from('reward_claim_attempts')
      .select('nonce', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('reward_id', rewardId)
      .eq('nonce', nonce);
    if (error) throw mapSupabaseError(error);
    return (count ?? 0) > 0;
  }

  startClaim(userId: string, rewardId: string): Promise<RewardClaimStartResult> {
    return this.callRpc<RewardClaimStartResult>('rpc_reward_claim_start', {
      p_user_id: userId,
      p_reward_id: rewardId,
    });
  }

  settleClaim(
    userId: string,
    nonce: string,
    adTransactionId: string,
    adNetwork: string | null,
  ): Promise<RewardClaimSettleResult> {
    return this.callRpc<RewardClaimSettleResult>('rpc_reward_claim_settle', {
      p_user_id: userId,
      p_nonce: nonce,
      p_ad_transaction_id: adTransactionId,
      p_ad_network: adNetwork,
    });
  }
}
