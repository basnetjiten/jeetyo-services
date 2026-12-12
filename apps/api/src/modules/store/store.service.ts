import { Injectable } from '@nestjs/common';
import { StoreCategory, StoreOrderStatus, StoreRepository } from '@app/data-access';
import { CreateStoreOrderDto } from './store.dto';

/** Keeps only short string/number values; the SQL RPC validates against required_fields. */
export function sanitizeOrderFields(
  raw: Record<string, unknown> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw ?? {})) {
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(k) || Object.keys(out).length >= 10) continue;
    if (typeof v === 'string' || typeof v === 'number') out[k] = String(v).slice(0, 200);
  }
  return out;
}

@Injectable()
export class StoreService {
  constructor(private readonly storeRepo: StoreRepository) {}

  listItems(category?: StoreCategory) {
    return this.storeRepo.listActiveItems(category);
  }

  /** Debits immediately; the same RPC backs the store-order Edge Function. */
  createOrder(userId: string, dto: CreateStoreOrderDto, idempotencyKey?: string) {
    return this.storeRepo.createOrder({
      userId,
      itemId: dto.item_id,
      quantity: dto.quantity ?? 1,
      fields: sanitizeOrderFields(dto.fields),
      idempotencyKey: idempotencyKey?.trim().slice(0, 128) || undefined,
    });
  }

  listMyOrders(
    userId: string,
    pageMeta: { limit?: number; skip?: number },
    status?: StoreOrderStatus,
  ) {
    return this.storeRepo.listOrders(
      { limit: pageMeta.limit ?? 20, skip: pageMeta.skip ?? 0 },
      { userId, status },
    );
  }

  getMyOrder(userId: string, id: string) {
    return this.storeRepo.findOrder(id, userId);
  }
}
