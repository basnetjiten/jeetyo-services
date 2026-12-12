// POST /quest-claim {quest_id}
// rpc_quest_claim re-validates every step from durable history (ledger, sessions, claims —
// not the daily-reset mission_progress), requires the chain to be complete in order,
// credits reward_coins once (claimed flag + ledger idempotency) and queues a notification.
import { AppError } from "../_shared/errors.ts";
import { assertMethod, parseJsonBody, withEdgeHandler } from "../_shared/handler.ts";
import { mapRpcError } from "../_shared/rpcErrors.ts";
import { authenticateUser } from "../_shared/supabase.ts";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(
  withEdgeHandler("quest-claim", async (req, ctx) => {
    assertMethod(req, ["POST"]);
    const { user, adminClient } = await authenticateUser(req);
    ctx.setUserId(user.id);
    ctx.setAdminClient(adminClient);

    const body = await parseJsonBody<{ quest_id?: unknown }>(req);
    ctx.setRequestPayload(body);
    if (typeof body.quest_id !== "string" || !UUID_REGEX.test(body.quest_id)) {
      throw new AppError(400, "VALIDATION_ERROR", "quest_id must be a UUID.");
    }

    const { data, error } = await adminClient.rpc("rpc_quest_claim", {
      p_user_id: user.id,
      p_quest_id: body.quest_id,
    });
    if (error) throw mapRpcError(error, "rpc_quest_claim failed");
    return data;
  }),
);
