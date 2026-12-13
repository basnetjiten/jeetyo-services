import { AppError, corsHeaders, jsonResponse } from "../_shared/errors.ts";
import { logEdgeEvent } from "../_shared/logger.ts";
import { verifyAdMobSsv } from "../_shared/admob_ssv.ts";
import { checkRateLimits } from "../_shared/rateLimit.ts";
import { getAppConfig, recordDeadLetter, withRetry } from "../_shared/reliability.ts";
import { createAdminClient } from "../_shared/supabase.ts";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function callbackOk(requestId: string, payload: Record<string, unknown>): Response {
  return jsonResponse(200, {
    ...payload,
    meta: {
      request_id: requestId,
      server_time: new Date().toISOString(),
    },
  });
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const requestId = req.headers.get("x-request-id")?.trim() || crypto.randomUUID();
  const url = new URL(req.url);
  const qp = url.searchParams;
  const rawPayload: Record<string, unknown> = Object.fromEntries(qp.entries());
  let adminClient: ReturnType<typeof createAdminClient> | null = null;

  try {
    adminClient = createAdminClient();

    if (req.method !== "GET") {
      await logEdgeEvent(adminClient, {
        functionName: "ad-reward-callback",
        level: "warn",
        message: `Rejected unsupported method ${req.method} for /ad-reward-callback`,
        context: { method: req.method },
        method: req.method,
        path: url.pathname,
        statusCode: 200,
        errorCode: "METHOD_NOT_ALLOWED",
        requestId,
      });
      return callbackOk(requestId, {
        success: false,
        status: "rejected",
        code: "METHOD_NOT_ALLOWED",
        message: "Use GET /ad-reward-callback",
      });
    }

    const adNetwork = qp.get("ad_network")?.trim() ?? "";
    const adUnit = qp.get("ad_unit")?.trim() ?? "";
    const rewardAmountRaw = Number(qp.get("reward_amount") ?? "0");
    const rewardItem = qp.get("reward_item")?.trim() ?? "";
    const timestamp = qp.get("timestamp")?.trim() ?? "";
    const transactionId = qp.get("transaction_id")?.trim() ?? "";
    const userId = qp.get("user_id")?.trim() ?? "";
    const signature = qp.get("signature")?.trim() ?? "";
    const keyId = qp.get("key_id")?.trim() ?? "";
    // The app sends `custom_data=nonce:<uuid>` (one per ad). It is covered by the
    // SSV signature, so it is only trusted after verifyAdMobSsv() passes.
    const customData = qp.get("custom_data")?.trim() ?? "";
    const nonceMatch = /^nonce:([0-9a-f-]{36})$/i.exec(customData);
    const claimNonce = nonceMatch && UUID_REGEX.test(nonceMatch[1]) ? nonceMatch[1].toLowerCase() : null;
    // `claim:<uuid>`: the ad was watched to claim a held game/reward win
    // (POST /v1/rewards/:id/claim issued the nonce). It credits that reward,
    // not a streak shield. See migration 20261212130000_rewards_claimed_via_ads.
    const rewardMatch = /^claim:([0-9a-f-]{36})$/i.exec(customData);
    const rewardNonce = rewardMatch && UUID_REGEX.test(rewardMatch[1]) ? rewardMatch[1].toLowerCase() : null;
    // `chance:<uuid>`: the ad was watched for one extra play of a limited game
    // (POST /v1/chances/:game/start issued the nonce). See migration
    // 20261212160000_bonus_chances_via_ads.
    const chanceMatch = /^chance:([0-9a-f-]{36})$/i.exec(customData);
    const chanceNonce = chanceMatch && UUID_REGEX.test(chanceMatch[1]) ? chanceMatch[1].toLowerCase() : null;

    const candidateUserId = UUID_REGEX.test(userId) ? userId : null;
    let validatedUserId: string | null = null;
    const txId = transactionId || `missing-tx:${requestId}`;

    const [providerRes, rateConfigRes] = await Promise.all([
      adminClient
        .from("providers")
        .select("id, code, is_enabled, secret_key, config")
        .eq("code", "admob")
        .eq("is_deleted", false)
        .maybeSingle(),
      adminClient
        .from("app_config")
        .select("value")
        .eq("key", "ad_reward_rules")
        .maybeSingle(),
    ]);

    if (providerRes.error) {
      throw new AppError(
        500,
        "INTERNAL_ERROR",
        `Failed loading admob provider: ${providerRes.error.message}`,
      );
    }

    const provider = providerRes.data;
    // A missing provider row is treated as disabled: never credit by default.
    if (!provider || !provider.is_enabled) {
      await logEdgeEvent(adminClient, {
        functionName: "ad-reward-callback",
        level: "info",
        message: "Ignored AdMob SSV callback because admob provider is disabled",
        context: { transaction_id: txId, raw_user_id: userId || null },
        userId: validatedUserId,
        method: req.method,
        path: url.pathname,
        statusCode: 200,
        errorCode: "PROVIDER_DISABLED",
        requestId,
        requestPayload: rawPayload,
      });
      return callbackOk(requestId, {
        success: false,
        status: "ignored",
        code: "PROVIDER_DISABLED",
        provider: "admob",
      });
    }

    // Store raw payload BEFORE validation + enforce idempotency via UNIQUE(provider='admob', provider_tx_id).
    // Keep FK user_id NULL until user existence is verified so unknown UUIDs never trigger FK 23503.
    const { data: insertedRows, error: insertErr } = await adminClient
      .from("postback_events")
      .upsert(
        {
          provider_code: "admob",
          provider_tx_id: txId,
          user_id: null,
          offer_id: adUnit || null,
          payout_coins: Number.isFinite(rewardAmountRaw) ? Math.trunc(rewardAmountRaw) : 0,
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
        `Failed inserting AdMob postback_event: ${insertErr.message}`,
      );
    }

    if (!insertedRows || insertedRows.length === 0) {
      const { data: existing } = await adminClient
        .from("postback_events")
        .select("id, status, payout_coins")
        .eq("provider_code", "admob")
        .eq("provider_tx_id", txId)
        .maybeSingle();

      await logEdgeEvent(adminClient, {
        functionName: "ad-reward-callback",
        level: "info",
        message: `Duplicate AdMob SSV callback ignored (${txId})`,
        context: {
          transaction_id: txId,
          raw_user_id: userId || null,
          existing_status: existing?.status ?? "unknown",
        },
        userId: validatedUserId,
        method: req.method,
        path: url.pathname,
        statusCode: 200,
        requestId,
      });

      return callbackOk(requestId, {
        success: true,
        status: "duplicate",
        already_processed: true,
        provider: "admob",
        transaction_id: txId,
        existing_status: existing?.status ?? null,
      });
    }

    const eventRow = insertedRows[0];

    // Settles the app's pending ad_reward_claims row (matched by nonce), or records
    // one when the app never reported the ad. Only called once the user is verified.
    // Never fails the callback: history is secondary to the grant itself.
    const settleClaim = async (status: "granted" | "capped" | "rejected", reason?: string) => {
      if (!validatedUserId || rewardNonce || chanceNonce) return;
      const settled = {
        status,
        transaction_id: transactionId || null,
        ad_network: adNetwork || null,
        reject_reason: reason ?? null,
        settled_at: new Date().toISOString(),
      };
      try {
        if (claimNonce) {
          const { data: updated, error } = await adminClient!
            .from("ad_reward_claims")
            .update(settled)
            .eq("user_id", validatedUserId)
            .eq("nonce", claimNonce)
            .eq("status", "pending")
            .select("id");
          if (error) throw error;
          if (updated && updated.length > 0) return;
        }
        const { error: insertClaimErr } = await adminClient!
          .from("ad_reward_claims")
          .upsert(
            { user_id: validatedUserId, nonce: claimNonce, ...settled },
            { onConflict: "transaction_id", ignoreDuplicates: true },
          );
        if (insertClaimErr) throw insertClaimErr;
      } catch (claimErr) {
        await logEdgeEvent(adminClient, {
          functionName: "ad-reward-callback",
          level: "warn",
          message: `Could not settle ad_reward_claims (${txId}): ${
            claimErr instanceof Error ? claimErr.message : String((claimErr as { message?: string })?.message ?? claimErr)
          }`,
          context: { transaction_id: txId, nonce: claimNonce, status },
          userId: validatedUserId,
          method: req.method,
          path: url.pathname,
          statusCode: 200,
          requestId,
        });
      }
    };

    const rejectEvent = async (code: string, message: string) => {
      await adminClient!
        .from("postback_events")
        .update({
          status: "rejected",
          rejection_reason: `${code}: ${message}`,
          updated_at: new Date().toISOString(),
        })
        .eq("id", eventRow.id);

      await settleClaim("rejected", code);

      await logEdgeEvent(adminClient, {
        functionName: "ad-reward-callback",
        level: "warn",
        message: `AdMob SSV rejected (${txId}): ${message}`,
        context: {
          transaction_id: txId,
          raw_user_id: userId || null,
          code,
          ad_network: adNetwork,
          ad_unit: adUnit,
        },
        userId: validatedUserId,
        method: req.method,
        path: url.pathname,
        statusCode: 200,
        errorCode: code,
        requestId,
        requestPayload: rawPayload,
      });

      return callbackOk(requestId, {
        success: false,
        status: "rejected",
        code,
        provider: "admob",
        transaction_id: txId,
        message,
      });
    };

    if (!transactionId) {
      return await rejectEvent("VALIDATION_ERROR", "transaction_id is required.");
    }

    // Google ECDSA (P-256/SHA-256) over the raw query string before `&signature=`,
    // with Google's rotating public keys (see _shared/admob_ssv.ts).
    const ssv = await verifyAdMobSsv(url.search);
    const sigValid = ssv.valid;

    if (!sigValid) {
      return await rejectEvent(
        "INVALID_SIGNATURE",
        `Invalid AdMob SSV signature (${ssv.valid ? "" : ssv.reason}).`,
      );
    }

    await adminClient
      .from("postback_events")
      .update({ signature_valid: true, updated_at: new Date().toISOString() })
      .eq("id", eventRow.id);

    if (!candidateUserId) {
      return await rejectEvent("VALIDATION_ERROR", "user_id must be a valid UUID.");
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

    if (rewardNonce) {
      // No ad rate limit here: every claim needs a held reward, which the games
      // already bound, and the settle is idempotent (one credit per reward).
      const { data: settled, error: settleErr } = await withRetry(() =>
        adminClient!.rpc("rpc_reward_claim_settle", {
          p_user_id: candidateUserId,
          p_nonce: rewardNonce,
          p_ad_transaction_id: transactionId,
          p_ad_network: adNetwork || null,
        })
      );
      if (settleErr) {
        if (/^NOT_FOUND/.test(settleErr.message ?? "")) {
          return await rejectEvent("NOT_FOUND", "Reward claim attempt not found.");
        }
        throw new AppError(500, "INTERNAL_ERROR", `rpc_reward_claim_settle() failed: ${settleErr.message}`);
      }
      const reward = (settled?.reward ?? {}) as { id?: string; amount?: number; source?: string };
      const replayed = settled?.replayed === true;

      await adminClient
        .from("postback_events")
        .update({
          status: "credited",
          payout_coins: replayed ? 0 : Number(reward.amount ?? 0),
          updated_at: new Date().toISOString(),
        })
        .eq("id", eventRow.id);

      await logEdgeEvent(adminClient, {
        functionName: "ad-reward-callback",
        level: "info",
        message: `Reward claim settled for tx ${transactionId}: ${reward.id ?? "?"}${replayed ? " (already claimed)" : ""}`,
        context: {
          transaction_id: transactionId,
          ad_network: adNetwork,
          ad_unit: adUnit,
          reward_id: reward.id ?? null,
          source: reward.source ?? null,
          amount: reward.amount ?? null,
          replayed,
        },
        userId: candidateUserId,
        method: req.method,
        path: url.pathname,
        statusCode: 200,
        requestId,
      });

      return callbackOk(requestId, {
        success: true,
        status: "credited",
        provider: "admob",
        transaction_id: transactionId,
        reward_id: reward.id ?? null,
        coins: replayed ? 0 : Number(reward.amount ?? 0),
        replayed,
      });
    }

    if (chanceNonce) {
      // Bounded by app_config.bonus_chance_rules.max_per_day at start; the
      // settle is idempotent (one chance per attempt).
      const { data: granted, error: chanceErr } = await withRetry(() =>
        adminClient!.rpc("rpc_bonus_chance_settle", {
          p_user_id: candidateUserId,
          p_nonce: chanceNonce,
          p_ad_transaction_id: transactionId,
          p_ad_network: adNetwork || null,
        })
      );
      if (chanceErr) {
        if (/^NOT_FOUND/.test(chanceErr.message ?? "")) {
          return await rejectEvent("NOT_FOUND", "Chance attempt not found.");
        }
        throw new AppError(500, "INTERNAL_ERROR", `rpc_bonus_chance_settle() failed: ${chanceErr.message}`);
      }
      const replayed = granted?.replayed === true;

      await adminClient
        .from("postback_events")
        .update({ status: "credited", payout_coins: 0, updated_at: new Date().toISOString() })
        .eq("id", eventRow.id);

      await logEdgeEvent(adminClient, {
        functionName: "ad-reward-callback",
        level: "info",
        message: `Extra chance granted for tx ${transactionId}: ${granted?.game ?? "?"}${replayed ? " (replayed)" : ""}`,
        context: {
          transaction_id: transactionId,
          ad_network: adNetwork,
          ad_unit: adUnit,
          game: granted?.game ?? null,
          granted_today: granted?.granted_today ?? null,
          replayed,
        },
        userId: candidateUserId,
        method: req.method,
        path: url.pathname,
        statusCode: 200,
        requestId,
      });

      return callbackOk(requestId, {
        success: true,
        status: "chance_granted",
        provider: "admob",
        transaction_id: transactionId,
        game: granted?.game ?? null,
        replayed,
      });
    }

    // Rate limits: 10/hour, 50/day from app_config.ad_reward_rules
    const rules = (rateConfigRes.data?.value ?? {}) as Record<string, unknown>;
    const hourlyLimit = Number(rules.hourly_limit ?? 10);
    const dailyLimit = Number(rules.daily_limit ?? 50);

    const rlResult = await checkRateLimits(adminClient, candidateUserId, [
      { action: "ad_reward_hourly", windowSeconds: 3600, maxCount: hourlyLimit },
      { action: "ad_reward_daily", windowSeconds: 86400, maxCount: dailyLimit },
    ]);

    if (!rlResult.allowed) {
      return await rejectEvent(
        "RATE_LIMITED",
        `Ad reward limit exceeded on ${rlResult.failedAction} (${rlResult.count}/${rlResult.limit}).`,
      );
    }

    // Non-cash reward only (AdMob policy: no rewards redeemable for cash / gift cards;
    // Jeetyo coins are withdrawable). One verified ad = one streak shield, capped by
    // app_config.ad_config.max_streak_shields. Idempotent on transaction_id.
    const { data: grant, error: grantErr } = await withRetry(() =>
      adminClient!.rpc("rpc_grant_ad_streak_shield", {
        p_user_id: candidateUserId,
        p_transaction_id: transactionId,
        p_ad_network: adNetwork || null,
      })
    );

    if (grantErr) {
      throw new AppError(500, "INTERNAL_ERROR", `rpc_grant_ad_streak_shield() failed: ${grantErr.message}`);
    }

    await adminClient
      .from("postback_events")
      .update({
        status: "credited",
        payout_coins: 0,
        updated_at: new Date().toISOString(),
      })
      .eq("id", eventRow.id);

    await settleClaim(grant?.status === "capped" ? "capped" : "granted");

    await logEdgeEvent(adminClient, {
      functionName: "ad-reward-callback",
      level: "info",
      message: `Ad perk for tx ${transactionId}: ${grant?.status ?? "unknown"}`,
      context: {
        transaction_id: transactionId,
        ad_network: adNetwork,
        ad_unit: adUnit,
        reward_item: rewardItem,
        reward_amount: rewardAmountRaw,
        timestamp,
        key_id: keyId,
        perk: grant,
      },
      userId: candidateUserId,
      method: req.method,
      path: url.pathname,
      statusCode: 200,
      requestId,
    });

    return callbackOk(requestId, {
      success: true,
      status: grant?.status === "capped" ? "capped" : "credited",
      provider: "admob",
      transaction_id: transactionId,
      perk: "streak_shield",
      granted: grant?.granted ?? 0,
      streak_shields: grant?.streak_shields ?? null,
      replayed: grant?.replayed ?? false,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unexpected AdMob SSV error";
    await logEdgeEvent(adminClient, {
      functionName: "ad-reward-callback",
      level: "error",
      message: `Unhandled error in /ad-reward-callback: ${message}`,
      method: req.method,
      path: url.pathname,
      statusCode: 200,
      errorCode: "INTERNAL_ERROR",
      errorStack: err instanceof Error ? err.stack : undefined,
      requestId,
      requestPayload: rawPayload,
    });

    await recordDeadLetter(adminClient, {
      functionName: "ad-reward-callback",
      providerCode: "admob",
      req,
      rawPayload,
      error: message,
    });

    return callbackOk(requestId, {
      success: false,
      status: "rejected",
      code: "INTERNAL_ERROR",
      message,
    });
  }
});
