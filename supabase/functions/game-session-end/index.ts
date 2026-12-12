// POST /game-session-end {session_id, duration_seconds, ad_impressions}
// Duration must be 30–3600 s and ≤ wall-clock elapsed since start (+ small skew);
// coins = floor(duration/60 × coins_per_minute), capped daily. Invalid sessions are
// closed as status=rejected with a reason (200), so retries are idempotent.
import { AppError } from "../_shared/errors.ts";
import { assertMethod, parseJsonBody, withEdgeHandler } from "../_shared/handler.ts";
import { mapRpcError } from "../_shared/rpcErrors.ts";
import { authenticateUser } from "../_shared/supabase.ts";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function nonNegativeInt(val: unknown, field: string, max: number): number {
  if (typeof val !== "number" || !Number.isInteger(val) || val < 0 || val > max) {
    throw new AppError(400, "VALIDATION_ERROR", `${field} must be an integer between 0 and ${max}.`);
  }
  return val;
}

Deno.serve(
  withEdgeHandler("game-session-end", async (req, ctx) => {
    assertMethod(req, ["POST"]);
    const { user, adminClient } = await authenticateUser(req);
    ctx.setUserId(user.id);
    ctx.setAdminClient(adminClient);

    const body = await parseJsonBody<{
      session_id?: unknown;
      duration_seconds?: unknown;
      ad_impressions?: unknown;
    }>(req);
    ctx.setRequestPayload(body);

    if (typeof body.session_id !== "string" || !UUID_REGEX.test(body.session_id)) {
      throw new AppError(400, "VALIDATION_ERROR", "session_id must be a UUID.");
    }
    // Upper bound here is only a sanity guard; the RPC applies the configured 30–3600 s rule.
    const duration = nonNegativeInt(body.duration_seconds, "duration_seconds", 86400);
    const ads = body.ad_impressions === undefined
      ? 0
      : nonNegativeInt(body.ad_impressions, "ad_impressions", 1000);

    const { data, error } = await adminClient.rpc("rpc_game_session_end", {
      p_user_id: user.id,
      p_session_id: body.session_id,
      p_duration_seconds: duration,
      p_ad_impressions: ads,
    });
    if (error) throw mapRpcError(error, "rpc_game_session_end failed");
    return data;
  }),
);
