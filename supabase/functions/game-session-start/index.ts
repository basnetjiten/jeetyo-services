// POST /game-session-start {game_id} → {session_id, game, coins_per_minute, ...}
// Gamezop SDK is stubbed: the app opens game.game_url in a WebView/iframe and reports the
// session end; duration is bounded server-side by wall-clock time since this call.
import { AppError } from "../_shared/errors.ts";
import { assertMethod, parseJsonBody, withEdgeHandler } from "../_shared/handler.ts";
import { checkRateLimits } from "../_shared/rateLimit.ts";
import { mapRpcError } from "../_shared/rpcErrors.ts";
import { authenticateUser } from "../_shared/supabase.ts";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(
  withEdgeHandler("game-session-start", async (req, ctx) => {
    assertMethod(req, ["POST"]);
    const { user, adminClient } = await authenticateUser(req);
    ctx.setUserId(user.id);
    ctx.setAdminClient(adminClient);

    const body = await parseJsonBody<{ game_id?: unknown }>(req);
    ctx.setRequestPayload(body);
    if (typeof body.game_id !== "string" || !UUID_REGEX.test(body.game_id)) {
      throw new AppError(400, "VALIDATION_ERROR", "game_id must be a UUID.");
    }

    const rl = await checkRateLimits(adminClient, user.id, [
      { action: "game_session_start_minute", windowSeconds: 60, maxCount: 10 },
    ]);
    if (!rl.allowed) throw new AppError(429, "RATE_LIMITED", "Too many game starts. Slow down.");

    const { data, error } = await adminClient.rpc("rpc_game_session_start", {
      p_user_id: user.id,
      p_game_id: body.game_id,
    });
    if (error) throw mapRpcError(error, "rpc_game_session_start failed");
    return data;
  }),
);
