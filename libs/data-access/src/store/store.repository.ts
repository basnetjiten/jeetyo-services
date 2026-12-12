import { Injectable } from '@nestjs/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { mapSupabaseError, SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';
import { PaginatedResult, paginationOptions } from '../repository/pagination.type';

export type StoreCategory = 'game_topup' | 'mobile_topup' | 'gift_card' | 'voucher';
export type StoreOrderStatus = 'pending' | 'processing' | 'fulfilled' | 'failed' | 'refunded';
export type StoreOrderAction = 'process' | 'fulfill' | 'fail' | 'refund';

export interface StoreRequiredField {
  key: string;
  label_en?: string;
  label_ne?: string;
  required?: boolean;
  pattern?: string;
}

export interface StoreItemRecord {
  id: string;
  category: StoreCategory;
  title_en: string;
  title_ne: string | null;
  description_en: string | null;
  description_ne: string | null;
  image_url: string | null;
  coins_price: number;
  npr_value: number;
  provider: string;
  external_sku: string | null;
  required_fields: StoreRequiredField[];
  max_quantity: number;
  active: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface StoreOrderRecord {
  id: string;
  user_id: string;
  item_id: string;
  quantity: number;
  unit_price: number;
  coins_spent: number;
  player_tag: string | null;
  server_id: string | null;
  account_id: string | null;
  fields: Record<string, string>;
  item_snapshot: Record<string, unknown>;
  status: StoreOrderStatus;
  fulfillment_ref: string | null;
  failure_reason: string | null;
  admin_notes: string | null;
  requested_at: string;
  processing_at: string | null;
  fulfilled_at: string | null;
  failed_at: string | null;
  refunded_at: string | null;
  created_at: string;
}

const USER_ORDER_COLUMNS =
  'id, item_id, quantity, unit_price, coins_spent, player_tag, server_id, account_id, fields, item_snapshot, status, fulfillment_ref, failure_reason, requested_at, processing_at, fulfilled_at, failed_at, refunded_at, created_at';
const PUBLIC_ITEM_COLUMNS =
  'id, category, title_en, title_ne, description_en, description_ne, image_url, coins_price, npr_value, required_fields, max_quantity, sort_order';

function page(p: paginationOptions) {
  return {
    limit: Math.min(Math.max(Number(p.limit) || 20, 1), 100),
    skip: Math.max(Number(p.skip) || 0, 0),
  };
}

@Injectable()
export class StoreRepository extends BaseRepo<StoreItemRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'store_items', { softDelete: false, primaryKey: 'id' });
  }

  // ── Catalog ─────────────────────────────────────────────────────────────────
  async listActiveItems(category?: StoreCategory): Promise<StoreItemRecord[]> {
    let q = this.supabase.admin.from('store_items').select(PUBLIC_ITEM_COLUMNS).eq('active', true);
    if (category) q = q.eq('category', category);
    const { data, error } = await q.order('sort_order', { ascending: true }).order('created_at');
    if (error) throw mapSupabaseError(error);
    return (data || []) as unknown as StoreItemRecord[];
  }

  listAllItems(
    pageMeta: paginationOptions,
    filters: { active?: boolean; category?: StoreCategory },
  ) {
    return this.findWithPaginate(
      { active: filters.active, category: filters.category },
      { ...pageMeta, orderBy: pageMeta.orderBy || 'sort_order', order: pageMeta.order || 'asc' },
      '*',
      ['title_en', 'external_sku'],
    );
  }

  async createItem(row: Partial<StoreItemRecord>): Promise<StoreItemRecord> {
    const { data, error } = await this.table().insert(row).select('*').single();
    if (error) throw mapSupabaseError(error);
    return data as StoreItemRecord;
  }

  async updateItem(id: string, patch: Partial<StoreItemRecord>): Promise<StoreItemRecord> {
    const row = await this.updateById(id, { ...patch, updated_at: new Date().toISOString() });
    if (!row) throw new AppException(ErrorCode.NOT_FOUND, 'Store item not found.');
    return row;
  }

  // ── Orders ──────────────────────────────────────────────────────────────────
  async listOrders(
    pageMeta: paginationOptions,
    filters: { userId?: string; status?: StoreOrderStatus },
    adminView = false,
  ): Promise<PaginatedResult<StoreOrderRecord>> {
    const { limit, skip } = page(pageMeta);
    let q = this.supabase.admin
      .from('store_orders')
      .select(
        adminView
          ? '*, users!store_orders_user_id_fkey(email, full_name, fraud_score)'
          : USER_ORDER_COLUMNS,
        { count: 'exact' },
      );
    if (filters.userId) q = q.eq('user_id', filters.userId);
    if (filters.status) q = q.eq('status', filters.status);
    const { data, count, error } = await q
      // admin works the queue oldest-first; users see newest-first
      .order('requested_at', { ascending: adminView })
      .range(skip, skip + limit - 1);
    if (error) throw mapSupabaseError(error);
    const total = count ?? 0;
    return {
      data: (data || []) as unknown as StoreOrderRecord[],
      pagination: { total, hasNextPage: total > skip + limit },
    };
  }

  async findOrder(id: string, userId?: string): Promise<StoreOrderRecord> {
    let q = this.supabase.admin
      .from('store_orders')
      .select(
        userId
          ? USER_ORDER_COLUMNS
          : '*, users!store_orders_user_id_fkey(email, full_name, fraud_score)',
      )
      .eq('id', id);
    if (userId) q = q.eq('user_id', userId);
    const { data, error } = await q.maybeSingle();
    if (error) throw mapSupabaseError(error);
    if (!data) throw new AppException(ErrorCode.NOT_FOUND, 'Order not found.');
    return data as unknown as StoreOrderRecord;
  }

  /** Same RPC as the store-order Edge Function: validates, debits immediately, notifies. */
  createOrder(params: {
    userId: string;
    itemId: string;
    quantity: number;
    fields: Record<string, string>;
    idempotencyKey?: string;
  }) {
    return this.callRpc<{ order: StoreOrderRecord; wallet?: unknown; replayed: boolean }>(
      'rpc_store_order_create',
      {
        p_user_id: params.userId,
        p_item_id: params.itemId,
        p_quantity: params.quantity,
        p_fields: params.fields,
        p_idempotency_key: params.idempotencyKey ?? null,
      },
    );
  }

  /** Admin state machine; role re-checked and audit_logs written in SQL. */
  orderAction(params: {
    orderId: string;
    action: StoreOrderAction;
    actorId: string;
    fulfillmentRef?: string;
    reason?: string;
    notes?: string;
  }) {
    return this.callRpc<{ order: StoreOrderRecord; replayed: boolean; refunded_coins?: number }>(
      'rpc_store_order_action',
      {
        p_order_id: params.orderId,
        p_action: params.action,
        p_actor_id: params.actorId,
        p_fulfillment_ref: params.fulfillmentRef ?? null,
        p_reason: params.reason ?? null,
        p_notes: params.notes ?? null,
      },
    );
  }
}
