import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser, BasePaginationParams, CurrentUser, Idempotent } from '@app/common';
import {
  CancelWithdrawalDto,
  RequestWithdrawalDto,
  WithdrawalOptionsQueryDto,
} from './dto/withdrawals.dto';
import { WithdrawalsService } from './withdrawals.service';

@ApiTags('withdrawals')
@ApiBearerAuth()
@Controller('v1/withdrawals')
export class WithdrawalsController {
  constructor(private readonly withdrawalsService: WithdrawalsService) {}

  @Get('options')
  @ApiOperation({
    summary: 'Tiers (with payout amount), payout methods, balance and blockers for one currency',
  })
  options(@CurrentUser() user: AuthenticatedUser, @Query() query: WithdrawalOptionsQueryDto) {
    return this.withdrawalsService.getOptions(user.id, query.currency);
  }

  @Get()
  @ApiOperation({ summary: 'List my withdrawals' })
  list(@CurrentUser() user: AuthenticatedUser, @Query() pageMeta: BasePaginationParams) {
    return this.withdrawalsService.listByUser(user.id, pageMeta);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Withdrawal details with status timeline' })
  getOne(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.withdrawalsService.findByIdForUser(user.id, id);
  }

  @Post()
  @Idempotent()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Recommended; retries return the same withdrawal',
  })
  @ApiOperation({ summary: 'Request a withdrawal of the whole balance (or coins_amount): coins are LOCKED (not debited) until paid' })
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: RequestWithdrawalDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.withdrawalsService.requestWithdrawal(
      user.id,
      dto.method,
      dto.withdraw_all || dto.coins_amount == null ? null : dto.coins_amount,
      idempotencyKey,
    );
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOperation({ summary: 'Cancel a requested/under-review withdrawal and unlock coins' })
  cancel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelWithdrawalDto,
  ) {
    return this.withdrawalsService.cancelWithdrawal(user.id, id, dto.reason);
  }
}
