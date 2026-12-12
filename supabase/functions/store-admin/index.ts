// POST /store-admin {order_id, action: process|fulfill|fail|refund, fulfillment_ref?, reason?, notes?}
// Admin-only. rpc_store_order_action re-checks the role, enforces the state machine
// (fulfill needs fulfillment_ref; fail/refund need a reason and ALWAYS refund the coins,
// idempotently), notifies the user and writes audit_logs (before/after state).
import { AppError } from "../_shared/errors.ts";
import { assertMethod, parseJsonBody, withEdgeHandler } from "../_shared/handler.ts";
import { mapRpcError } from "../_shared/rpcErrors.ts";
import { authenticateUser } from "../_shared/supabase.ts";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIONS = new Set(["process", "fulfill", "fail", "refund"]);

function optText(v: unknown, field: string, max: number): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw new AppError(400, "VALIDATION_ERROR", `${field} must be a string.`);
  const t = v.trim();
  if (t.length > max) throw new AppError(400, "VALIDATION_ERROR", `${field} exceeds ${max} characters.`);
  return t || null;
}

Deno.serve(
  withEdgeHandler("store-admin", async (req, ctx) => {
    assertMethod(req, ["POST"]);
    const { user, adminClient } = await authenticateUser(req);
    ctx.setUserId(user.id);
    ctx.setAdminClient(adminClient);

    const { data: actor } = await adminClient.from("users").select("role, status").eq("id", user.id).maybeSingle();
    if (!actor || !["admin", "super_admin"].includes(actor.role) || actor.status !== "active") {
      throw new AppError(403, "FORBIDDEN", "Admin role required.");
    }

    const body = await parseJsonBody<Record<string, unknown>>(req);
    ctx.setRequestPayload({ order_id: body.order_id, action: body.action });
    if (typeof body.order_id !== "string" || !UUID_REGEX.test(body.order_id)) {
      throw new AppError(400, "VALIDATION_ERROR", "order_id must be a UUID.");
    }
    if (typeof body.action !== "string" || !ACTIONS.has(body.action)) {
      throw new AppError(400, "VALIDATION_ERROR", "action must be process, fulfill, fail or refund.");
    }

    const { data, error } = await adminClient.rpc("rpc_store_order_action", {
      p_order_id: body.order_id,
      p_action: body.action,
      p_actor_id: user.id,
      p_fulfillment_ref: optText(body.fulfillment_ref, "fulfillment_ref", 200),
      p_reason: optText(body.reason, "reason", 500),
      p_notes: optText(body.notes, "notes", 1000),
    });
    if (error) throw mapRpcError(error, "rpc_store_order_action failed");
    return data;
  }),
);
