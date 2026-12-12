import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  ArcadeRepository,
  GamesRepository,
  LeaderboardRepository,
  NotificationsRepository,
} from '@app/data-access';
import { SupabaseService } from '@app/supabase';
import { OpsService } from './ops.service';
import { PushDispatcherService } from './push-dispatcher.service';

const NPT = 'Asia/Kathmandu';

@Injectable()
export class JobsService {
  private readonly logger = new Logger(JobsService.name);

  constructor(
    private readonly supabase: SupabaseService,
    private readonly notificationsRepo: NotificationsRepository,
    private readonly pushDispatcher: PushDispatcherService,
    private readonly gamesRepo: GamesRepository,
    private readonly leaderboardRepo: LeaderboardRepository,
    private readonly opsService: OpsService,
    private readonly arcadeRepo: ArcadeRepository,
  ) {}

  /** Purges expired HTTP idempotency keys once per hour. */
  @Cron(CronExpression.EVERY_HOUR)
  async cleanupExpiredIdempotencyKeys() {
    const { error } = await this.supabase.admin
      .from('idempotency_keys')
      .delete()
      .lt('expires_at', new Date().toISOString());

    if (error) {
      this.logger.warn(`Failed cleaning expired idempotency_keys: ${error.message}`);
    } else {
      this.logger.log('Cleaned expired idempotency_keys');
    }
  }

  /**
   * Sprint 3 + 7: 00:00 NPT — expire ended missions, reset daily missions (spin, video,
   * playtime_minutes, play_games) and close stale game sessions. PlayTime/game/video
   * daily caps are keyed by NPT date, so they roll over without a data reset.
   */
  @Cron('0 0 * * *', { name: 'daily-engagement-maintenance', timeZone: NPT })
  async dailyEngagementMaintenance() {
    await this.run('daily-engagement-maintenance', async () => {
      await this.supabase.callRpc('expire_old_missions_and_reset_daily', {});
      return 'done';
    });
  }

  /**
   * Arcade, every minute: refund Tic-Tac-Toe matches nobody joined within
   * ttt_rules.waiting_minutes, settle missed turn deadlines (the idle player loses) and close
   * Three Cups games idle for 30 min (banked rounds are paid, open picks are lost).
   */
  @Cron('* * * * *', { name: 'arcade-expire' })
  async arcadeExpire() {
    await this.run('arcade-expire', async () => {
      const res = await this.arcadeRepo.expire();
      return `ttt cancelled ${res?.ttt_cancelled ?? 0}, timeouts ${res?.ttt_timeouts ?? 0}, cups closed ${res?.cups_closed ?? 0}`;
    });
  }

  /** Sprint 7: hourly — abandon game sessions left open past game_rules.session_expiry_minutes. */
  @Cron('15 * * * *', { name: 'expire-stale-sessions' })
  async expireStaleSessions() {
    await this.run('expire-stale-sessions', async () => {
      const res = await this.gamesRepo.expireStaleSessions();
      return `${res?.expired_game_sessions ?? 0} game sessions expired`;
    });
  }

  /**
   * Sprint 8: hourly — refresh leaderboard scores/ranks, then roll over. The rollover also runs
   * here so a missed midnight run self-heals within the hour.
   */
  @Cron('5 * * * *', { name: 'leaderboard-hourly', timeZone: NPT })
  async leaderboardHourly() {
    await this.run('leaderboard-hourly', async () => {
      const rc = await this.leaderboardRepo.recalculate();
      const ro = await this.leaderboardRepo.rollover();
      return `${rc?.boards ?? 0} boards recalculated; closed ${ro?.closed ?? 0}, opened ${ro?.created ?? 0}`;
    });
  }

  /**
   * Sprint 8: 00:00 NPT — close the daily board (Mondays: also weekly; the 1st: also monthly),
   * pay prizes via the ledger (idempotent: claimed flag + per-board idempotency key) and open
   * the next boards from app_config.leaderboard_templates.
   */
  @Cron('0 0 * * *', { name: 'leaderboard-rollover', timeZone: NPT })
  async leaderboardRollover() {
    await this.run('leaderboard-rollover', async () => {
      const ro = await this.leaderboardRepo.rollover();
      return `closed ${ro?.closed ?? 0}, opened ${ro?.created ?? 0}, paid ${ro?.coins_paid ?? 0} coins`;
    });
  }

  /** Sprint 9: every 5 min — replay failed postbacks from the dead-letter queue (backoff in SQL). */
  @Cron('*/5 * * * *', { name: 'postback-dlq-replay' })
  async replayDeadLetters() {
    await this.run('postback-dlq-replay', async () => {
      const r = await this.opsService.replayDeadLetters();
      return `${r.replayed} replayed, ${r.resolved} resolved`;
    });
  }

  /** Sprint 9: hourly — ops alerts (postback failure rate, withdrawal queue, fraud flags, emission vs revenue). */
  @Cron('10 * * * *', { name: 'ops-alerts' })
  async opsAlerts() {
    await this.run('ops-alerts', async () => {
      const triggered = await this.opsService.evaluateAlerts();
      return triggered.length
        ? `${triggered.length} triggered: ${triggered.map((a) => a.key).join(', ')}`
        : 'all clear';
    });
  }

  /** Sprint 9: 03:00 NPT — retention (edge_function_logs 90 d, stale rate limits, old dead letters). */
  @Cron('0 3 * * *', { name: 'data-retention', timeZone: NPT })
  async dataRetention() {
    await this.run('data-retention', async () =>
      JSON.stringify(await this.opsService.purgeExpiredData()),
    );
  }

  /** Sprint 9: 02:00 NPT — execute account deletions whose 7-day grace period has ended. */
  @Cron('0 2 * * *', { name: 'account-deletions', timeZone: NPT })
  async accountDeletions() {
    await this.run('account-deletions', async () => {
      const r = await this.opsService.processDueDeletions();
      return `${r.deleted} deleted, ${r.failed} postponed`;
    });
  }

  /** Sprint 5: 18:00 NPT — remind users who haven't checked in today. */
  @Cron('0 18 * * *', { name: 'checkin-reminder', timeZone: NPT })
  async checkinReminders() {
    await this.run('checkin-reminder', async () => {
      const n = await this.notificationsRepo.sendCheckinReminders();
      return `${n} queued`;
    });
  }

  /** Sprint 5: 20:00 NPT — warn users with streak >= 3 who haven't checked in today. */
  @Cron('0 20 * * *', { name: 'streak-warning', timeZone: NPT })
  async streakWarnings() {
    await this.run('streak-warning', async () => {
      const n = await this.notificationsRepo.sendStreakWarnings();
      return `${n} queued`;
    });
  }

  /** Sprint 5: deliver due push notifications (quiet-hour deferrals included). */
  @Cron(CronExpression.EVERY_MINUTE, { name: 'push-dispatch' })
  async dispatchPush() {
    try {
      await this.pushDispatcher.dispatchDue();
    } catch (err: any) {
      this.logger.error(`push-dispatch failed: ${err?.message || err}`);
    }
  }

  private async run(job: string, fn: () => Promise<string>) {
    try {
      const result = await fn();
      this.logger.log(`${job}: ${result}`);
    } catch (err: any) {
      this.logger.error(`${job} failed: ${err?.message || err}`);
    }
  }
}
