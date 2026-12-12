// POST /store-order {item_id, quantity?, fields: {player_tag?, server_id?, account_id?}}
// Header Idempotency-Key (recommended): retries return the same order, never a second debit.
// rpc_store_order_create validates the item, quantity and required_fields, then debits the
// wallet immediately (unlike withdrawals, which lock), creates a pending order and queues a
// notification. Fulfilment is manual (no top-up vendor API yet).
import { AppError } from "../_shared/errors.ts";
import { assertMethod, parseJsonBody, withEdgeHandler } from "../_shared/handler.ts";
import { checkRateLimits } from "../_shared/rateLimit.ts";
import { mapRpcError } from "../_shared/rpcErrors.ts";
import { authenticateUser } from "../_shared/supabase.ts";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIELD_KEY = /^[a-z][a-z0-9_]{0,39}$/;

function sanitizeFields(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new AppError(400, "VALIDATION_ERROR", "fields must be an object.");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!FIELD_KEY.test(k) || Object.keys(out).length >= 10) continue;
    if (typeof v === "string" || typeof v === "number") out[k] = String(v).slice(0, 200);
  }
  return out;
}

Deno.serve(
  withEdgeHandler("store-order", async (req, ctx) => {
    assertMethod(req, ["POST"]);
    const { user, adminClient } = await authenticateUser(req);
    ctx.setUserId(user.id);
    ctx.setAdminClient(adminClient);

    const body = await parseJsonBody<{ item_id?: unknown; quantity?: unknown; fields?: unknown }>(req);
    ctx.setRequestPayload({ item_id: body.item_id, quantity: body.quantity });

    if (typeof body.item_id !== "string" || !UUID_REGEX.test(body.item_id)) {
      throw new AppError(400, "VALIDATION_ERROR", "item_id must be a UUID.");
    }
    const quantity = body.quantity === undefined ? 1 : body.quantity;
    if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
      throw new AppError(400, "VALIDATION_ERROR", "quantity must be an integer between 1 and 20.");
    }
    const idemKey = req.headers.get("idempotency-key")?.trim().slice(0, 128) || null;

    const rl = await checkRateLimits(adminClient, user.id, [
      { action: "store_order_minute", windowSeconds: 60, maxCount: 5 },
    ]);
    if (!rl.allowed) throw new AppError(429, "RATE_LIMITED", "Too many orders. Slow down.");

    const { data, error } = await adminClient.rpc("rpc_store_order_create", {
      p_user_id: user.id,
      p_item_id: body.item_id,
      p_quantity: quantity,
      p_fields: sanitizeFields(body.fields),
      p_idempotency_key: idemKey,
    });
    if (error) throw mapRpcError(error, "rpc_store_order_create failed");
    return data;
  }),
);
