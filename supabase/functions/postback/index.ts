import { AppError, corsHeaders, jsonResponse } from "../_shared/errors.ts";
import { logEdgeEvent } from "../_shared/logger.ts";
import { getProviderAdapter } from "../_shared/providers.ts";
import { checkRateLimits } from "../_shared/rateLimit.ts";
import {
  getAppConfig,
  getProviderSecret,
  isTrustedReplay,
  recordDeadLetter,
  withRetry,
} from "../_shared/reliability.ts";
import { createAdminClient } from "../_shared/supabase.ts";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function postbackOk(requestId: string, payload: Record<string, unknown>): Response {
  return jsonResponse(200, {
    ...payload,
    meta: {
      request_id: requestId,
      server_time: new Date().toISOString(),
    },
  });
}

function parseProviderFromPath(req: Request): string {
  const url = new URL(req.url);
  const segments = url.pathname.split("/").filter(Boolean);
  const idx = segments.lastIndexOf("postback");
  if (idx >= 0 && segments[idx + 1]) {
    return segments[idx + 1].trim().toLowerCase();
  }
  const qp = url.searchParams.get("provider");
  return qp ? qp.trim().toLowerCase() : "";
}

async function extractRawPayload(req: Request): Promise<Record<string, unknown>> {
  const url = new URL(req.url);
  const queryObj: Record<string, unknown> = {};
  for (const [k, v] of url.searchParams.entries()) {
    queryObj[k] = v;
  }

  const contentType = (req.headers.get("content-type") ?? "").toLowerCase();
  const rawText = await req.text();
  if (!rawText.trim()) {
    return queryObj;
  }

  if (contentType.includes("application/x-www-form-urlencoded")) {
    const formParams = new URLSearchParams(rawText);
    const formObj: Record<string, unknown> = { ...queryObj };
    for (const [k, v] of formParams.entries()) {
      formObj[k] = v;
    }
    return formObj;
  }

  try {
    const parsed = JSON.parse(rawText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ...queryObj, ...(parsed as Record<string, unknown>) };
    }
    return { ...queryObj, raw: parsed };
  } catch {
    return { ...queryObj, raw_text: rawText };
  }
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const requestId = req.headers.get("x-request-id")?.trim() || crypto.randomUUID();
  const url = new URL(req.url);
  const providerCode = parseProviderFromPath(req);
  let adminClient: ReturnType<typeof createAdminClient> | null = null;
  let rawPayload: Record<string, unknown> = {};

  try {
    adminClient = createAdminClient();

    if (req.method !== "POST") {
      await logEdgeEvent(adminClient, {
        functionName: "postback",
        level: "warn",
        message: `Rejected unsupported method ${req.method} for /postback/${providerCode}`,
        context: { method: req.method, provider: providerCode },
        method: req.method,
        path: url.pathname,
        statusCode: 200,
        errorCode: "METHOD_NOT_ALLOWED",
        requestId,
      });
      return postbackOk(requestId, {
        success: false,
        status: "rejected",
        code: "METHOD_NOT_ALLOWED",
        message: "Use POST /postback/:provider",
      });
    }

    rawPayload = await extractRawPayload(req);
    const adapter = getProviderAdapter(providerCode);

    if (!providerCode || !adapter) {
      await logEdgeEvent(adminClient, {
        functionName: "postback",
        level: "warn",
        message: `Unknown postback provider: ${providerCode || "(empty)"}`,
        context: { provider: providerCode },
        method: req.method,
        path: url.pathname,
        statusCode: 200,
        errorCode: "NOT_FOUND",
        requestId,
        requestPayload: rawPayload,
      });
      return postbackOk(requestId, {
        success: false,
        status: "rejected",
        code: "NOT_FOUND",
        message: `Unknown provider: ${providerCode}`,
      });
    }

    const { data: provider, error: providerErr } = await adminClient
      .from("providers")
      .select("id, code, name, type, secret_key, ip_allowlist, is_enabled, config")
      .eq("code", providerCode)
      .eq("is_deleted", false)
      .maybeSingle();

    if (providerErr) {
      throw new AppError(500, "INTERNAL_ERROR", `Failed loading provider: ${providerErr.message}`);
    }

    if (!provider || !provider.is_enabled) {
      await logEdgeEvent(adminClient, {
        functionName: "postback",
        level: "info",
        message: `Ignored postback for disabled/missing provider: ${providerCode}`,
        context: { provider: providerCode, enabled: Boolean(provider?.is_enabled) },
        method: req.method,
        path: url.pathname,
        statusCode: 200,
        errorCode: "PROVIDER_DISABLED",
        requestId,
        requestPayload: rawPayload,
      });
      return postbackOk(requestId, {
        success: false,
        status: "ignored",
        code: "PROVIDER_DISABLED",
        provider: providerCode,
        message: "Provider is disabled.",
      });
    }

    const parsed = adapter.parsePayload(rawPayload, req);
    const txId = parsed.providerTxId || `missing-tx:${requestId}`;
    const candidateUserId = UUID_REGEX.test(parsed.userId) ? parsed.userId : null;
    let validatedUserId: string | null = null;

    // Step 1: Store raw payload BEFORE validation & enforce idempotency atomically via UNIQUE(provider, provider_tx_id).
    // Keep FK user_id NULL until user existence is validated so unknown UUIDs never trigger FK 23503 before raw capture.
    const { data: insertedRows, error: insertErr } = await adminClient
      .from("postback_events")
      .upsert(
        {
          provider_code: providerCode,
          provider_tx_id: txId,
          user_id: null,
          offer_id: parsed.offerId ?? null,
          payout_coins: Number.isFinite(parsed.rawAmount) ? Math.trunc(parsed.rawAmount) : 0,
          raw_payload: rawPayload,
          signature_valid: false,
          status: "received",
        },
        { onConflict: "provider_code,provider_tx_id", ignoreDuplicates: true },
      )
      .select("*");

    if (insertErr) {
      throw new AppError(
        500,
        "INTERNAL_ERROR",
        `Failed inserting postback_events: ${insertErr.message}`,
      );
    }

    let eventRow = insertedRows?.[0];
    if (!eventRow) {
      const { data: existing } = await adminClient
        .from("postback_events")
        .select("*")
        .eq("provider", providerCode)
        .eq("provider_tx_id", txId)
        .maybeSingle();

      await logEdgeEvent(adminClient, {
        functionName: "postback",
        level: "info",
        message: `Duplicate postback ignored (${providerCode}:${txId})`,
        context: {
          provider: providerCode,
          provider_tx_id: txId,
          raw_user_id: parsed.userId || null,
          existing_status: existing?.status ?? "unknown",
        },
        userId: validatedUserId,
        method: req.method,
        path: url.pathname,
        statusCode: 200,
        requestId,
      });

      // A trusted DLQ replay may finish an event that failed mid-processing (still 'received').
      // Crediting is idempotent (ledger key postback:<provider>:<tx>), so this cannot double-pay.
      if (existing && existing.status === "received" && isTrustedReplay(req)) {
        eventRow = existing;
      } else {
        return postbackOk(requestId, {
          success: true,
          status: "duplicate",
          already_processed: true,
          provider: providerCode,
          provider_tx_id: txId,
          existing_status: existing?.status ?? null,
        });
      }
    }

    const rejectEvent = async (code: string, message: string, level: "warn" | "error" = "warn") => {
      await adminClient!
        .from("postback_events")
        .update({
          status: "rejected",
          rejection_reason: `${code}: ${message}`,
          updated_at: new Date().toISOString(),
        })
        .eq("id", eventRow.id);

      await logEdgeEvent(adminClient, {
        functionName: "postback",
        level,
        message: `Postback rejected (${providerCode}:${txId}): ${message}`,
        context: {
          provider: providerCode,
          provider_tx_id: txId,
          raw_user_id: parsed.userId || null,
          code,
          event_id: eventRow.id,
        },
        userId: validatedUserId,
        method: req.method,
        path: url.pathname,
        statusCode: 200,
        errorCode: code,
        requestId,
        requestPayload: rawPayload,
      });

      return postbackOk(requestId, {
        success: false,
        status: "rejected",
        code,
        provider: providerCode,
        provider_tx_id: txId,
        message,
      });
    };

    if (!parsed.providerTxId) {
      return await rejectEvent("VALIDATION_ERROR", "Missing provider transaction ID.");
    }

    // Step 2: Verify signature
    const signatureValid = await adapter.verifySignature(
      parsed,
      rawPayload,
      await getProviderSecret(adminClient, providerCode, provider.secret_key),
      req,
    );
    if (!signatureValid) {
      return await rejectEvent("INVALID_SIGNATURE", "Invalid provider signature.");
    }

    await adminClient
      .from("postback_events")
      .update({ signature_valid: true, updated_at: new Date().toISOString() })
      .eq("id", eventRow.id);

    // Step 3: Validate user exists & status='active'
    if (!candidateUserId) {
      return await rejectEvent("VALIDATION_ERROR", "Invalid or missing user_id UUID.");
    }

    const { data: userRow, error: userErr } = await adminClient
      .from("users")
      .select("id, status")
      .eq("id", candidateUserId)
      .maybeSingle();

    if (userErr) {
      throw new AppError(500, "INTERNAL_ERROR", `Failed loading user: ${userErr.message}`);
    }
    if (!userRow) {
      return await rejectEvent("NOT_FOUND", "User not found.");
    }
    validatedUserId = userRow.id;

    await adminClient
      .from("postback_events")
      .update({ user_id: userRow.id, updated_at: new Date().toISOString() })
      .eq("id", eventRow.id);

    if (userRow.status !== "active") {
      return await rejectEvent(
        "FORBIDDEN",
        `User status is ${userRow.status}, must be active.`,
      );
    }

    // Step 4: Map provider currency/amount to integer coins using provider.config.conversion
    const coins = adapter.mapToCoins(parsed, (provider.config ?? {}) as Record<string, unknown>);
    if (!Number.isInteger(coins) || coins <= 0) {
      return await rejectEvent("INVALID_AMOUNT", "Mapped coin payout must be positive.");
    }

    const ledgerSource = provider.type === "ads" ? "ad_reward" : "offerwall";
    const isReversal = adapter.isReversal(parsed, rawPayload);

    // Step 5: Handle Reversal vs Credit
    if (isReversal) {
      const { data: reversalRes, error: revErr } = await adminClient.rpc(
        "rpc_process_postback_reversal",
        {
          p_user_id: candidateUserId,
          p_amount: coins,
          p_source: ledgerSource,
          p_reference_id: eventRow.id,
          p_idempotency_key: `postback:reversal:${providerCode}:${txId}`,
          p_description: `Postback reversal from ${providerCode} tx ${txId}`,
          p_metadata: {
            provider: providerCode,
            provider_tx_id: txId,
            offer_id: parsed.offerId ?? null,
          },
        },
      );

      if (revErr) {
        throw new AppError(500, "INTERNAL_ERROR", `Reversal failed: ${revErr.message}`);
      }

      const ledgerEntryId = reversalRes?.ledger_entry?.id ?? null;
      await adminClient
        .from("postback_events")
        .update({
          status: "reversed",
          payout_coins: coins,
          ledger_entry_id: ledgerEntryId,
          updated_at: new Date().toISOString(),
        })
        .eq("id", eventRow.id);

      await logEdgeEvent(adminClient, {
        functionName: "postback",
        level: reversalRes?.negative_adjustment_flagged ? "warn" : "info",
        message: `Processed postback reversal (${providerCode}:${txId})`,
        context: {
          provider: providerCode,
          provider_tx_id: txId,
          requested_coins: coins,
          debited_coins: reversalRes?.debited_coins ?? 0,
          shortfall_coins: reversalRes?.shortfall_coins ?? 0,
          negative_adjustment_flagged: Boolean(reversalRes?.negative_adjustment_flagged),
        },
        userId: candidateUserId,
        method: req.method,
        path: url.pathname,
        statusCode: 200,
        requestId,
      });

      return postbackOk(requestId, {
        success: true,
        status: "reversed",
        provider: providerCode,
        provider_tx_id: txId,
        requested_coins: coins,
        debited_coins: reversalRes?.debited_coins ?? 0,
        shortfall_coins: reversalRes?.shortfall_coins ?? 0,
        negative_adjustment_flagged: Boolean(reversalRes?.negative_adjustment_flagged),
        wallet: reversalRes?.wallet ?? null,
      });
    }

    // Step 6: Rate-limit check BEFORE crediting wallet
    const rlConfigRow = { value: await getAppConfig(adminClient, "postback_rate_limits") };

    const providerLimits = ((provider.config as Record<string, unknown>)?.rate_limit ??
      {}) as Record<string, unknown>;
    const globalLimits = (rlConfigRow?.value ?? {}) as Record<string, unknown>;
    const hourlyLimit = Number(providerLimits.hourly_limit ?? globalLimits.hourly_limit ?? 100);
    const dailyLimit = Number(providerLimits.daily_limit ?? globalLimits.daily_limit ?? 500);

    const rlResult = await checkRateLimits(adminClient, candidateUserId, [
      { action: "postback_hourly", windowSeconds: 3600, maxCount: hourlyLimit },
      { action: "postback_daily", windowSeconds: 86400, maxCount: dailyLimit },
    ]);

    if (!rlResult.allowed) {
      return await rejectEvent(
        "RATE_LIMITED",
        `Postback rate limit exceeded on ${rlResult.failedAction} (${rlResult.count}/${rlResult.limit}).`,
      );
    }

    // Step 7: Credit wallet via SQL function credit_wallet()
    const { data: creditRes, error: creditErr } = await withRetry(() => adminClient!.rpc("credit_wallet", {
      p_user_id: candidateUserId,
      p_amount: coins,
      p_source: ledgerSource,
      p_reference_id: eventRow.id,
      p_idempotency_key: `postback:${providerCode}:${txId}`,
      p_description: `Reward from ${providerCode} tx ${txId}`,
      p_metadata: {
        provider: providerCode,
        provider_tx_id: txId,
        offer_id: parsed.offerId ?? null,
      },
    }));

    if (creditErr) {
      throw new AppError(500, "INTERNAL_ERROR", `credit_wallet() failed: ${creditErr.message}`);
    }

    const ledgerEntryId = creditRes?.ledger_entry?.id ?? null;

    await adminClient
      .from("postback_events")
      .update({
        status: "credited",
        payout_coins: coins,
        ledger_entry_id: ledgerEntryId,
        updated_at: new Date().toISOString(),
      })
      .eq("id", eventRow.id);

    // Step 8 (Sprint 4): link conversion to offer_clicks + provider_stats_daily.
    // Step 9 (Sprint 3): mission progress. Both are best-effort: the credit already succeeded.
    const echoedClickId = ["click_id", "cid", "clk", "click", "subid", "sub_id"]
      .map((k) => rawPayload[k])
      .find((v): v is string => typeof v === "string" && v.trim().length > 0);

    if (parsed.offerId || echoedClickId) {
      const { data: linkRes, error: linkErr } = await adminClient.rpc("rpc_link_postback_to_click", {
        p_user_id: candidateUserId,
        p_provider_code: providerCode,
        p_offer_id: parsed.offerId ?? null,
        p_postback_event_id: eventRow.id,
        p_payout_coins: coins,
        p_payout_usd: null,
        p_click_id: echoedClickId ?? null,
      });
      if (linkErr || !linkRes?.linked) {
        await logEdgeEvent(adminClient, {
          functionName: "postback",
          level: "warn",
          message: `Postback ${providerCode}:${txId} not linked to click`,
          context: { error: linkErr?.message ?? null, reason: linkRes?.reason ?? null },
          requestId,
        });
      }
    }

    const missionType = provider.type === "survey"
      ? "complete_survey"
      : provider.type === "offerwall"
      ? "complete_offer"
      : provider.type === "video" || provider.type === "ads"
      ? "watch_video"
      : null;
    if (missionType) {
      const { error: missionErr } = await adminClient.rpc("rpc_update_mission_progress", {
        p_user_id: candidateUserId,
        p_mission_type: missionType,
        p_increment: 1,
      });
      if (missionErr) {
        await logEdgeEvent(adminClient, {
          functionName: "postback",
          level: "warn",
          message: `Mission progress update failed for ${providerCode}:${txId}`,
          context: { error: missionErr.message },
          requestId,
        });
      }
    }

    await logEdgeEvent(adminClient, {
      functionName: "postback",
      level: "info",
      message: `Credited ${coins} coins from ${providerCode} (${txId})`,
      context: {
        provider: providerCode,
        provider_tx_id: txId,
        coins,
        ledger_entry_id: ledgerEntryId,
      },
      userId: candidateUserId,
      method: req.method,
      path: url.pathname,
      statusCode: 200,
      requestId,
    });

    return postbackOk(requestId, {
      success: true,
      status: "credited",
      provider: providerCode,
      provider_tx_id: txId,
      coins,
      ledger_entry_id: ledgerEntryId,
      wallet: creditRes?.wallet ?? null,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unexpected postback error";
    const stack = err instanceof Error ? err.stack : undefined;

    await logEdgeEvent(adminClient, {
      functionName: "postback",
      level: "error",
      message: `Unhandled error in /postback/${providerCode}: ${message}`,
      context: { provider: providerCode },
      method: req.method,
      path: url.pathname,
      statusCode: 200,
      errorCode: "INTERNAL_ERROR",
      errorStack: stack,
      requestId,
      requestPayload: rawPayload,
    });

    // Park it for automatic replay (apps/cron) instead of losing the conversion.
    await recordDeadLetter(adminClient, {
      functionName: "postback",
      providerCode,
      req,
      rawPayload,
      error: message,
    });

    // Constraint: ALWAYS return 200 to provider to prevent retry storms
    return postbackOk(requestId, {
      success: false,
      status: "rejected",
      code: "INTERNAL_ERROR",
      message,
    });
  }
});
