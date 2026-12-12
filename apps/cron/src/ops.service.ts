import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AccountRepository, DeadLetter, OpsAlert, OpsRepository } from '@app/data-access';

export const DLQ_REPLAY_HEADER = 'x-jeetyo-dlq-replay';

/** Reliability + monitoring jobs (DLQ replay, alerts, retention, scheduled account deletion). */
@Injectable()
export class OpsService {
  private readonly logger = new Logger(OpsService.name);

  constructor(
    private readonly ops: OpsRepository,
    private readonly accounts: AccountRepository,
    private readonly config: ConfigService,
  ) {}

  /**
   * Re-sends parked postbacks to their Edge Function with the service-role token + replay
   * header. Business outcomes (credited, duplicate, rejected) resolve the letter; only
   * INTERNAL_ERROR / network failures back off and retry (max 6 attempts).
   */
  async replayDeadLetters(limit = 20): Promise<{ replayed: number; resolved: number }> {
    const letters = await this.ops.claimDeadLetters(limit);
    let resolved = 0;
    for (const letter of letters || []) {
      const outcome = await this.replayOne(letter);
      await this.ops.completeDeadLetter(
        letter.id,
        outcome.success,
        outcome.response,
        outcome.error,
      );
      if (outcome.success) resolved++;
    }
    return { replayed: letters?.length ?? 0, resolved };
  }

  async replayOne(
    letter: DeadLetter,
  ): Promise<{ success: boolean; response?: unknown; error?: string }> {
    const base = this.config.getOrThrow<string>('SUPABASE_URL').replace(/\/$/, '');
    const key = this.config.getOrThrow<string>('SUPABASE_SERVICE_ROLE_KEY');
    const path = letter.path.startsWith('/') ? letter.path : `/${letter.path}`;
    try {
      const res = await fetch(`${base}/functions/v1${path}${letter.query || ''}`, {
        method: letter.method,
        headers: {
          ...(letter.headers || {}),
          authorization: `Bearer ${key}`,
          apikey: key,
          [DLQ_REPLAY_HEADER]: letter.id,
        },
        body: letter.method === 'POST' ? (letter.body ?? undefined) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
      const json: any = await res.json().catch(() => ({}));
      const internal = !res.ok || json?.code === 'INTERNAL_ERROR';
      return internal
        ? { success: false, response: json, error: json?.message || `HTTP ${res.status}` }
        : { success: true, response: json };
    } catch (err: any) {
      return { success: false, error: String(err?.message || err) };
    }
  }

  /** Evaluates rpc_ops_alerts; posts triggered ones to ALERT_WEBHOOK_URL (Slack/Discord/BetterStack). */
  async evaluateAlerts(): Promise<OpsAlert[]> {
    const alerts = (await this.ops.alerts()) || [];
    const triggered = alerts.filter((a) => a.triggered);
    for (const a of triggered) {
      this.logger.warn(
        `ALERT ${a.key}: value=${a.value} threshold=${a.threshold} ${JSON.stringify(a.detail ?? {})}`,
      );
    }
    const webhook = this.config.get<string>('ALERT_WEBHOOK_URL');
    if (webhook && triggered.length) {
      const env = this.config.get<string>('APP_ENV') || 'unknown';
      const text =
        `:rotating_light: Jeetyo ${env}: ${triggered.length} alert(s)\n` +
        triggered.map((a) => `• ${a.key}: ${a.value} (threshold ${a.threshold})`).join('\n');
      await fetch(webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, content: text, alerts: triggered }),
        signal: AbortSignal.timeout(10_000),
      }).catch((err) => this.logger.error(`Alert webhook failed: ${err?.message || err}`));
    }
    return triggered;
  }

  purgeExpiredData() {
    return this.ops.purgeExpiredData();
  }

  /** Executes deletions whose 7-day grace period has passed. One failure never blocks the rest. */
  async processDueDeletions(limit = 100): Promise<{ deleted: number; failed: number }> {
    const due = (await this.accounts.dueForDeletion(limit)) || [];
    let deleted = 0;
    let failed = 0;
    for (const userId of due) {
      try {
        // The user requested it; record them as the actor (audit_logs.actor_id references users).
        await this.accounts.executeDeletion(userId, userId, false);
        deleted++;
      } catch (err: any) {
        failed++; // e.g. WITHDRAWAL_IN_PROGRESS — retried tomorrow
        this.logger.warn(`Deletion of ${userId} postponed: ${err?.message || err}`);
      }
    }
    return { deleted, failed };
  }
}
