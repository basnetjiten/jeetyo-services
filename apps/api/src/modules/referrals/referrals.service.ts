import { Injectable } from '@nestjs/common';
import { ApplyReferralResult, ReferralsRepository, ReferralStats } from '@app/data-access';

@Injectable()
export class ReferralsService {
  constructor(private readonly referralsRepo: ReferralsRepository) {}

  /**
   * Applies a referral code for the current user. Validation (exists, not self,
   * not already referred, no shared device / circular referral), the referee bonus
   * and referred_by update run atomically in rpc_apply_referral.
   */
  apply(userId: string, code: string): Promise<ApplyReferralResult> {
    return this.referralsRepo.apply(userId, code.trim().toUpperCase());
  }

  stats(userId: string): Promise<ReferralStats> {
    return this.referralsRepo.stats(userId);
  }
}
