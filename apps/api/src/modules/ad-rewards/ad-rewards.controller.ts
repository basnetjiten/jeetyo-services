import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser, BasePaginationParams, CurrentUser } from '@app/common';
import { RecordAdRewardClaimDto } from './ad-rewards.dto';
import { AdRewardsService } from './ad-rewards.service';

@ApiTags('engagement')
@ApiBearerAuth()
@Controller('v1/ads/rewards')
export class AdRewardsController {
  constructor(private readonly adRewardsService: AdRewardsService) {}

  @Get()
  @ApiOperation({
    summary: 'Rewarded-ad history: pending (awaiting AdMob SSV), granted, capped, rejected or expired',
  })
  list(@CurrentUser() user: AuthenticatedUser, @Query() pageMeta: BasePaginationParams) {
    return this.adRewardsService.listForUser(user.id, pageMeta);
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Record a finished rewarded ad as pending. Grants nothing: only the verified SSV callback does.',
  })
  record(@CurrentUser() user: AuthenticatedUser, @Body() dto: RecordAdRewardClaimDto) {
    return this.adRewardsService.recordPending(user.id, dto);
  }
}
