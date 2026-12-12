import { Body, Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser, CurrentUser, Idempotent } from '@app/common';
import { ApplyReferralDto } from './dto/referral.dto';
import { ReferralsService } from './referrals.service';

@ApiTags('referrals')
@ApiBearerAuth()
@Controller('v1/referrals')
export class ReferralsController {
  constructor(private readonly referralsService: ReferralsService) {}

  @Post('apply')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOperation({
    summary: 'Apply a referral code (one per account). Credits the referee signup bonus.',
  })
  apply(@CurrentUser() user: AuthenticatedUser, @Body() dto: ApplyReferralDto) {
    return this.referralsService.apply(user.id, dto.code);
  }

  @Get('stats')
  @ApiOperation({
    summary: 'Referral code, counts, lifetime commission, recent commissions and referral list',
  })
  stats(@CurrentUser() user: AuthenticatedUser) {
    return this.referralsService.stats(user.id);
  }
}
