import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser, CurrentUser } from '@app/common';
import { ConfirmRewardClaimDto, ListRewardsQueryDto } from './rewards.dto';
import { RewardsService } from './rewards.service';

@ApiTags('rewards')
@ApiBearerAuth()
@Controller('v1/rewards')
export class RewardsController {
  constructor(private readonly rewardsService: RewardsService) {}

  @Get()
  @ApiOperation({ summary: 'My held rewards (default: unclaimed). Unclaimed rewards never expire.' })
  list(@CurrentUser() user: AuthenticatedUser, @Query() query: ListRewardsQueryDto) {
    return this.rewardsService.list(user.id, query);
  }

  @Get('summary')
  @ApiOperation({ summary: 'Unclaimed reward count and coin total' })
  summary(@CurrentUser() user: AuthenticatedUser) {
    return this.rewardsService.summary(user.id);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One reward (poll after a claim ad until status = claimed)' })
  get(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.rewardsService.get(user.id, id);
  }

  @Post(':id/claim')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start a claim: returns a nonce for the rewarded ad (SSV custom_data `claim:<nonce>`). Credits nothing.',
  })
  start(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.rewardsService.startClaim(user.id, id);
  }

  @Post(':id/claim/confirm')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Report the claim ad finished. Coins are credited by the verified SSV postback; returns claimed or awaiting_verification.',
  })
  confirm(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ConfirmRewardClaimDto,
  ) {
    return this.rewardsService.confirmClaim(user.id, id, dto);
  }
}
