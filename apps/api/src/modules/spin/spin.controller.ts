import { Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser, CurrentUser, Idempotent, Public } from '@app/common';
import { SpinService } from './spin.service';

@ApiTags('engagement')
@ApiBearerAuth()
@Controller('v1/spin')
export class SpinController {
  constructor(private readonly spinService: SpinService) {}

  @Get()
  @ApiOperation({ summary: 'Get active spin wheel segments and remaining daily spins' })
  getState(@CurrentUser() user: AuthenticatedUser) {
    return this.spinService.getState(user.id);
  }

  @Public()
  @Get('odds')
  @ApiOperation({ summary: 'Published spin odds: every segment, its weight and exact probability (public)' })
  getOdds() {
    return this.spinService.getOdds();
  }

  @Post('claim')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOperation({ summary: 'Spin the wheel using server-side weighted RNG' })
  claim(@CurrentUser() user: AuthenticatedUser) {
    return this.spinService.claim(user.id);
  }
}
