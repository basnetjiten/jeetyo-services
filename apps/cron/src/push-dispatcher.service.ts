import { Injectable, Logger } from '@nestjs/common';
import { FcmService } from '@app/fcm';
import { NotificationsRepository, PushQueueItem } from '@app/data-access';

export interface DispatchSummary {
  claimed: number;
  sent: number;
  failed: number;
  skipped: number;
}

/**
 * Drains notification_queue push rows via FCM.
 * Rows are leased by rpc_claim_push_batch (FOR UPDATE SKIP LOCKED), so overlapping
 * runs or multiple cron instances never double-send.
 */
@Injectable()
export class PushDispatcherService {
  private readonly logger = new Logger(PushDispatcherService.name);
  private running = false;

  constructor(
    private readonly notificationsRepo: NotificationsRepository,
    private readonly fcm: FcmService,
  ) {}

  async dispatchDue(batchSize = 100): Promise<DispatchSummary> {
    const summary: DispatchSummary = { claimed: 0, sent: 0, failed: 0, skipped: 0 };
    if (this.running) return summary; // previous tick still draining
    this.running = true;
    try {
      const items = await this.notificationsRepo.claimPushBatch(batchSize);
      summary.claimed = items.length;
      for (const item of items) {
        const outcome = await this.deliver(item);
        summary[outcome] += 1;
      }
      if (items.length) {
        this.logger.log(
          `Push batch: ${summary.sent} sent, ${summary.failed} failed, ${summary.skipped} skipped`,
        );
      }
      return summary;
    } finally {
      this.running = false;
    }
  }

  private async deliver(item: PushQueueItem): Promise<'sent' | 'failed' | 'skipped'> {
    if (!item.tokens?.length) {
      await this.notificationsRepo.completePush({
        queueId: item.queue_id,
        status: 'skipped',
        error: 'NO_ACTIVE_TOKENS',
      });
      return 'skipped';
    }
    if (!this.fcm.isEnabled()) {
      await this.notificationsRepo.completePush({
        queueId: item.queue_id,
        status: 'skipped',
        error: 'PUSH_NOT_CONFIGURED',
      });
      return 'skipped';
    }

    const result = await this.fcm.sendPushNotifications(item.tokens, {
      title: item.title,
      body: item.body,
      data: item.data,
    });

    if (result.successCount > 0) {
      await this.notificationsRepo.completePush({
        queueId: item.queue_id,
        status: 'sent',
        invalidTokens: result.invalidTokens,
      });
      return 'sent';
    }

    // Every token was permanently invalid → nothing left to retry
    const allInvalid =
      result.invalidTokens.length > 0 && result.invalidTokens.length >= item.tokens.length;
    await this.notificationsRepo.completePush({
      queueId: item.queue_id,
      status: allInvalid ? 'skipped' : 'failed',
      error: result.error ?? (allInvalid ? 'ALL_TOKENS_INVALID' : 'FCM_SEND_FAILED'),
      invalidTokens: result.invalidTokens,
    });
    return allInvalid ? 'skipped' : 'failed';
  }
}
