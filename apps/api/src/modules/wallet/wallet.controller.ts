import { Controller, Get, MessageEvent, Param, ParseUUIDPipe, Query, Sse } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { from, interval, Observable } from 'rxjs';
import { startWith, switchMap } from 'rxjs/operators';
import { AuthenticatedUser, BasePaginationParams, CurrentUser, SkipEnvelope } from '@app/common';
import { WalletService } from './wallet.service';

@ApiTags('wallet')
@ApiBearerAuth()
@Controller('v1/wallet')
export class WalletController {
  constructor(private readonly walletService: WalletService) {}

  @Get()
  @ApiOperation({ summary: 'Get wallet balance and locked balance' })
  getWallet(@CurrentUser() user: AuthenticatedUser) {
    return this.walletService.getWalletSnapshot(user.id);
  }

  @Get('summary')
  @ApiOperation({ summary: 'Get today, weekly, and lifetime coin summary' })
  getSummary(@CurrentUser() user: AuthenticatedUser) {
    return this.walletService.getSummary(user.id);
  }

  @Get('transactions')
  @ApiOperation({ summary: 'List paginated append-only ledger transactions' })
  @ApiQuery({ name: 'source', required: false })
  @ApiQuery({ name: 'type', required: false })
  listTransactions(
    @CurrentUser() user: AuthenticatedUser,
    @Query() pageMeta: BasePaginationParams,
    @Query('source') source?: string,
    @Query('type') type?: string,
  ) {
    return this.walletService.getTransactions(user.id, pageMeta, { source, type });
  }

  @Get('transactions/:id')
  @ApiOperation({ summary: 'Get a single ledger entry by ID' })
  getTransaction(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.walletService.getTransactionById(user.id, id);
  }

  @Sse('stream')
  @SkipEnvelope()
  @ApiOperation({ summary: 'Server-Sent Events stream for live wallet balance updates' })
  streamWallet(@CurrentUser() user: AuthenticatedUser): Observable<MessageEvent> {
    return interval(5000).pipe(
      startWith(0),
      switchMap(() =>
        from(
          this.walletService.getWalletSnapshot(user.id).then((snapshot) => ({
            data: snapshot,
          })),
        ),
      ),
    );
  }
}
