// GET /unity-ads-callback?sid=<user uuid>&oid=<offer id>&hmac=<HMAC-MD5>[&<custom params>]
// Unity Ads S2S redeem callback for rewarded placements (see _shared/unity.ts for the spec).
//
// Flow: raw payload stored in postback_events first (UNIQUE provider_code+tx = idempotency)
// → IP allowlist (optional, providers.ip_allowlist) → HMAC → user → coins → ad_reward_rules
// rate limits → credit_wallet(source 'ad_reward').
//
// Unlike our other callbacks, Unity needs `200` + body `1` to count a grant as delivered:
//   credited / duplicate        → 200 "1"
//   permanent rejection         → 400 "<CODE>: <message>" (no grant)
//   internal error              → 500 + dead-letter queue (apps/cron replays it)
// DLQ replays (trusted header) get our normal JSON envelope so apps/cron can read the outcome.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.49.1";
import { corsHeaders, jsonResponse } from "../_shared/errors.ts";
import { logEdgeEvent } from "../_shared/logger.ts";
import { checkRateLimits } from "../_shared/rateLimit.ts";
import {
  getAppConfig,
  getProviderSecret,
  isTrustedReplay,
  recordDeadLetter,
  withRetry,
} from "../_shared/reliability.ts";
import { createAdminClient } from "../_shared/supabase.ts";
import {
  ipAllowed,
  parseUnityCallback,
  UNITY_PROVIDER_CODE,
  unityRewardCoins,
  verifyUnitySignature,
} from "../_shared/unity.ts";

