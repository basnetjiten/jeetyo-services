import { MessageEvent } from '@nestjs/common';
import { defer, EMPTY, from, interval, Observable } from 'rxjs';
import { catchError, concatMap, startWith } from 'rxjs/operators';
import { Injectable } from '@nestjs/common';
import { BasePaginationParams } from '@app/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import {
  NotificationPreferencesRecord,
  NotificationRecord,
  NotificationsRepository,
  PushPlatform,
} from '@app/data-access';
import { UpdateNotificationPreferencesDto } from './dto/notification.dto';

export type Locale = 'en' | 'ne';

/** Notification as returned to mobile: title/body resolved to the user's locale. */
export function localizeNotification(n: NotificationRecord, locale: Locale) {
  const ne = locale === 'ne';
  return {
    id: n.id,
    type: n.type,
    title: (ne && n.title_ne) || n.title_en,
    body: (ne && n.body_ne) || n.body_en,
    title_en: n.title_en,
    title_ne: n.title_ne,
    body_en: n.body_en,
    body_ne: n.body_ne,
    data: n.data,
    read: n.read,
    read_at: n.read_at,
    created_at: n.created_at,
  };
}

const toHHmm = (t: string | null) => (t ? t.slice(0, 5) : null);

@Injectable()
export class NotificationsService {
  constructor(private readonly notificationsRepo: NotificationsRepository) {}

  async list(userId: string, locale: Locale, pageMeta: BasePaginationParams, unreadOnly = false) {
    const [page, unread] = await Promise.all([
      this.notificationsRepo.listForUser(
        userId,
        { limit: pageMeta.limit ?? 20, skip: pageMeta.skip ?? 0 },
        unreadOnly,
      ),
      this.notificationsRepo.unreadCount(userId),
    ]);
    return {
      data: page.data.map((n) => localizeNotification(n, locale)),
      pagination: page.pagination,
      unread_count: unread,
    };
  }

  /**
   * New notifications as SSE events (checked every [intervalMs]). The first
   * check only records what already exists; later checks emit what is newer.
   */
  stream(userId: string, locale: Locale, intervalMs = 5000): Observable<MessageEvent> {
    return defer(() => {
      const seen = new Set<string>();
      let primed = false;
      return interval(intervalMs).pipe(
        startWith(0),
        concatMap(() =>
          from(this.notificationsRepo.listForUser(userId, { limit: 20, skip: 0 }, false)).pipe(
            catchError(() => EMPTY),
          ),
        ),
        concatMap((page) => {
          const fresh = page.data.filter((n) => !seen.has(n.id)).reverse();
          fresh.forEach((n) => seen.add(n.id));
          const out = primed ? fresh.map((n) => ({ data: localizeNotification(n, locale) })) : [];
          primed = true;
          return from(out);
        }),
      );
    });
  }

  async markRead(userId: string, locale: Locale, notificationId: string) {
    const row = await this.notificationsRepo.markRead(userId, notificationId);
    if (!row) throw new AppException(ErrorCode.NOT_FOUND, 'Notification not found.');
    return localizeNotification(row, locale);
  }

  async markAllRead(userId: string) {
    return { updated: await this.notificationsRepo.markAllRead(userId) };
  }

  async registerPushToken(
    userId: string,
    dto: { token: string; platform: PushPlatform; device_id_hash?: string },
  ) {
    const row = await this.notificationsRepo.registerPushToken({
      userId,
      token: dto.token.trim(),
      platform: dto.platform,
      deviceIdHash: dto.device_id_hash,
    });
    return { id: row.id, platform: row.platform, active: row.active, last_seen: row.last_seen };
  }

  async unregisterPushToken(userId: string, token: string) {
    await this.notificationsRepo.unregisterPushToken(userId, token.trim());
    return { success: true };
  }

  async getPreferences(userId: string) {
    return this.present(await this.notificationsRepo.getPreferences(userId));
  }

  async updatePreferences(userId: string, dto: UpdateNotificationPreferencesDto) {
    const hasStart = dto.quiet_hours_start !== undefined;
    const hasEnd = dto.quiet_hours_end !== undefined;
    if (hasStart !== hasEnd) {
      throw new AppException(
        ErrorCode.VALIDATION_ERROR,
        'quiet_hours_start and quiet_hours_end must be updated together.',
      );
    }
    if (hasStart && (dto.quiet_hours_start === null) !== (dto.quiet_hours_end === null)) {
      throw new AppException(
        ErrorCode.VALIDATION_ERROR,
        'Set both quiet hours to null to disable them.',
      );
    }

    const patch: Partial<Omit<NotificationPreferencesRecord, 'user_id'>> = {};
    for (const key of [
      'checkin_reminder',
      'streak_warning',
      'withdrawal_update',
      'new_offer',
      'mission_complete',
      'referral',
      'promo',
    ] as const) {
      if (dto[key] !== undefined) patch[key] = dto[key];
    }
    if (hasStart) {
      patch.quiet_hours_start = dto.quiet_hours_start ?? null;
      patch.quiet_hours_end = dto.quiet_hours_end ?? null;
    }

    return this.present(await this.notificationsRepo.upsertPreferences(userId, patch));
  }

  private present(p: NotificationPreferencesRecord) {
    return {
      checkin_reminder: p.checkin_reminder,
      streak_warning: p.streak_warning,
      withdrawal_update: p.withdrawal_update,
      new_offer: p.new_offer,
      mission_complete: p.mission_complete,
      referral: p.referral,
      promo: p.promo,
      quiet_hours_start: toHHmm(p.quiet_hours_start),
      quiet_hours_end: toHHmm(p.quiet_hours_end),
      timezone: 'Asia/Kathmandu',
    };
  }
}
