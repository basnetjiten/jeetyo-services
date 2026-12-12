import { Injectable } from '@nestjs/common';
import { FieldCryptoService } from '@app/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import {
  FraudRepository,
  FraudSeverity,
  PayoutBatchItem,
  PayoutBatchRecord,
  WithdrawalMethod,
  WithdrawalsRepository,
} from '@app/data-access';
import { PAYOUT_CSV_HEADER, toCsv } from './payout-csv';
import { AdminWithdrawalAction } from './payouts.dto';

@Injectable()
export class AdminPayoutsService {
  constructor(
    private readonly withdrawalsRepo: WithdrawalsRepository,
    private readonly fraudRepo: FraudRepository,
    private readonly crypto: FieldCryptoService,
  ) {}

  // ── Withdrawals ─────────────────────────────────────────────────────────────
  async getWithdrawal(id: string) {
    const w = await this.withdrawalsRepo.findById(id);
    if (!w) throw new AppException(ErrorCode.NOT_FOUND, 'Withdrawal not found.');
    const [events, fraud] = await Promise.all([
      this.withdrawalsRepo.listEvents(id),
      this.fraudRepo.computeScore(w.user_id),
    ]);
    const { payout_account_snapshot: _snapshot, ...rest } = w;
    return { ...rest, events, current_fraud: fraud };
  }

  /** All admin transitions go through the SQL state machine (which re-checks the admin role). */
  transition(
    actorId: string,
    id: string,
    action: AdminWithdrawalAction,
    opts: { reason?: string; txReference?: string; notes?: string } = {},
  ) {
    return this.withdrawalsRepo.transition({
      withdrawalId: id,
      action,
      actorId,
      reason: opts.reason,
      txRef: opts.txReference,
      notes: opts.notes,
    });
  }

  // ── Payout batches ──────────────────────────────────────────────────────────
  async createBatch(actorId: string, method: WithdrawalMethod, limit?: number) {
    const { batch, items } = await this.withdrawalsRepo.createBatch({ method, actorId, limit });
    return { batch, csv: this.toCsv(items), filename: this.filename(batch) };
  }

  async getBatchCsv(batchId: string) {
    const { batch, items } = await this.withdrawalsRepo.getBatch(batchId);
    return { batch, csv: this.toCsv(items), filename: this.filename(batch) };
  }

  listBatches(pageMeta: { limit?: number; skip?: number }) {
    return this.withdrawalsRepo.listBatches({
      limit: pageMeta.limit ?? 20,
      skip: pageMeta.skip ?? 0,
    });
  }

  markBatchPaid(actorId: string, batchId: string, txReference: string) {
    return this.withdrawalsRepo.markBatchPaid({ batchId, actorId, txRef: txReference });
  }

  private toCsv(items: PayoutBatchItem[]): string {
    return toCsv(
      PAYOUT_CSV_HEADER,
      items.map((i) => [
        i.withdrawal_id,
        i.user_email,
        i.method,
        // bank numbers are decrypted only here, for the admin's payout file
        i.method === 'bank' && i.account_number_encrypted
          ? this.crypto.decrypt(i.account_number_encrypted)
          : i.account_id,
        i.account_name,
        i.bank_name,
        Number(i.amount_npr).toFixed(2),
        i.currency ?? 'NPR',
        Number(i.amount ?? i.amount_npr).toFixed(2),
      ]),
    );
  }

  private filename(batch: PayoutBatchRecord) {
    return `payout-${batch.method}-${batch.created_at.slice(0, 10)}-${batch.id.slice(0, 8)}.csv`;
  }

  // ── Fraud ───────────────────────────────────────────────────────────────────
  listFraudFlags(
    pageMeta: { limit?: number; skip?: number },
    resolved = false,
    severity?: FraudSeverity,
  ) {
    return this.fraudRepo.listFlags(
      { limit: pageMeta.limit ?? 20, skip: pageMeta.skip ?? 0 },
      { resolved, severity },
    );
  }

  resolveFraudFlag(actorId: string, flagId: string) {
    return this.fraudRepo.resolve(flagId, actorId);
  }

  computeFraudScore(userId: string) {
    return this.fraudRepo.computeScore(userId);
  }
}
