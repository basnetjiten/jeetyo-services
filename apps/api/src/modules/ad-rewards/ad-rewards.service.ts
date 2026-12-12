import { Injectable } from '@nestjs/common';
import { BasePaginationParams } from '@app/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { AdRewardClaimRecord, AdRewardClaimsRepository } from '@app/data-access';
import { RecordAdRewardClaimDto } from './ad-rewards.dto';

/** What the app shows: `expired` = pending, but Google's postback never came. */
export type AdRewardClaimView = 'pending' | 'granted' | 'capped' | 'rejected' | 'expired';

export interface AdRewardClaimResponse {
  id: string;
  status: AdRewardClaimView;
  perk: 'streak_shield';
  ad_network: string | null;
  created_at: string;
  settled_at: string | null;
}

/** Google retries SSV for a short while; after this a pending claim will not settle. */
export const AD_CLAIM_PENDING_TTL_MS = 60 * 60 * 1000;

/** Pending claims grant nothing; this only stops one account flooding the table. */
export const AD_CLAIMS_PER_DAY_CAP = 200;

@Injectable()
export class AdRewardsService {
  constructor(private readonly claimsRepo: AdRewardClaimsRepository) {}

  async recordPending(userId: string, dto: RecordAdRewardClaimDto): Promise<AdRewardClaimResponse> {
    const today = await this.claimsRepo.countSince(userId, new Date(Date.now() - 24 * 60 * 60 * 1000));
    if (today >= AD_CLAIMS_PER_DAY_CAP) {
      throw new AppException(ErrorCode.RATE_LIMITED, 'Too many ad reward claims today.');
    }
    const row = await this.claimsRepo.recordPending(userId, dto.nonce.toLowerCase(), dto.ad_network?.trim() || null);
    return toView(row);
  }

  async listForUser(userId: string, pageMeta: BasePaginationParams) {
    const page = await this.claimsRepo.listForUser(userId, {
      limit: pageMeta.limit ?? 20,
      skip: pageMeta.skip ?? 0,
    });
    return { data: page.data.map((row) => toView(row)), pagination: page.pagination };
  }
}

export function toView(row: AdRewardClaimRecord, now: number = Date.now()): AdRewardClaimResponse {
  const expired = row.status === 'pending' && now - new Date(row.created_at).getTime() > AD_CLAIM_PENDING_TTL_MS;
  return {
    id: row.id,
    status: expired ? 'expired' : row.status,
    perk: row.perk,
    ad_network: row.ad_network,
    created_at: row.created_at,
    settled_at: row.settled_at,
  };
}
