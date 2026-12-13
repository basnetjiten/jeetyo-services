import { Injectable } from '@nestjs/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { mapSupabaseError, SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';
import { PaginatedResult, paginationOptions } from '../repository/pagination.type';

export type GameSessionStatus = 'active' | 'completed' | 'rejected' | 'expired';

export interface GameRecord {
  id: string;
  provider_id: string;
  external_game_id: string;
  title: string;
  thumbnail_url: string | null;
  game_url: string;
  category: string | null;
  coins_per_minute: number | null;
  active: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface GameSessionRecord {
  id: string;
  user_id: string;
  game_id: string;
  status: GameSessionStatus;
  started_at: string;
  ended_at: string | null;
  duration_seconds: number | null;
  coins_credited: number;
  ad_impressions: number;
  reject_reason: string | null;
  created_at: string;
}

export interface VideoSessionRecord {
  id: string;
  user_id: string;
  provider_id: string;
  external_session_id: string;
  videos_watched: number;
  minutes_watched: number;
  coins_credited: number;
  created_at: string;
}

/** In-app (classic) games: sessions only, not shown in the Fun Zone catalog. */
export const BUILTIN_GAME_PROVIDER = 'jeetyo';

const PUBLIC_GAME_COLUMNS =
  'id, provider_id, external_game_id, title, thumbnail_url, game_url, category, coins_per_minute, sort_order';

function page(pageMeta: paginationOptions) {
  const limit = Math.min(Math.max(Number(pageMeta.limit) || 20, 1), 100);
  const skip = Math.max(Number(pageMeta.skip) || 0, 0);
  return { limit, skip };
}

@Injectable()
export class GamesRepository extends BaseRepo<GameRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'game_catalog', { softDelete: false, primaryKey: 'id' });
  }

  /** Active catalog, sort_order then newest. `category` optional. */
  async listActive(
    pageMeta: paginationOptions,
    category?: string,
  ): Promise<PaginatedResult<GameRecord>> {
    const { limit, skip } = page(pageMeta);
    let q = this.supabase.admin
      .from('game_catalog')
      .select(PUBLIC_GAME_COLUMNS, { count: 'exact' })
      .eq('active', true)
      .neq('provider_id', BUILTIN_GAME_PROVIDER);
    if (category) q = q.eq('category', category);
    const search = pageMeta.searchText?.trim().replace(/[%_,]/g, '');
    if (search) q = q.ilike('title', `%${search}%`);
    const { data, count, error } = await q
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: false })
      .range(skip, skip + limit - 1);
    if (error) throw mapSupabaseError(error);
    const total = count ?? 0;
    return {
      data: (data || []) as unknown as GameRecord[],
      pagination: { total, hasNextPage: total > skip + limit },
    };
  }

  /** The in-app classic games (crossword, sudoku, …) with their catalog ids for game-session-start. */
  async listBuiltin(): Promise<Pick<GameRecord, 'id' | 'external_game_id' | 'title' | 'coins_per_minute'>[]> {
    const { data, error } = await this.supabase.admin
      .from('game_catalog')
      .select('id, external_game_id, title, coins_per_minute')
      .eq('provider_id', BUILTIN_GAME_PROVIDER)
      .eq('active', true)
      .order('sort_order', { ascending: true });
    if (error) throw mapSupabaseError(error);
    return (data || []) as Pick<GameRecord, 'id' | 'external_game_id' | 'title' | 'coins_per_minute'>[];
  }

  // ── CMS ─────────────────────────────────────────────────────────────────────
  listAll(pageMeta: paginationOptions, active?: boolean): Promise<PaginatedResult<GameRecord>> {
    return this.findWithPaginate(
      { active },
      { ...pageMeta, orderBy: pageMeta.orderBy || 'sort_order', order: pageMeta.order || 'asc' },
      '*',
      ['title', 'external_game_id'],
    );
  }

  async createGame(row: Partial<GameRecord>): Promise<GameRecord> {
    const { data, error } = await this.table().insert(row).select('*').single();
    if (error) {
      if (error.code === '23505') {
        throw new AppException(
          ErrorCode.VALIDATION_ERROR,
          'Game already exists for this provider.',
        );
      }
      throw mapSupabaseError(error);
    }
    return data as GameRecord;
  }

  async updateGame(id: string, patch: Partial<GameRecord>): Promise<GameRecord> {
    const row = await this.updateById(id, { ...patch, updated_at: new Date().toISOString() });
    if (!row) throw new AppException(ErrorCode.NOT_FOUND, 'Game not found.');
    return row;
  }

  // ── History ─────────────────────────────────────────────────────────────────
  async listGameSessions(
    userId: string,
    pageMeta: paginationOptions,
  ): Promise<PaginatedResult<GameSessionRecord & { game_catalog?: Partial<GameRecord> }>> {
    const { limit, skip } = page(pageMeta);
    const { data, count, error } = await this.supabase.admin
      .from('game_sessions')
      .select(
        'id, game_id, status, started_at, ended_at, duration_seconds, coins_credited, ad_impressions, reject_reason, created_at, game_catalog(title, thumbnail_url)',
        { count: 'exact' },
      )
      .eq('user_id', userId)
      .order('started_at', { ascending: false })
      .range(skip, skip + limit - 1);
    if (error) throw mapSupabaseError(error);
    const total = count ?? 0;
    return {
      data: (data || []) as unknown as GameSessionRecord[],
      pagination: { total, hasNextPage: total > skip + limit },
    };
  }

  async listVideoSessions(
    userId: string,
    pageMeta: paginationOptions,
  ): Promise<PaginatedResult<VideoSessionRecord>> {
    const { limit, skip } = page(pageMeta);
    const { data, count, error } = await this.supabase.admin
      .from('video_sessions')
      .select(
        'id, provider_id, external_session_id, videos_watched, minutes_watched, coins_credited, created_at',
        {
          count: 'exact',
        },
      )
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .range(skip, skip + limit - 1);
    if (error) throw mapSupabaseError(error);
    const total = count ?? 0;
    return {
      data: (data || []) as unknown as VideoSessionRecord[],
      pagination: { total, hasNextPage: total > skip + limit },
    };
  }

  /** Catalog id of an in-app classic game by its code (crossword, sudoku, …), or null. */
  async findBuiltinId(code: string): Promise<string | null> {
    const { data, error } = await this.supabase.admin
      .from('game_catalog')
      .select('id')
      .eq('provider_id', BUILTIN_GAME_PROVIDER)
      .eq('external_game_id', code)
      .eq('active', true)
      .maybeSingle();
    if (error) throw mapSupabaseError(error);
    return (data as { id: string } | null)?.id ?? null;
  }

  /** rpc_game_session_start: one open session per user; coins are computed at end. */
  startSession(userId: string, gameId: string): Promise<Record<string, unknown>> {
    return this.callRpc('rpc_game_session_start', { p_user_id: userId, p_game_id: gameId });
  }

  /** rpc_game_session_end: coins = duration × coins_per_minute (held until claimed with an ad). */
  endSession(
    userId: string,
    sessionId: string,
    durationSeconds: number,
    adImpressions = 0,
  ): Promise<Record<string, unknown>> {
    return this.callRpc('rpc_game_session_end', {
      p_user_id: userId,
      p_session_id: sessionId,
      p_duration_seconds: durationSeconds,
      p_ad_impressions: adImpressions,
    });
  }

  /** Cron: abandon game sessions left open past game_rules.session_expiry_minutes. */
  expireStaleSessions(): Promise<{ expired_game_sessions: number }> {
    return this.callRpc('rpc_expire_stale_sessions', {});
  }
}
