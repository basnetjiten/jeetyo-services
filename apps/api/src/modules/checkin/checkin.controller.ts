import { Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser, CurrentUser, Idempotent } from '@app/common';
import { CheckinService } from './checkin.service';

@ApiTags('engagement')
@ApiBearerAuth()
@Controller('v1/checkin')
export class CheckinController {
  constructor(private readonly checkinService: CheckinService) {}

  @Get()
  @ApiOperation({ summary: 'Get check-in streak state (Asia/Kathmandu) and 7-day ladder' })
  getState(@CurrentUser() user: AuthenticatedUser) {
    return this.checkinService.getState(user.id);
  }

  @Post('claim')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOperation({ summary: 'Claim daily check-in reward atomically' })
  claim(@CurrentUser() user: AuthenticatedUser) {
    return this.checkinService.claim(user.id);
  }
}
