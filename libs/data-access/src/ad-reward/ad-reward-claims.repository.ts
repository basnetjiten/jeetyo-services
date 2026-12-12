import { Injectable } from '@nestjs/common';
import { mapSupabaseError, SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';
import { PaginatedResult, paginationOptions } from '../repository/pagination.type';

export type AdRewardClaimStatus = 'pending' | 'granted' | 'capped' | 'rejected';

export interface AdRewardClaimRecord {
  id: string;
  user_id: string;
  nonce: string | null;
  ad_network: string | null;
  perk: 'streak_shield';
  status: AdRewardClaimStatus;
  transaction_id: string | null;
  reject_reason: string | null;
  created_at: string;
  settled_at: string | null;
}

/**
 * `ad_reward_claims`: the app records a pending claim when a rewarded ad
 * finishes; the AdMob SSV callback (Edge Function) settles it. See
 * migration 20261212120000_ad_reward_claims.sql.
 */
@Injectable()
export class AdRewardClaimsRepository extends BaseRepo<AdRewardClaimRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'ad_reward_claims');
  }

  /**
   * Records a pending claim. Idempotent on (user_id, nonce): a retry, or a
   * claim the SSV callback already settled, returns the existing row unchanged.
   */
  async recordPending(userId: string, nonce: string, adNetwork: string | null): Promise<AdRewardClaimRecord> {
    const { error } = await this.supabase.admin
      .from(this.tableName)
      .upsert(
        { user_id: userId, nonce, ad_network: adNetwork, status: 'pending' },
        { onConflict: 'user_id,nonce', ignoreDuplicates: true },
      );
    if (error) {
      throw mapSupabaseError(error);
    }
    const { data, error: readErr } = await this.supabase.admin
      .from(this.tableName)
      .select('*')
      .eq('user_id', userId)
      .eq('nonce', nonce)
      .single();
    if (readErr) {
      throw mapSupabaseError(readErr);
    }
    return data as AdRewardClaimRecord;
  }

  /** Claims created by the user since [since] (any status). */
  async countSince(userId: string, since: Date): Promise<number> {
    const { count, error } = await this.supabase.admin
      .from(this.tableName)
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .gte('created_at', since.toISOString());
    if (error) {
      throw mapSupabaseError(error);
    }
    return count ?? 0;
  }

  listForUser(userId: string, pageMeta: paginationOptions): Promise<PaginatedResult<AdRewardClaimRecord>> {
    return this.findWithPaginate({ user_id: userId }, { ...pageMeta, orderBy: 'created_at', order: 'desc' });
  }
}
