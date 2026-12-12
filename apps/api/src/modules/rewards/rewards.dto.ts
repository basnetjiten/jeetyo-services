import { ApiPropertyOptional, ApiProperty } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { BasePaginationParams } from '@app/common';
import { CLAIMABLE_REWARD_SOURCES, ClaimableRewardSource, PendingRewardStatus } from '@app/data-access';

export class ListRewardsQueryDto extends BasePaginationParams {
  @ApiPropertyOptional({ enum: ['unclaimed', 'claimed'], description: 'Default: unclaimed.' })
  @IsOptional()
  @IsIn(['unclaimed', 'claimed'])
  status?: PendingRewardStatus;

  @ApiPropertyOptional({ enum: CLAIMABLE_REWARD_SOURCES })
  @IsOptional()
  @IsIn(CLAIMABLE_REWARD_SOURCES as unknown as string[])
  source?: ClaimableRewardSource;

  @ApiPropertyOptional({
    description: 'The game result id the reward belongs to (scratch play_id, slots spin_id, cups session id, ' +
      'tic-tac-toe match id, game session id, spin claim id, mission id, quest id).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference_id?: string;
}

export class ConfirmRewardClaimDto {
  @ApiProperty({ description: 'The nonce from POST /v1/rewards/:id/claim.' })
  @IsUUID()
  nonce!: string;

  @ApiPropertyOptional({ description: 'Mediation network that served the ad, if known.' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  ad_network?: string;
}
