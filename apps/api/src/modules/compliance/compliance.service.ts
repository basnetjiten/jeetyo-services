import { Injectable } from '@nestjs/common';
import { AccountRepository } from '@app/data-access';

@Injectable()
export class ComplianceService {
  constructor(private readonly accounts: AccountRepository) {}

  /** Starts the 7-day grace period; the user can cancel until it ends. */
  requestDeletion(userId: string) {
    return this.accounts.requestDeletion(userId);
  }

  cancelDeletion(userId: string) {
    return this.accounts.cancelDeletion(userId);
  }

  /**
   * User-confirmed deletion. Only allowed once the grace period has passed (NOT_STARTED before),
   * otherwise the daily cron executes it automatically.
   */
  confirmDeletion(userId: string) {
    return this.accounts.executeDeletion(userId, userId, false);
  }

  /** Admin: delete now (e.g. legal request), skipping the grace period. */
  async forceDeletion(actorId: string, userId: string) {
    await this.accounts.requestDeletion(userId).catch(() => undefined); // already pending is fine
    return this.accounts.executeDeletion(userId, actorId, true);
  }

  exportData(userId: string) {
    return this.accounts.exportData(userId);
  }
}
