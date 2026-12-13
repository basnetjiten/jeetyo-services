import { Injectable } from '@nestjs/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { mapSupabaseError, SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';
import { Order } from '../repository/pagination.enum';
import { PaginatedResult, paginationOptions } from '../repository/pagination.type';

export type PlaytimeSource = 'growdeck' | 'spawntap' | 'custom';

/** Row of public.playtime_config (PK package_name). */
export interface PlaytimeConfigRecord {
  package_name: string;
  app_name: string;
  coins_per_minute: number;
  daily_cap_minutes: number;
  enabled: boolean;
  category: string | null;
  icon_url: string | null;
  store_url: string | null;
  source: PlaytimeSource;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface PlaytimeSessionRecord {
  id: string;
  user_id: string;
  package_name: string;
  app_name: string | null;
  minutes: number;
  credited_minutes: number;
  started_at: string;
  ended_at: string;
  play_date: string;
  source: PlaytimeSource;
  validated: boolean;
  coins_credited: number;
  interaction_count: number | null;
  idle_minutes: number | null;
  device_id_hash: string | null;
  fraud_flags: string[];
  created_at: string;
}

export interface PlaytimeSyncSessionInput {
  package_name: string;
  minutes: number;
  started_at: string;
  ended_at: string;
  interaction_count?: number;
  idle_minutes?: number;
}

export interface PlaytimeSyncDevice {
  device_id_hash?: string;
  platform?: string;
  is_emulator?: boolean;
  is_rooted?: boolean;
}

export interface PlaytimeSummary {
  play_date: string;
  total_minutes_today: number;
  coins_today: number;
  daily_limit_minutes: number;
  apps: Array<{
    package_name: string;
    app_name: string;
    category: string | null;
    icon_url: string | null;
    store_url: string | null;
    coins_per_minute: number;
    daily_cap_minutes: number;
    minutes_today: number;
    remaining_minutes: number;
  }>;
}

const SESSION_PUBLIC_COLUMNS =
  'id, package_name, app_name, minutes, credited_minutes, started_at, ended_at, play_date, source, validated, coins_credited, fraud_flags, created_at';

@Injectable()
export class PlaytimeRepository extends BaseRepo<PlaytimeConfigRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'playtime_config', { softDelete: false, primaryKey: 'package_name' });
  }

  // ── Config (CMS) ────────────────────────────────────────────────────────────
  listConfig(
    pageMeta: paginationOptions,
    filters: { enabled?: boolean; category?: string } = {},
  ): Promise<PaginatedResult<PlaytimeConfigRecord>> {
    return this.findWithPaginate(
      { enabled: filters.enabled, category: filters.category },
      {
        ...pageMeta,
        orderBy:
          pageMeta.orderBy === 'created_at' || !pageMeta.orderBy ? 'sort_order' : pageMeta.orderBy,
        order: pageMeta.order || Order.ASC,
      },
      '*',
      ['package_name', 'app_name'],
    );
  }

  async createConfig(row: Partial<PlaytimeConfigRecord>): Promise<PlaytimeConfigRecord> {
    const { data, error } = await this.table().insert(row).select('*').single();
    if (error) {
      if (error.code === '23505') {
        throw new AppException(ErrorCode.VALIDATION_ERROR, 'Package is already configured.');
      }
      throw mapSupabaseError(error);
    }
    return data as PlaytimeConfigRecord;
  }

  async updateConfig(
    packageName: string,
    patch: Partial<PlaytimeConfigRecord>,
  ): Promise<PlaytimeConfigRecord> {
    const row = await this.updateOne(
      { package_name: packageName },
      { ...patch, updated_at: new Date().toISOString() },
    );
    if (!row) throw new AppException(ErrorCode.NOT_FOUND, 'PlayTime package not found.');
    return row;
  }

  // ── User ────────────────────────────────────────────────────────────────────
  /**
   * Uploads Android PlayTime sessions (30 syncs/hour). rpc_playtime_sync is
   * authoritative: it validates every session and credits coins.
   */
  async sync(
    userId: string,
    input: { source: PlaytimeSource; sessions: PlaytimeSyncSessionInput[]; device: PlaytimeSyncDevice },
  ): Promise<Record<string, unknown>> {
    const limit = await this.callRpc<{ allowed?: boolean }>('rpc_check_rate_limit', {
      p_user_id: userId,
      p_action: 'playtime_sync_hourly',
      p_window_seconds: 3600,
      p_max_count: 30,
    });
    if (!limit?.allowed) {
      throw new AppException(ErrorCode.RATE_LIMITED, 'Too many PlayTime syncs. Try again later.');
    }
    return this.callRpc('rpc_playtime_sync', {
      p_user_id: userId,
      p_sessions: input.sessions,
      p_source: input.source,
      p_device: input.device,
    });
  }

  summary(userId: string): Promise<PlaytimeSummary> {
    return this.callRpc<PlaytimeSummary>('rpc_playtime_summary', { p_user_id: userId });
  }

  async listSessions(
    pageMeta: paginationOptions,
    filters: { userId?: string; validated?: boolean; packageName?: string },
    adminView = false,
  ): Promise<PaginatedResult<PlaytimeSessionRecord>> {
    const limit = Math.min(Math.max(Number(pageMeta.limit) || 20, 1), 100);
    const skip = Math.max(Number(pageMeta.skip) || 0, 0);
    let q = this.supabase.admin
      .from('playtime_sessions')
      .select(
        adminView
          ? '*, users!playtime_sessions_user_id_fkey(email, full_name, fraud_score)'
          : SESSION_PUBLIC_COLUMNS,
        {
          count: 'exact',
        },
      );
    if (filters.userId) q = q.eq('user_id', filters.userId);
    if (filters.validated !== undefined) q = q.eq('validated', filters.validated);
    if (filters.packageName) q = q.eq('package_name', filters.packageName);
    const { data, count, error } = await q
      .order('started_at', { ascending: false })
      .range(skip, skip + limit - 1);
    if (error) throw mapSupabaseError(error);
    const total = count ?? 0;
    return {
      data: (data || []) as unknown as PlaytimeSessionRecord[],
      pagination: { total, hasNextPage: total > skip + limit },
    };
  }
}
