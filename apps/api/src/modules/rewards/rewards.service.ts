import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { PendingRewardRecord, PendingRewardsRepository } from '@app/data-access';
import { ConfirmRewardClaimDto, ListRewardsQueryDto } from './rewards.dto';

export interface RewardView {
  id: string;
  source: string;
  amount: number;
  reference_id: string | null;
  description: string | null;
  metadata: Record<string, unknown>;
  status: 'unclaimed' | 'claimed';
  created_at: string;
  claimed_at: string | null;
}

/** `awaiting_verification`: the ad finished, Google's signed postback has not arrived yet. */
export type ClaimConfirmStatus = 'claimed' | 'awaiting_verification';

export interface ClaimConfirmResponse {
  status: ClaimConfirmStatus;
  reward: RewardView;
  wallet: { balance_cached: number; locked_balance: number } | null;
}

export const toRewardView = (r: PendingRewardRecord): RewardView => ({
  id: r.id,
  source: r.source,
  amount: Number(r.amount),
  reference_id: r.reference_id,
  description: r.description,
  metadata: r.metadata ?? {},
  status: r.status,
  created_at: r.created_at,
  claimed_at: r.claimed_at,
});

/**
 * Claim-with-ad flow (product decision 2026-12-12):
 * 1. POST /v1/rewards/:id/claim → nonce; the app shows a rewarded ad with SSV custom_data `claim:<nonce>`.
 * 2. Google's signed SSV postback (Edge Function ad-reward-callback) settles the claim and credits the wallet.
 * 3. POST /v1/rewards/:id/claim/confirm reports the ad finished and returns whether the reward is credited yet.
 *
 * Only (2) credits. Google's sample ad units never send SSV, so outside production
 * REWARD_CLAIM_TRUST_CLIENT=true lets (3) settle the claim itself for testing.
 */
@Injectable()
export class RewardsService {
  constructor(
    private readonly repo: PendingRewardsRepository,
    private readonly config: ConfigService,
  ) {}

  /** Dev/staging only: credit on the app's word because test ads send no SSV postback. */
  get trustClientConfirm(): boolean {
    return (
      String(this.config.get('REWARD_CLAIM_TRUST_CLIENT') ?? '').toLowerCase() === 'true' &&
      String(this.config.get('NODE_ENV') ?? process.env.NODE_ENV ?? '') !== 'production'
    );
  }

  async list(userId: string, query: ListRewardsQueryDto) {
    const page = await this.repo.listForUser(
      userId,
      { status: query.status ?? 'unclaimed', source: query.source, referenceId: query.reference_id },
      { limit: query.limit ?? 20, skip: query.skip ?? 0 },
    );
    return { data: page.data.map(toRewardView), pagination: page.pagination };
  }

  summary(userId: string) {
    return this.repo.unclaimedSummary(userId);
  }

  async get(userId: string, id: string): Promise<RewardView> {
    const row = await this.repo.findForUser(userId, id);
    if (!row) throw new AppException(ErrorCode.NOT_FOUND, 'Reward not found.');
    return toRewardView(row);
  }

  async startClaim(userId: string, id: string) {
    const out = await this.repo.startClaim(userId, id);
    return {
      nonce: out.nonce,
      custom_data: `claim:${out.nonce}`,
      reward: toRewardView(out.reward),
    };
  }

  async confirmClaim(userId: string, id: string, dto: ConfirmRewardClaimDto): Promise<ClaimConfirmResponse> {
    const nonce = dto.nonce.toLowerCase();
    if (!(await this.repo.attemptExists(userId, id, nonce))) {
      throw new AppException(ErrorCode.NOT_FOUND, 'Claim attempt not found.');
    }
    if (this.trustClientConfirm) {
      const settled = await this.repo.settleClaim(userId, nonce, `client-trusted:${nonce}`, dto.ad_network?.trim() || null);
      return { status: 'claimed', reward: toRewardView(settled.reward), wallet: settled.wallet ?? null };
    }
    const row = await this.repo.findForUser(userId, id);
    if (!row) throw new AppException(ErrorCode.NOT_FOUND, 'Reward not found.');
    return {
      status: row.status === 'claimed' ? 'claimed' : 'awaiting_verification',
      reward: toRewardView(row),
      wallet: null,
    };
  }
}
