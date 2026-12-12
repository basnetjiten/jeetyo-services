import { Injectable } from '@nestjs/common';
import { SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';

export type ReferralStatus = 'pending' | 'qualified' | 'rewarded';

export interface ReferralRecord {
  id: string;
  referrer_id: string;
  referred_id: string;
  code_used: string;
  status: ReferralStatus;
  qualified_at: string | null;
  total_commission_coins: number;
  created_at: string;
}

export interface ApplyReferralResult {
  referral: ReferralRecord;
  bonus_coins: number;
  wallet: {
    balance_cached: number;
    locked_balance: number;
    lifetime_earned: number;
    lifetime_withdrawn: number;
  } | null;
}

export interface ReferralStats {
  code: string | null;
  total_referrals: number;
  qualified_referrals: number;
  pending_referrals: number;
  lifetime_commission_coins: number;
  recent_commissions: Array<{
    id: string;
    coins: number;
    pct: number;
    created_at: string;
    referred_name: string;
  }>;
  referral_list: Array<{
    id: string;
    status: ReferralStatus;
    created_at: string;
    qualified_at: string | null;
    total_commission_coins: number;
    referred_name: string;
  }>;
}

@Injectable()
export class ReferralsRepository extends BaseRepo<ReferralRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'referrals', { softDelete: false, primaryKey: 'id' });
  }

  /** Validates code, self/loop/device checks, credits referee bonus — all atomic in SQL. */
  apply(userId: string, code: string): Promise<ApplyReferralResult> {
    return this.callRpc<ApplyReferralResult>('rpc_apply_referral', {
      p_user_id: userId,
      p_code: code,
    });
  }

  stats(userId: string, listLimit = 50): Promise<ReferralStats> {
    return this.callRpc<ReferralStats>('rpc_referral_stats', {
      p_user_id: userId,
      p_list_limit: listLimit,
    });
  }
}
