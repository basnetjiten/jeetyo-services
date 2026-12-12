import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProduces, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { Audited, AuthenticatedUser, BasePaginationParams, CurrentUser, Roles } from '@app/common';
import { ReviewKycDto } from '../../kyc/dto/kyc.dto';
import { KycService } from '../../kyc/kyc.service';
import { MarkPaidWithdrawalDto, RejectWithdrawalDto } from '../dto/admin.dto';
import { AdminPayoutsService } from './admin-payouts.service';
import {
  CreatePayoutBatchDto,
  ListFraudFlagsQueryDto,
  MarkBatchPaidDto,
  WithdrawalActionDto,
} from './payouts.dto';

/** Withdrawals, payout batches, fraud flags and KYC review. Every mutation is audited. */
@ApiTags('admin')
@ApiBearerAuth()
@Roles('admin', 'super_admin')
@Controller('v1/admin')
export class AdminPayoutsController {
  constructor(
    private readonly payouts: AdminPayoutsService,
    private readonly kyc: KycService,
  ) {}

  // ── Withdrawals ─────────────────────────────────────────────────────────────
  @Get('withdrawals/:id')
  @ApiOperation({ summary: 'Withdrawal with event history and current fraud score' })
  getWithdrawal(@Param('id', ParseUUIDPipe) id: string) {
    return this.payouts.getWithdrawal(id);
  }

  @Post('withdrawals/:id/action')
  @HttpCode(HttpStatus.OK)
  @Audited('withdrawal.transition', 'withdrawal')
  @ApiOperation({
    summary: 'State machine: approve | reject | review | process | mark_paid | mark_failed',
  })
  action(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: WithdrawalActionDto,
  ) {
    return this.payouts.transition(actor.id, id, dto.action, {
      reason: dto.reason,
      txReference: dto.tx_reference,
      notes: dto.notes,
    });
  }

  @Post('withdrawals/:id/approve')
  @HttpCode(HttpStatus.OK)
  @Audited('withdrawal.approve', 'withdrawal')
  @ApiOperation({ summary: 'Approve (requested/under_review → approved)' })
  approve(@CurrentUser() actor: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.payouts.transition(actor.id, id, 'approve');
  }

  @Post('withdrawals/:id/reject')
  @HttpCode(HttpStatus.OK)
  @Audited('withdrawal.reject', 'withdrawal')
  @ApiOperation({ summary: 'Reject and unlock coins (reason required)' })
  reject(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectWithdrawalDto,
  ) {
    return this.payouts.transition(actor.id, id, 'reject', { reason: dto.reason });
  }

  @Post('withdrawals/:id/mark-paid')
  @HttpCode(HttpStatus.OK)
  @Audited('withdrawal.mark_paid', 'withdrawal')
  @ApiOperation({
    summary: 'Mark paid: settle locked coins, credit tier bonus (tx_reference required)',
  })
  markPaid(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MarkPaidWithdrawalDto,
  ) {
    return this.payouts.transition(actor.id, id, 'mark_paid', { txReference: dto.tx_reference });
  }

  // ── Payout batches (manual CSV payout; disbursement APIs stubbed) ───────────
  @Post('payout-batches')
  @HttpCode(HttpStatus.CREATED)
  @Audited('payout_batch.create', 'payout_batch')
  @ApiOperation({ summary: 'Export approved withdrawals of a method → processing; returns CSV' })
  createBatch(@CurrentUser() actor: AuthenticatedUser, @Body() dto: CreatePayoutBatchDto) {
    return this.payouts.createBatch(actor.id, dto.method, dto.limit);
  }

  @Get('payout-batches')
  @ApiOperation({ summary: 'List payout batches' })
  listBatches(@Query() pageMeta: BasePaginationParams) {
    return this.payouts.listBatches(pageMeta);
  }

  @Get('payout-batches/:id/csv')
  @ApiProduces('text/csv')
  @Audited('payout_batch.download', 'payout_batch')
  @ApiOperation({ summary: 'Download a batch CSV again (contains decrypted bank numbers)' })
  async downloadBatch(@Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
    const { csv, filename } = await this.payouts.getBatchCsv(id);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(csv);
  }

  @Post('payout-batches/:id/mark-paid')
  @HttpCode(HttpStatus.OK)
  @Audited('payout_batch.mark_paid', 'payout_batch')
  @ApiOperation({ summary: 'Mark every processing withdrawal in the batch paid' })
  markBatchPaid(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MarkBatchPaidDto,
  ) {
    return this.payouts.markBatchPaid(actor.id, id, dto.tx_reference);
  }

  // ── Fraud ───────────────────────────────────────────────────────────────────
  @Get('fraud-flags')
  @ApiOperation({ summary: 'List fraud flags (open by default)' })
  listFraudFlags(@Query() pageMeta: BasePaginationParams, @Query() q: ListFraudFlagsQueryDto) {
    return this.payouts.listFraudFlags(pageMeta, q.resolved ?? false, q.severity);
  }

  @Post('fraud-flags/:id/resolve')
  @HttpCode(HttpStatus.OK)
  @Audited('fraud_flag.resolve', 'fraud_flag')
  @ApiOperation({ summary: 'Resolve a fraud flag' })
  resolveFraudFlag(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.payouts.resolveFraudFlag(actor.id, id);
  }

  @Get('users/:id/fraud-score')
  @ApiOperation({ summary: 'Compute fraud score v2 (score, severity, reasons, signals)' })
  fraudScore(@Param('id', ParseUUIDPipe) id: string) {
    return this.payouts.computeFraudScore(id);
  }

  // ── KYC review ──────────────────────────────────────────────────────────────
  @Get('kyc/queue')
  @ApiQuery({ name: 'status', required: false, enum: ['pending', 'verified', 'rejected'] })
  @ApiOperation({ summary: 'KYC review queue' })
  kycQueue(
    @Query() pageMeta: BasePaginationParams,
    @Query('status') status: 'pending' | 'verified' | 'rejected' = 'pending',
  ) {
    return this.kyc.listQueue(pageMeta, status);
  }

  @Get('kyc/:userId')
  @Audited('kyc.view', 'kyc_profile')
  @ApiOperation({
    summary: 'KYC detail: decrypted document number + 5-minute signed document URLs',
  })
  kycDetail(@Param('userId', ParseUUIDPipe) userId: string) {
    return this.kyc.getForAdmin(userId);
  }

  @Post('kyc/:userId/verify')
  @HttpCode(HttpStatus.OK)
  @Audited('kyc.verify', 'kyc_profile')
  @ApiOperation({ summary: 'Approve or reject KYC documents (reason required to reject)' })
  verifyKyc(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: ReviewKycDto,
  ) {
    return this.kyc.review(actor.id, userId, dto.approved, dto.reason);
  }
}
