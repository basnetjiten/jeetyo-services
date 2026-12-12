import { Injectable } from '@nestjs/common';
import { BasePaginationParams, coinsToNpr } from '@app/common';
import { WalletRepository } from '@app/data-access';

@Injectable()
export class WalletService {
  constructor(private readonly walletRepo: WalletRepository) {}

  async getWalletSnapshot(userId: string) {
    const wallet = await this.walletRepo.getWallet(userId);
    return {
      user_id: wallet.user_id,
      balance_coins: Number(wallet.balance_cached),
      locked_coins: Number(wallet.locked_balance),
      available_npr: coinsToNpr(Number(wallet.balance_cached)),
      lifetime_earned_coins: Number(wallet.lifetime_earned),
      lifetime_withdrawn_coins: Number(wallet.lifetime_withdrawn),
      updated_at: wallet.updated_at,
    };
  }

  getTransactions(
    userId: string,
    pageMeta: BasePaginationParams,
    filters: { source?: string; type?: string },
  ) {
    return this.walletRepo.listTransactions(
      userId,
      {
        limit: pageMeta.limit ?? 20,
        skip: pageMeta.skip ?? 0,
        orderBy: pageMeta.orderBy,
        order: pageMeta.order,
        searchText: pageMeta.searchText,
      },
      filters,
    );
  }

  getTransactionById(userId: string, txId: string) {
    return this.walletRepo.getTransactionById(userId, txId);
  }

  async getSummary(userId: string) {
    const summary = await this.walletRepo.getSummary(userId);
    return {
      ...summary,
      availableNpr: coinsToNpr(summary.balanceCoins),
    };
  }
}
