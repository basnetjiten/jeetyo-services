import { Injectable } from '@nestjs/common';
import { getKathmanduDate } from '@app/common/constants/economy.constants';
import { SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';

export interface CheckinClaimRecord {
  id: string;
  user_id: string;
  claim_date: string;
  streak_day: number;
  reward_coins: number;
  created_at: string;
}

export interface CheckinClaimV2Response {
  streak_day: number;
  current_streak?: number;
  shields_used?: number;
  streak_shields?: number;
  coins_awarded: number;
  next_reward: number;
  wallet: {
    balance_cached: number;
    locked_balance: number;
    lifetime_earned: number;
    lifetime_withdrawn: number;
  };
  ledger_entry: {
    id: string;
    amount: number;
    balance_before: number;
    balance_after: number;
    created_at: string;
  };
}

@Injectable()
export class CheckinRepository extends BaseRepo<CheckinClaimRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'checkin_claims', { softDelete: false, primaryKey: 'id' });
  }

  async getState(userId: string) {
    const todayNpt = getKathmanduDate();
    const yesterdayNpt = getKathmanduDate(new Date(Date.now() - 24 * 60 * 60 * 1000));

    const [{ data: configs }, { data: streak }] = await Promise.all([
      this.supabase.admin
        .from('checkin_configs')
        .select('*')
        .order('day_number', { ascending: true }),
      this.supabase.admin
        .from('user_streaks')
        .select('current_streak, longest_streak, last_checkin_date, streak_shields')
        .eq('user_id', userId)
        .maybeSingle(),
    ]);

    const last = streak?.last_checkin_date ?? null;
    const claimedToday = last === todayNpt;
    const streakShields = streak?.streak_shields ?? 0;
    // Alive if the last check-in was today/yesterday (NPT), or the days missed since can
    // all be covered by streak shields (spent on the next claim; rpc_claim_checkin_v2).
    const missedDays = last ? Math.max(daysBetween(last, todayNpt) - 1, 0) : 0;
    const coveredByShields = last !== null && missedDays > 0 && missedDays <= streakShields;
    const currentStreak =
      claimedToday || last === yesterdayNpt || coveredByShields ? (streak?.current_streak ?? 0) : 0;
    const maxDay = configs?.length || 7;
    const currentStreakDay = currentStreak > 0 ? ((currentStreak - 1) % maxDay) + 1 : 0;

    return {
      todayNpt,
      claimedToday,
      currentStreak,
      longestStreak: streak?.longest_streak ?? 0,
      streakShields,
      shieldsNeededToday: coveredByShields ? missedDays : 0,
      currentStreakDay,
      ladder: configs || [],
    };
  }

  async claim(userId: string): Promise<CheckinClaimV2Response> {
    return this.callRpc<CheckinClaimV2Response>('rpc_claim_checkin_v2', { p_user_id: userId });
  }
}

/** Whole days from `from` to `to` (both `YYYY-MM-DD`, NPT calendar dates). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}
