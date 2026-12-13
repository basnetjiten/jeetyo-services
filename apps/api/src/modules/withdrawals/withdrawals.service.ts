import { Injectable } from '@nestjs/common';
import { BasePaginationParams } from '@app/common';
import {
  coinsToCurrency,
  KycRepository,
  METHOD_CURRENCY,
  methodsForCurrency,
  PayoutCurrency,
  WalletRepository,
  WITHDRAWAL_METHODS,
  WithdrawalMethod,
  WithdrawalRecord,
  WithdrawalsRepository,
} from '@app/data-access';

/**
 * User-facing view of a withdrawal. Fraud score/reasons, account hashes and the payout
 * snapshot (may contain an encrypted bank number) are never returned to the app.
 */
export function presentWithdrawal(w: WithdrawalRecord) {
  return {
    id: w.id,
    method: w.method,
    status: w.status,
    coins_amount: Number(w.coins_amount),
    npr_amount: Number(w.npr_amount),
    currency: w.currency ?? METHOD_CURRENCY[w.method] ?? 'NPR',
    payout_amount: Number(w.payout_amount ?? w.npr_amount),
    bonus_coins: Number(w.bonus_coins ?? 0),
    account_last4: w.account_last4,
    account_name: w.account_name,
    tx_reference: w.status === 'paid' ? w.tx_reference : null,
    rejection_reason: ['rejected', 'failed'].includes(w.status) ? w.rejection_reason : null,
    requested_at: w.requested_at ?? w.created_at,
    approved_at: w.approved_at,
    processing_at: w.processing_at,
    paid_at: w.paid_at,
    rejected_at: w.rejected_at,
    cancelled_at: w.cancelled_at,
    failed_at: w.failed_at,
    cancellable: ['requested', 'under_review'].includes(w.status),
  };
}

@Injectable()
export class WithdrawalsService {
  constructor(
    private readonly withdrawalsRepo: WithdrawalsRepository,
    private readonly walletRepo: WalletRepository,
    private readonly kycRepo: KycRepository,
  ) {}

  /**
   * Everything the withdraw screen needs, for one payout currency (the user's setting unless
   * [currency] is given): its methods, its tiers with the payout amount, and blockers.
   */
  async getOptions(userId: string, currency?: PayoutCurrency) {
    const [config, rates, preferred, wallet, kyc, open] = await Promise.all([
      this.withdrawalsRepo.getConfig(),
      this.withdrawalsRepo.getCoinRates(),
      this.withdrawalsRepo.getPayoutCurrency(userId),
      this.walletRepo.getWallet(userId),
      this.kycRepo.getProfile(userId),
      this.withdrawalsRepo.findOpenForUser(userId),
    ]);
    const cur = currency ?? preferred;
    const curMethods = methodsForCurrency(cur);
    const available = Number(wallet.balance_cached);
    const linked: Record<WithdrawalMethod, boolean> = {
      esewa: Boolean(kyc?.wallet_esewa_id),
      khalti: Boolean(kyc?.wallet_khalti_id),
      bank: Boolean(kyc?.bank_account_number_encrypted),
      paypal: Boolean(kyc?.paypal_email),
      upi: Boolean(kyc?.upi_id),
    };
    const level = kyc?.level ?? 'none';

    const blockers: string[] = [];
    if (!kyc?.phone_verified) blockers.push('PHONE_NOT_VERIFIED');
    if (!curMethods.some((m) => linked[m])) blockers.push('NO_PAYOUT_ACCOUNT');
    if (open) blockers.push('WITHDRAWAL_IN_PROGRESS');

    return {
      available_coins: available,
      locked_coins: Number(wallet.locked_balance),
      kyc_level: level,
      currency: cur,
      preferred_currency: preferred,
      coins_per_unit: rates[cur],
      rates,
      methods: curMethods,
      methods_available: linked,
      // Withdrawals take the whole balance; the smallest tier is the minimum.
      minimum_coins: minimumCoins(config.tiers, cur),
      withdraw_all_amount: coinsToCurrency(available, rates[cur]),
      tiers: config.tiers
        .filter((t) => (t.currency ?? 'NPR') === cur)
        .map((t) => ({
          coins: Number(t.coins),
          currency: cur,
          amount: coinsToCurrency(Number(t.coins), rates[cur]),
          npr: coinsToCurrency(Number(t.coins), rates.NPR),
          bonus_coins: Number(t.bonus_coins ?? 0),
          methods: (t.methods ?? curMethods).filter((m) => WITHDRAWAL_METHODS.includes(m)),
          affordable: available >= Number(t.coins),
        })),
      open_withdrawal: open ? presentWithdrawal(open) : null,
      eligible: blockers.length === 0,
      blockers,
    };
  }

  async listByUser(userId: string, pageMeta: BasePaginationParams) {
    const page = await this.withdrawalsRepo.listByUser(userId, {
      limit: pageMeta.limit ?? 20,
      skip: pageMeta.skip ?? 0,
      orderBy: pageMeta.orderBy,
      order: pageMeta.order,
    });
    return { data: page.data.map(presentWithdrawal), pagination: page.pagination };
  }

  async findByIdForUser(userId: string, id: string) {
    const w = await this.withdrawalsRepo.findByIdForUser(userId, id);
    const events = await this.withdrawalsRepo.listEvents(id);
    return {
      ...presentWithdrawal(w),
      timeline: events.map((e) => ({ status: e.to_status, at: e.created_at })),
    };
  }

  async requestWithdrawal(
    userId: string,
    method: WithdrawalMethod,
    /** `null` = the whole available balance. */
    coins: number | null,
    idempotencyKey?: string,
  ) {
    const res = await this.withdrawalsRepo.request({ userId, method, coins, idempotencyKey });
    return {
      withdrawal: presentWithdrawal(res.withdrawal),
      wallet: {
        available_coins: Number(res.wallet.balance_cached),
        locked_coins: Number(res.wallet.locked_balance),
      },
      replayed: Boolean(res.replayed),
    };
  }

  async cancelWithdrawal(userId: string, withdrawalId: string, reason?: string) {
    await this.withdrawalsRepo.findByIdForUser(userId, withdrawalId); // 404 for others' ids
    const res = await this.withdrawalsRepo.transition({
      withdrawalId,
      action: 'cancel',
      actorId: userId,
      reason,
    });
    return {
      withdrawal: presentWithdrawal(res.withdrawal),
      wallet: {
        available_coins: Number(res.wallet.balance_cached),
        locked_coins: Number(res.wallet.locked_balance),
      },
    };
  }
}

/** Smallest tier of [currency] (the minimum withdrawal); 0 when none is configured. */
export function minimumCoins(tiers: { coins: number | string; currency?: string }[], currency: string): number {
  const amounts = tiers.filter((t) => (t.currency ?? 'NPR') === currency).map((t) => Number(t.coins));
  return amounts.length ? Math.min(...amounts) : 0;
}
