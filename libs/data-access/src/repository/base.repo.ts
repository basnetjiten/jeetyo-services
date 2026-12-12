import { Injectable } from '@nestjs/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { mapSupabaseError, SupabaseService } from '@app/supabase';
import { Order } from './pagination.enum';
import { PaginatedResult, paginationOptions } from './pagination.type';

export type FilterOperator = {
  $ne?: unknown;
  $in?: unknown[];
  $gt?: unknown;
  $gte?: unknown;
  $lt?: unknown;
  $lte?: unknown;
  $ilike?: string;
};

export type RepoFilter = Record<string, unknown | FilterOperator>;

export interface BaseRepoOptions {
  softDelete?: boolean;
  primaryKey?: string;
}

/**
 * Generic Supabase Postgres repository BaseRepo<T>.
 * Handles uniform filtering, soft-delete scoping, pagination, and RPC error translation.
 */
@Injectable()
export class BaseRepo<T extends Record<string, any>> {
  protected readonly primaryKey: string;
  protected readonly softDeleteEnabled: boolean;

  constructor(
    protected readonly supabase: SupabaseService,
    protected readonly tableName: string,
    options: BaseRepoOptions = {},
  ) {
    this.softDeleteEnabled = options.softDelete ?? false;
    this.primaryKey = options.primaryKey ?? 'id';
  }

  protected applyFilters(query: any, filters: RepoFilter = {}, includeDeleted = false): any {
    let q = query;

    if (this.softDeleteEnabled && !includeDeleted) {
      q = q.eq('is_deleted', false).is('deleted_at', null);
    }

    for (const [column, condition] of Object.entries(filters)) {
      if (condition === undefined) continue;
      if (condition === null) {
        q = q.is(column, null);
      } else if (typeof condition === 'object' && !Array.isArray(condition)) {
        const ops = condition as FilterOperator;
        if (ops.$ne !== undefined) {
          q = ops.$ne === null ? q.not(column, 'is', null) : q.neq(column, ops.$ne);
        }
        if (ops.$in !== undefined) q = q.in(column, ops.$in);
        if (ops.$gt !== undefined) q = q.gt(column, ops.$gt);
        if (ops.$gte !== undefined) q = q.gte(column, ops.$gte);
        if (ops.$lt !== undefined) q = q.lt(column, ops.$lt);
        if (ops.$lte !== undefined) q = q.lte(column, ops.$lte);
        if (ops.$ilike !== undefined) q = q.ilike(column, ops.$ilike);
      } else {
        q = q.eq(column, condition);
      }
    }

    return q;
  }

  protected table(): any {
    return this.supabase.admin.from(this.tableName);
  }

  async create(doc: Partial<T>): Promise<T> {
    const { data, error } = await this.table().insert(doc).select('*').single();

    if (error || !data) {
      throw error ? mapSupabaseError(error) : new AppException(ErrorCode.INTERNAL_ERROR);
    }
    return data as T;
  }

  async createMany(docs: Partial<T>[]): Promise<T[]> {
    const { data, error } = await this.table().insert(docs).select('*');

    if (error) {
      throw mapSupabaseError(error);
    }
    return (data || []) as T[];
  }

  async findOne(filter: RepoFilter = {}, select = '*', includeDeleted = false): Promise<T | null> {
    const query = this.applyFilters(
      this.supabase.admin.from(this.tableName).select(select),
      filter,
      includeDeleted,
    ).limit(1);

    const { data, error } = await query.maybeSingle();
    if (error) {
      throw mapSupabaseError(error);
    }
    return (data as T) || null;
  }

  async findById(id: string, select = '*'): Promise<T | null> {
    return this.findOne({ [this.primaryKey]: id }, select, false);
  }

  async findByIdIncludingDeleted(id: string, select = '*'): Promise<T | null> {
    return this.findOne({ [this.primaryKey]: id }, select, true);
  }

  async find(
    filter: RepoFilter = {},
    select = '*',
    options: { orderBy?: string; order?: string; limit?: number; includeDeleted?: boolean } = {},
  ): Promise<T[]> {
    let query = this.applyFilters(
      this.supabase.admin.from(this.tableName).select(select),
      filter,
      Boolean(options.includeDeleted),
    );

    if (options.orderBy) {
      query = query.order(options.orderBy, {
        ascending: (options.order || Order.DESC).toLowerCase() === Order.ASC,
      });
    }
    if (options.limit !== undefined) {
      query = query.limit(options.limit);
    }

    const { data, error } = await query;
    if (error) {
      throw mapSupabaseError(error);
    }
    return (data || []) as T[];
  }

  async updateOne(filter: RepoFilter, update: Partial<T>): Promise<T | null> {
    const query = this.applyFilters(this.table().update(update), filter, false).select('*');

    const { data, error } = await query.maybeSingle();
    if (error) {
      throw mapSupabaseError(error);
    }
    return (data as T) || null;
  }

