import { Injectable } from '@nestjs/common';
import { CheckinRepository } from '@app/data-access';

export interface CheckinClaimResponse {
  streak_day: number;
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
export class CheckinService {
  constructor(private readonly checkinRepo: CheckinRepository) {}

  getState(userId: string) {
    return this.checkinRepo.getState(userId);
  }

  claim(userId: string): Promise<CheckinClaimResponse> {
    return this.checkinRepo.claim(userId);
  }
}