const FN = "unity-ads-callback";
const P = UNITY_PROVIDER_CODE;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function clientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return fwd || req.headers.get("cf-connecting-ip")?.trim() || req.headers.get("x-real-ip")?.trim() || "";
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });

  const requestId = req.headers.get("x-request-id")?.trim() || crypto.randomUUID();
  const url = new URL(req.url);
  const replay = isTrustedReplay(req);
  const cb = parseUnityCallback(url.searchParams);
  const rawPayload: Record<string, unknown> = { ...cb.params };
  let admin: SupabaseClient | null = null;

  const respond = (
    httpStatus: 200 | 400 | 500,
    payload: { success: boolean; status: string; code?: string; message?: string; [k: string]: unknown },
  ): Response => {
    if (replay) {
      return jsonResponse(200, {
        ...payload,
        provider: P,
        meta: { request_id: requestId, server_time: new Date().toISOString() },
      });
    }
    const body = httpStatus === 200 ? "1" : `${payload.code ?? "ERROR"}: ${payload.message ?? payload.status}`;
    return new Response(body, {
      status: httpStatus,
      headers: { ...corsHeaders, "content-type": "text/plain; charset=utf-8", "x-request-id": requestId },
    });
  };

  const log = (level: "info" | "warn" | "error", message: string, extra: Record<string, unknown> = {}) =>
    logEdgeEvent(admin, {
      functionName: FN,
      level,
      message,
      context: { oid: cb.oid || null, ...extra },
      method: req.method,
      path: url.pathname,
      statusCode: (extra.http_status as number) ?? 200,
      errorCode: (extra.code as string) ?? null,
      requestId,
      requestPayload: level === "info" ? undefined : rawPayload,
    });

  try {
    admin = createAdminClient();

    if (req.method !== "GET") {
      await log("warn", `Rejected ${req.method}`, { code: "METHOD_NOT_ALLOWED", http_status: 400 });
      return respond(400, { success: false, status: "rejected", code: "METHOD_NOT_ALLOWED", message: "Use GET." });
    }

    const { data: provider, error: providerErr } = await admin
      .from("providers")
      .select("id, code, type, secret_key, ip_allowlist, is_enabled, config")
      .eq("code", P)
      .eq("is_deleted", false)
      .maybeSingle();
    if (providerErr) throw new Error(`Failed loading unity provider: ${providerErr.message}`);
    if (!provider || !provider.is_enabled) {
      await log("info", "Ignored Unity callback: provider disabled", { code: "PROVIDER_DISABLED", http_status: 400 });
      return respond(400, { success: false, status: "ignored", code: "PROVIDER_DISABLED", message: "Provider disabled." });
    }

    if (!cb.oid) {
      await log("warn", "Unity callback missing oid", { code: "VALIDATION_ERROR", http_status: 400 });
      return respond(400, { success: false, status: "rejected", code: "VALIDATION_ERROR", message: "oid is required." });
    }

    // 1. Persist raw payload first; UNIQUE(provider_code, provider_tx_id) makes retries no-ops.
    const { data: inserted, error: insErr } = await admin
      .from("postback_events")
      .upsert(
        {
          provider_code: P,
          provider: P,
          provider_tx_id: cb.oid,
          user_id: null,
          offer_id: cb.params.productid ?? null,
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
    if (!eventId) {
      const { data: existing } = await admin
        .from("postback_events")
        .select("id, status")
        .eq("provider_code", P)
        .eq("provider_tx_id", cb.oid)
        .maybeSingle();
      // A DLQ replay finishes an event that crashed mid-processing (credit_wallet is idempotent).
      if (replay && existing?.status === "received") {
        eventId = existing.id as string;
      } else if (existing?.status === "rejected") {
        return respond(400, { success: false, status: "rejected", code: "ALREADY_REJECTED", message: "Offer was rejected earlier." });
      } else if (existing?.status === "received") {
        // Another request is processing this oid right now; let Unity retry later.
        return respond(500, { success: false, status: "in_progress", code: "IN_PROGRESS", message: "Processing, retry." });
      } else {
        await log("info", `Duplicate Unity callback ${cb.oid}`, { existing_status: existing?.status ?? null });
        return respond(200, { success: true, status: "duplicate", already_processed: true });
      }
    }

    const reject = async (code: string, message: string, userId: string | null = null) => {
      await admin!
        .from("postback_events")
        .update({
          status: "rejected",
          rejection_reason: `${code}: ${message}`,
          user_id: userId,
          updated_at: new Date().toISOString(),
        })
        .eq("id", eventId);
      await log("warn", `Unity reward rejected (${cb.oid}): ${message}`, { code, http_status: 400 });
      return respond(400, { success: false, status: "rejected", code, message });
    };

    // 2. Optional IP allowlist (Unity publishes its ranges at static.applifier.com/public_ips.json).
    const allow: string[] = Array.isArray(provider.ip_allowlist) ? provider.ip_allowlist : [];
    if (!replay && allow.length > 0 && !ipAllowed(clientIp(req), allow)) {
      return await reject("FORBIDDEN", `Source IP ${clientIp(req) || "unknown"} not in allowlist.`);
    }

    // 3. Signature
    const secret = await getProviderSecret(admin, P, provider.secret_key ?? null);
    if (!verifyUnitySignature(cb, secret)) {
      return await reject("INVALID_SIGNATURE", "Invalid Unity hmac.");
    }
    await admin.from("postback_events").update({ signature_valid: true }).eq("id", eventId);

    // 4. User (sid = PlayerMetaData serverId = users.id)
    if (!UUID_REGEX.test(cb.sid)) return await reject("VALIDATION_ERROR", "sid must be a user UUID.");
    const { data: userRow, error: userErr } = await admin
      .from("users")
      .select("id, status")
      .eq("id", cb.sid)
      .maybeSingle();
    if (userErr) throw new Error(`Failed loading user: ${userErr.message}`);
    if (!userRow) return await reject("NOT_FOUND", "User not found.");
    if (userRow.status !== "active") {
      return await reject("FORBIDDEN", `User status is ${userRow.status}, must be active.`, userRow.id);
    }

    // 5. Coins (Unity sends no amount: fixed per view)
    const adConfig = await getAppConfig<Record<string, unknown>>(admin, "ad_config");
    const coins = unityRewardCoins(provider.config as Record<string, unknown>, adConfig);
    if (coins <= 0) return await reject("INVALID_AMOUNT", "No reward configured for Unity rewarded ads.", userRow.id);

    // 6. Velocity: shared with every rewarded-ad network
    const rules = (await getAppConfig<Record<string, unknown>>(admin, "ad_reward_rules")) ?? {};
    const rl = await checkRateLimits(admin, userRow.id, [
      { action: "ad_reward_hourly", windowSeconds: 3600, maxCount: Number(rules.hourly_limit ?? 10) },
      { action: "ad_reward_daily", windowSeconds: 86400, maxCount: Number(rules.daily_limit ?? 50) },
    ]);
    if (!rl.allowed) {
      return await reject("RATE_LIMITED", `Ad reward limit exceeded on ${rl.failedAction} (${rl.count}/${rl.limit}).`, userRow.id);
    }

    // 7. Credit (idempotent on unity:<oid>)
    const { data: credit, error: creditErr } = await withRetry(() =>
      admin!.rpc("credit_wallet", {
        p_user_id: userRow.id,
        p_amount: coins,
        p_source: "ad_reward",
        p_reference_id: eventId,
        p_idempotency_key: `${P}:${cb.oid}`,
        p_description: "Unity Ads rewarded video",
        p_metadata: { ad_network: P, oid: cb.oid, productid: cb.params.productid ?? null },
      })
    );
    if (creditErr) throw new Error(`credit_wallet() failed: ${(creditErr as { message?: string }).message}`);

    const ledgerEntryId = (credit as { ledger_entry?: { id?: string } } | null)?.ledger_entry?.id ?? null;
    await admin
      .from("postback_events")
      .update({
        status: "credited",
        user_id: userRow.id,
        payout_coins: coins,
        ledger_entry_id: ledgerEntryId,
        updated_at: new Date().toISOString(),
      })
      .eq("id", eventId);

    await log("info", `Credited ${coins} ad_reward coins for Unity oid ${cb.oid}`, { coins, ledger_entry_id: ledgerEntryId });
    return respond(200, { success: true, status: "credited", coins, ledger_entry_id: ledgerEntryId });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unexpected error";
    await logEdgeEvent(admin, {
      functionName: FN,
      level: "error",
      message: `Unhandled error: ${message}`,
      method: req.method,
      path: url.pathname,
      statusCode: 500,
      errorCode: "INTERNAL_ERROR",
      errorStack: err instanceof Error ? err.stack : undefined,
      requestId,
      requestPayload: rawPayload,
    });
    await recordDeadLetter(admin, { functionName: FN, providerCode: P, req, rawPayload, error: message });
    return respond(500, { success: false, status: "rejected", code: "INTERNAL_ERROR", message: "Internal error." });
  }
});
