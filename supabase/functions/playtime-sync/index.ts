// POST /playtime-sync — Android PlayTime (PACKAGE_USAGE_STATS) session upload.
// The client reports raw sessions; rpc_playtime_sync validates (enabled package, caps,
// overlap, frequency, freshness, emulator/root, idle) and credits coins server-side.
// iOS cannot read usage stats — iOS clients get games/video only (rejected here as
// platform_not_supported). GrowDeck/SpawnTap SDK sources are stubbed; "custom" is the
// in-app UsageStatsManager tracker.
import { AppError } from "../_shared/errors.ts";
import { assertMethod, parseJsonBody, withEdgeHandler } from "../_shared/handler.ts";
import { checkRateLimits } from "../_shared/rateLimit.ts";
import { mapRpcError } from "../_shared/rpcErrors.ts";
import { authenticateUser } from "../_shared/supabase.ts";

const SOURCES = new Set(["growdeck", "spawntap", "custom"]);
const MAX_SESSIONS = 50;

interface SyncBody extends Record<string, unknown> {
  source?: unknown;
  device?: unknown;
  sessions?: unknown;
}

function sanitizeDevice(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const d = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof d.device_id_hash === "string" && d.device_id_hash.trim().length >= 8) {
    out.device_id_hash = d.device_id_hash.trim().slice(0, 128);
  }
  if (typeof d.platform === "string") out.platform = d.platform.trim().toLowerCase().slice(0, 16);
  if (d.is_emulator === true) out.is_emulator = true;
  if (d.is_rooted === true) out.is_rooted = true;
  return out;
}

Deno.serve(
  withEdgeHandler("playtime-sync", async (req, ctx) => {
    assertMethod(req, ["POST"]);
    const { user, adminClient } = await authenticateUser(req);
    ctx.setUserId(user.id);
    ctx.setAdminClient(adminClient);

    const body = await parseJsonBody<SyncBody>(req);
    ctx.setRequestPayload({ source: body.source, count: Array.isArray(body.sessions) ? body.sessions.length : null });

    const source = typeof body.source === "string" ? body.source.trim().toLowerCase() : "custom";
    if (!SOURCES.has(source)) {
      throw new AppError(400, "VALIDATION_ERROR", "source must be growdeck, spawntap or custom.");
    }
    if (!Array.isArray(body.sessions) || body.sessions.length === 0) {
      throw new AppError(400, "VALIDATION_ERROR", "sessions must be a non-empty array.");
    }
    if (body.sessions.length > MAX_SESSIONS) {
      throw new AppError(400, "VALIDATION_ERROR", `At most ${MAX_SESSIONS} sessions per sync.`);
    }

    const rl = await checkRateLimits(adminClient, user.id, [
      { action: "playtime_sync_hourly", windowSeconds: 3600, maxCount: 30 },
    ]);
    if (!rl.allowed) {
      throw new AppError(429, "RATE_LIMITED", "Too many PlayTime syncs. Try again later.");
    }

    // Shape-only pass; the RPC is authoritative and rejects anything invalid per session.
    const sessions = body.sessions.map((s) => {
      const o = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
      return {
        package_name: o.package_name,
        minutes: o.minutes,
        started_at: o.started_at,
        ended_at: o.ended_at,
        interaction_count: o.interaction_count,
        idle_minutes: o.idle_minutes,
      };
    });

    const { data, error } = await adminClient.rpc("rpc_playtime_sync", {
      p_user_id: user.id,
      p_sessions: sessions,
      p_source: source,
      p_device: sanitizeDevice(body.device),
    });
    if (error) throw mapRpcError(error, "rpc_playtime_sync failed");
    return data;
  }),
);
