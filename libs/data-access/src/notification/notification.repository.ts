import { Injectable } from '@nestjs/common';
import { mapSupabaseError, SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';
import { PaginatedResult, paginationOptions } from '../repository/pagination.type';

export type NotificationType =
  | 'checkin_reminder'
  | 'streak_warning'
  | 'withdrawal_update'
  | 'new_offer'
  | 'mission_complete'
  | 'referral_join'
  | 'referral_commission'
  | 'system'
  | 'promo';

export type PushPlatform = 'android' | 'ios' | 'web';

export interface NotificationRecord {
  id: string;
  user_id: string;
  type: NotificationType;
  title_en: string;
  title_ne: string | null;
  body_en: string;
  body_ne: string | null;
  data: Record<string, unknown>;
  read: boolean;
  read_at: string | null;
  dedupe_key: string | null;
  sent_at: string | null;
  created_at: string;
}

export interface NotificationPreferencesRecord {
  user_id: string;
  checkin_reminder: boolean;
  streak_warning: boolean;
  withdrawal_update: boolean;
  new_offer: boolean;
  mission_complete: boolean;
  referral: boolean;
  promo: boolean;
  quiet_hours_start: string | null;
  quiet_hours_end: string | null;
  updated_at?: string;
}

export interface PushTokenRecord {
  id: string;
  user_id: string;
  platform: PushPlatform;
  token: string;
  device_id_hash: string | null;
  active: boolean;
  last_seen: string;
  created_at: string;
}

export interface PushQueueItem {
  queue_id: string;
  notification_id: string;
  user_id: string;
  attempts: number;
  title: string;
  body: string;
  data: Record<string, unknown>;
  type: NotificationType;
  tokens: string[];
}

/** Defaults mirror the notification_preferences column defaults (and queue_notification). */
export const DEFAULT_NOTIFICATION_PREFERENCES: Omit<NotificationPreferencesRecord, 'user_id'> = {
  checkin_reminder: true,
  streak_warning: true,
  withdrawal_update: true,
  new_offer: true,
  mission_complete: true,
  referral: true,
  promo: true,
  quiet_hours_start: '22:00:00',
  quiet_hours_end: '07:00:00',
};

@Injectable()
export class NotificationsRepository extends BaseRepo<NotificationRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'notifications', { softDelete: false, primaryKey: 'id' });
  }

  listForUser(
    userId: string,
    pageMeta: paginationOptions,
    unreadOnly = false,
  ): Promise<PaginatedResult<NotificationRecord>> {
    return this.findWithPaginate(
      unreadOnly ? { user_id: userId, read: false } : { user_id: userId },
      { ...pageMeta, orderBy: 'created_at', order: 'desc' },
    );
  }

  unreadCount(userId: string): Promise<number> {
    return this.total({ user_id: userId, read: false });
  }

  markRead(userId: string, notificationId: string): Promise<NotificationRecord | null> {
    return this.updateOne(
      { id: notificationId, user_id: userId },
      { read: true, read_at: new Date().toISOString() },
    );
  }

  async markAllRead(userId: string): Promise<number> {
    const rows = await this.updateMany(
      { user_id: userId, read: false },
      { read: true, read_at: new Date().toISOString() },
    );
    return rows.length;
  }

  // ── Preferences ─────────────────────────────────────────────────────────────
  async getPreferences(userId: string): Promise<NotificationPreferencesRecord> {
    const { data, error } = await this.supabase.admin
      .from('notification_preferences')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw mapSupabaseError(error);
    return (
      (data as NotificationPreferencesRecord) ?? {
        user_id: userId,
        ...DEFAULT_NOTIFICATION_PREFERENCES,
      }
    );
  }

  async upsertPreferences(
    userId: string,
    patch: Partial<Omit<NotificationPreferencesRecord, 'user_id'>>,
  ): Promise<NotificationPreferencesRecord> {
    const current = await this.getPreferences(userId);
    const { data, error } = await this.supabase.admin
      .from('notification_preferences')
      .upsert(
        { ...current, ...patch, user_id: userId, updated_at: new Date().toISOString() },
        { onConflict: 'user_id' },
      )
      .select('*')
      .single();
    if (error) throw mapSupabaseError(error);
    return data as NotificationPreferencesRecord;
  }

  // ── Push tokens ─────────────────────────────────────────────────────────────
  /** Token is globally unique: re-registering on another account moves it to that account. */
  async registerPushToken(params: {
    userId: string;
    token: string;
    platform: PushPlatform;
    deviceIdHash?: string;
  }): Promise<PushTokenRecord> {
    const now = new Date().toISOString();
    const { data, error } = await this.supabase.admin
      .from('push_tokens')
      .upsert(
        {
          user_id: params.userId,
          token: params.token,
          platform: params.platform,
          device_id_hash: params.deviceIdHash ?? null,
          active: true,
          last_seen: now,
        },
        { onConflict: 'token' },
      )
      .select('*')
      .single();
    if (error) throw mapSupabaseError(error);
    return data as PushTokenRecord;
  }

  async unregisterPushToken(userId: string, token: string): Promise<void> {
    const { error } = await this.supabase.admin
      .from('push_tokens')
      .update({ active: false })
      .eq('user_id', userId)
      .eq('token', token);
    if (error) throw mapSupabaseError(error);
  }

  // ── Bulk / scheduled (cron + admin) ─────────────────────────────────────────
  sendCheckinReminders(): Promise<number> {
    return this.callRpc<number>('rpc_send_checkin_reminders');
  }

  sendStreakWarnings(): Promise<number> {
    return this.callRpc<number>('rpc_send_streak_warnings');
  }

  broadcast(params: {
    type: Extract<NotificationType, 'new_offer' | 'promo' | 'system'>;
    titleEn: string;
    bodyEn: string;
    titleNe?: string;
    bodyNe?: string;
    data?: Record<string, unknown>;
    broadcastKey?: string;
  }): Promise<number> {
    return this.callRpc<number>('rpc_broadcast_notification', {
      p_type: params.type,
      p_title_en: params.titleEn,
      p_body_en: params.bodyEn,
      p_title_ne: params.titleNe ?? null,
      p_body_ne: params.bodyNe ?? null,
      p_data: params.data ?? {},
      p_broadcast_key: params.broadcastKey ?? null,
    });
  }

  // ── Push queue worker ───────────────────────────────────────────────────────
  async claimPushBatch(limit = 100, leaseSeconds = 300): Promise<PushQueueItem[]> {
    const rows = await this.callRpc<PushQueueItem[]>('rpc_claim_push_batch', {
      p_limit: limit,
      p_lease_seconds: leaseSeconds,
    });
    return rows || [];
  }

  completePush(params: {
    queueId: string;
    status: 'sent' | 'failed' | 'skipped';
    error?: string;
    invalidTokens?: string[];
  }): Promise<void> {
    return this.callRpc<void>('rpc_complete_push', {
      p_queue_id: params.queueId,
      p_status: params.status,
      p_error: params.error ?? null,
      p_invalid_tokens: params.invalidTokens?.length ? params.invalidTokens : null,
    });
  }
}
