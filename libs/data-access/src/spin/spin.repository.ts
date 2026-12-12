import { Injectable } from '@nestjs/common';
import { getKathmanduDate } from '@app/common/constants/economy.constants';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';

export interface SpinSegmentRecord {
  id: string;
  label: string;
  reward_coins: number;
  weight: number;
  color_hex: string;
  sort_order: number;
}

export interface SpinClaimRecord {
  id: string;
  user_id: string;
  claim_date: string;
  segment_id: string;
  reward_coins: number;
  created_at: string;
}

export interface SpinClaimV2Response {
  /** 0-based position of the winning segment among active segments (sort_order). */
  segment_index: number;
  segment_id: string;
  /** Nth spin today (1-based). */
  spin_index: number;
  segment_label: string;
  coins_awarded: number;
  spins_remaining: number;
  wallet: {
    balance_cached: number;
    locked_balance: number;
    lifetime_earned: number;
    lifetime_withdrawn: number;
  };
}

@Injectable()
export class SpinRepository extends BaseRepo<SpinClaimRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'spin_claims', { softDelete: false, primaryKey: 'id' });
  }

  async getActiveSegments(): Promise<SpinSegmentRecord[]> {
    const { data, error } = await this.supabase.admin
      .from('spin_configs')
      .select('id, label, reward_coins, weight, color_hex, sort_order')
      .eq('is_active', true)
      .order('sort_order', { ascending: true });

    if (error) {
      throw new AppException(ErrorCode.INTERNAL_ERROR, error.message);
    }
    return (data || []) as SpinSegmentRecord[];
  }

  async getSpinsUsedToday(userId: string): Promise<number> {
    const todayNpt = getKathmanduDate();
    const { count, error } = await this.supabase.admin
      .from('spin_claims_v2')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('spin_date', todayNpt);
    if (error) {
      throw new AppException(ErrorCode.INTERNAL_ERROR, error.message);
    }
    return count ?? 0;
  }

  /** Server-authoritative daily limit (app_config.spin_rules.daily_limit), same source as rpc_claim_spin_v2. */
  async getDailyLimit(fallback: number): Promise<number> {
    const { data } = await this.supabase.admin
      .from('app_config')
      .select('value')
      .eq('key', 'spin_rules')
      .maybeSingle();
    const limit = Number((data?.value as { daily_limit?: number } | undefined)?.daily_limit);
    return Number.isFinite(limit) && limit > 0 ? limit : fallback;
  }

  async claimSpin(userId: string, dailyLimit: number): Promise<SpinClaimV2Response> {
    return this.callRpc<SpinClaimV2Response>('rpc_claim_spin_v2', {
      p_user_id: userId,
      p_daily_limit: dailyLimit,
    });
  }
}
