// GET|POST /video-reward-callback?provider=hideout|pixelpoint&session_id=..&user_id=..&reward=..&signature=..
// Server-to-server reward postback from video providers (STUBBED adapters until vendor
// docs/keys arrive). Flow: raw payload stored in postback_events first (UNIQUE provider+tx
// gives idempotency) → IP allowlist → signature → user → coins → rate limit →
// rpc_video_reward_credit (video_sessions + wallet credit + watch_video mission, atomic).
// Always answers 200 so providers do not retry-storm; the body carries the outcome.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.49.1";
import { corsHeaders, jsonResponse } from "../_shared/errors.ts";
import { logEdgeEvent } from "../_shared/logger.ts";
import { getVideoProviderAdapter, parseVideoCounters } from "../_shared/providers.ts";
import { checkRateLimits } from "../_shared/rateLimit.ts";
import { getProviderSecret, isTrustedReplay, recordDeadLetter, withRetry } from "../_shared/reliability.ts";
import { createAdminClient } from "../_shared/supabase.ts";

const FN = "video-reward-callback";
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ok(requestId: string, payload: Record<string, unknown>): Response {
  return jsonResponse(200, {
    ...payload,
    meta: { request_id: requestId, server_time: new Date().toISOString() },
  });
}

async function extractRawPayload(req: Request): Promise<Record<string, unknown>> {
  const url = new URL(req.url);
  const out: Record<string, unknown> = Object.fromEntries(url.searchParams.entries());
  if (req.method !== "POST") return out;
  const text = await req.text();
  if (!text.trim()) return out;
  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  if (ct.includes("application/x-www-form-urlencoded")) {
    for (const [k, v] of new URLSearchParams(text).entries()) out[k] = v;
    return out;
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) Object.assign(out, parsed);
  } catch {
    out.raw_text = text.slice(0, 2000);
  }
  return out;
}

function clientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return fwd || req.headers.get("cf-connecting-ip")?.trim() || req.headers.get("x-real-ip")?.trim() || "";
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });

  const requestId = req.headers.get("x-request-id")?.trim() || crypto.randomUUID();
  const url = new URL(req.url);
  let admin: SupabaseClient | null = null;
  let rawPayload: Record<string, unknown> = {};

  const log = (level: "info" | "warn" | "error", message: string, extra: Record<string, unknown> = {}) =>
    logEdgeEvent(admin, {
      functionName: FN,
      level,
      message,
      context: extra,
      method: req.method,
      path: url.pathname,
      statusCode: 200,
      errorCode: (extra.code as string) ?? null,
      requestId,
      requestPayload: level === "info" ? undefined : rawPayload,
    });

  try {
    admin = createAdminClient();
    if (req.method !== "GET" && req.method !== "POST") {
      return ok(requestId, { success: false, status: "rejected", code: "METHOD_NOT_ALLOWED" });
    }
    rawPayload = await extractRawPayload(req);

    const providerCode = String(rawPayload.provider ?? url.pathname.split("/").pop() ?? "")
      .trim()
      .toLowerCase();
    const adapter = getVideoProviderAdapter(providerCode);
    if (!adapter) {
      await log("warn", `Unknown video provider '${providerCode}'`, { code: "UNKNOWN_PROVIDER" });
      return ok(requestId, { success: false, status: "rejected", code: "UNKNOWN_PROVIDER" });
    }

    const { data: provider, error: providerErr } = await admin
      .from("providers")
      .select("id, code, type, secret_key, ip_allowlist, is_enabled, config")
      .eq("code", adapter.code)
      .eq("is_deleted", false)
      .maybeSingle();
    if (providerErr) throw new Error(`Failed loading provider: ${providerErr.message}`);
    if (!provider || !provider.is_enabled || provider.type !== "video") {
      await log("info", `Ignored callback for disabled provider ${adapter.code}`, { code: "PROVIDER_DISABLED" });
      return ok(requestId, { success: false, status: "ignored", code: "PROVIDER_DISABLED", provider: adapter.code });
    }

    const parsed = adapter.parsePayload(rawPayload, req);
    const txId = parsed.providerTxId;
    if (!txId) {
      await log("warn", "Video callback missing session/transaction id", { code: "VALIDATION_ERROR" });
      return ok(requestId, { success: false, status: "rejected", code: "VALIDATION_ERROR", message: "session_id is required." });
    }

    // 1. Persist raw payload first; UNIQUE(provider, provider_tx_id) makes retries no-ops.
    const { data: inserted, error: insErr } = await admin
      .from("postback_events")
      .upsert(
        {
          provider_code: adapter.code,
          provider_tx_id: txId,
          user_id: null,
          payout_coins: 0,
          raw_payload: rawPayload,
          signature_valid: false,
          status: "received",
        },
        { onConflict: "provider_code,provider_tx_id", ignoreDuplicates: true },
      )
      .select("id");
    if (insErr) throw new Error(`Failed storing postback_event: ${insErr.message}`);
    let eventId = inserted?.[0]?.id as string | undefined;
    if (!eventId && isTrustedReplay(req)) {
      // Finish an event that failed mid-processing; rpc_video_reward_credit is idempotent.
      const { data: stuck } = await admin.from("postback_events").select("id, status")
        .eq("provider_code", adapter.code).eq("provider_tx_id", txId).maybeSingle();
      if (stuck?.status === "received") eventId = stuck.id as string;
    }
    if (!eventId) {
      const { data: existing } = await admin
        .from("postback_events")
        .select("status")
        .eq("provider_code", adapter.code)
        .eq("provider_tx_id", txId)
        .maybeSingle();
      return ok(requestId, {
        success: true,
        status: "duplicate",
        already_processed: true,
        provider: adapter.code,
        session_id: txId,
        existing_status: existing?.status ?? null,
      });
    }

    const reject = async (code: string, message: string, userId: string | null = null) => {
      await admin!
        .from("postback_events")
        .update({ status: "rejected", rejection_reason: `${code}: ${message}`, user_id: userId, updated_at: new Date().toISOString() })
        .eq("id", eventId);
      await log("warn", `Video reward rejected (${adapter.code}/${txId}): ${message}`, { code, session_id: txId });
      return ok(requestId, { success: false, status: "rejected", code, provider: adapter.code, session_id: txId, message });
    };

    // 2. IP allowlist (when configured on the provider row)
    const allow: string[] = Array.isArray(provider.ip_allowlist) ? provider.ip_allowlist : [];
    if (allow.length > 0 && !allow.includes(clientIp(req))) {
      return await reject("FORBIDDEN", "Source IP not in provider allowlist.");
    }

    // 3. Signature
    const secret = await getProviderSecret(admin, adapter.code, provider.secret_key ?? null);
    if (!(await adapter.verifySignature(parsed, rawPayload, secret, req))) {
      return await reject("INVALID_SIGNATURE", "Invalid signature.");
    }
    await admin.from("postback_events").update({ signature_valid: true }).eq("id", eventId);

    // 4. User
    if (!UUID_REGEX.test(parsed.userId)) return await reject("VALIDATION_ERROR", "user_id must be a UUID.");
    const { data: userRow } = await admin.from("users").select("id").eq("id", parsed.userId).maybeSingle();
    if (!userRow) return await reject("NOT_FOUND", "User not found.");

    // 5. Coins
    const coins = adapter.mapToCoins(parsed, (provider.config ?? {}) as Record<string, unknown>);
    if (!Number.isInteger(coins) || coins <= 0 || parsed.rawAmount < 0) {
      return await reject("INVALID_AMOUNT", "reward must map to positive coins.", userRow.id);
    }

    // 6. Velocity
    const rl = await checkRateLimits(admin, userRow.id, [
      { action: "video_reward_hourly", windowSeconds: 3600, maxCount: 30 },
    ]);
    if (!rl.allowed) return await reject("RATE_LIMITED", "Video reward rate limit exceeded.", userRow.id);

    // 7. Atomic credit
    const { videos, minutes } = parseVideoCounters(rawPayload);
    const { data: credit, error: creditErr } = await withRetry(() => admin!.rpc("rpc_video_reward_credit", {
      p_postback_event_id: eventId,
      p_user_id: userRow.id,
      p_provider: adapter.code,
      p_external_session_id: txId,
      p_videos: videos,
      p_minutes: minutes,
      p_coins: coins,
    }));
    if (creditErr) {
      const [code, ...rest] = (creditErr.message ?? "INTERNAL_ERROR").split(":");
      return await reject(/^[A-Z_]+$/.test(code) ? code : "INTERNAL_ERROR", rest.join(":").trim() || creditErr.message, userRow.id);
    }

    await log("info", `Video reward ${credit?.status} (${adapter.code}/${txId}) ${credit?.coins_credited} coins`, {
      session_id: txId,
      coins: credit?.coins_credited,
    });
    return ok(requestId, { success: true, provider: adapter.code, session_id: txId, ...credit });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unexpected error";
    await logEdgeEvent(admin, {
      functionName: FN,
      level: "error",
      message: `Unhandled error: ${message}`,
      method: req.method,
      path: url.pathname,
      statusCode: 200,
      errorCode: "INTERNAL_ERROR",
      errorStack: err instanceof Error ? err.stack : undefined,
      requestId,
      requestPayload: rawPayload,
    });
    await recordDeadLetter(admin, {
      functionName: "video-reward-callback",
      providerCode: String(rawPayload.provider ?? "") || null,
      req,
      rawPayload,
      error: message,
    });
    return ok(requestId, { success: false, status: "rejected", code: "INTERNAL_ERROR" });
  }
});