  async updateMany(filter: RepoFilter, update: Partial<T>): Promise<T[]> {
    const query = this.applyFilters(this.table().update(update), filter, false).select('*');

    const { data, error } = await query;
    if (error) {
      throw mapSupabaseError(error);
    }
    return (data || []) as T[];
  }

  async updateById(id: string, update: Partial<T>): Promise<T | null> {
    return this.updateOne({ [this.primaryKey]: id }, update);
  }

  async deleteOne(filter: RepoFilter): Promise<void> {
    const query = this.applyFilters(
      this.supabase.admin.from(this.tableName).delete(),
      filter,
      true,
    );
    const { error } = await query;
    if (error) {
      throw mapSupabaseError(error);
    }
  }

  async deleteById(id: string): Promise<T | null> {
    const query = this.applyFilters(
      this.supabase.admin.from(this.tableName).delete(),
      { [this.primaryKey]: id },
      true,
    ).select('*');

    const { data, error } = await query.maybeSingle();
    if (error) {
      throw mapSupabaseError(error);
    }
    return (data as T) || null;
  }

  async deleteMany(filter: RepoFilter): Promise<void> {
    return this.deleteOne(filter);
  }

  /**
   * Standard offset/limit pagination: { data, pagination: { total, hasNextPage } }.
   */
  async findWithPaginate(
    filters: RepoFilter = {},
    pagination: paginationOptions,
    select = '*',
    searchColumns: string[] = [],
  ): Promise<PaginatedResult<T>> {
    const limit = Math.min(Math.max(Number(pagination.limit) || 20, 1), 100);
    const skip = Math.max(Number(pagination.skip) || 0, 0);
    const orderBy = pagination.orderBy || 'created_at';
    const ascending = (pagination.order || Order.DESC).toLowerCase() === Order.ASC;

    let query = this.applyFilters(
      this.supabase.admin.from(this.tableName).select(select, { count: 'exact' }),
      filters,
      false,
    );

    const trimmedSearch = pagination.searchText?.trim();
    if (trimmedSearch && searchColumns.length > 0) {
      const escaped = escapeOrFilterValue(trimmedSearch);
      if (escaped) {
        const orClause = searchColumns.map((col) => `${col}.ilike."%${escaped}%"`).join(',');
        query = query.or(orClause);
      }
    }

    query = query.order(orderBy, { ascending }).range(skip, skip + limit - 1);

    const { data, count, error } = await query;
    if (error) {
      throw mapSupabaseError(error);
    }

    const total = count ?? 0;
    return {
      data: (data || []) as T[],
      pagination: {
        total,
        hasNextPage: total > skip + limit,
      },
    };
  }

  async softDelete(filter: RepoFilter): Promise<T[]> {
    return this.updateMany(filter, {
      deleted_at: new Date().toISOString(),
      is_deleted: true,
    } as unknown as Partial<T>);
  }

  async softDeleteById(id: string): Promise<T | null> {
    return this.updateById(id, {
      deleted_at: new Date().toISOString(),
      is_deleted: true,
    } as unknown as Partial<T>);
  }

  async restoreSoftDeleted(id: string): Promise<T | null> {
    const query = this.applyFilters(
      this.supabase.admin.from(this.tableName).update({
        deleted_at: null,
        is_deleted: false,
      }),
      { [this.primaryKey]: id },
      true,
    ).select('*');

    const { data, error } = await query.maybeSingle();
    if (error) {
      throw mapSupabaseError(error);
    }
    return (data as T) || null;
  }

  async findSoftDeleteById(id: string): Promise<T | null> {
    return this.findOne({ [this.primaryKey]: id, is_deleted: true }, '*', true);
  }

  async findSoftDeleted(): Promise<T[]> {
    return this.find({ is_deleted: true }, '*', { includeDeleted: true });
  }

  async findWithSoftDeleted(filter: RepoFilter = {}, select = '*'): Promise<T[]> {
    return this.find(filter, select, { includeDeleted: true });
  }

  async total(filter: RepoFilter = {}): Promise<number> {
    const query = this.applyFilters(
      this.supabase.admin
        .from(this.tableName)
        .select(this.primaryKey, { count: 'exact', head: true }),
      filter,
      false,
    );
    const { count, error } = await query;
    if (error) {
      throw mapSupabaseError(error);
    }
    return count ?? 0;
  }

  protected callRpc<R>(fnName: string, params: Record<string, unknown> = {}): Promise<R> {
    return this.supabase.callRpc<R>(fnName, params);
  }
}

/**
 * Makes user search text safe inside a PostgREST or=() filter: the value is double-quoted by
 * the caller, so only `"` and `\` need escaping; LIKE wildcards are dropped and length capped.
 * Prevents filter injection such as `x),id.eq.(...` or unbalanced parentheses.
 */
export function escapeOrFilterValue(raw: string): string {
  return raw.slice(0, 100).replace(/[%_*]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').trim();
}
