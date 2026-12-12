import { AppError } from "../_shared/errors.ts";
import { evaluateFraudScore } from "../_shared/fraud.ts";
import { assertMethod, parseJsonBody, withEdgeHandler } from "../_shared/handler.ts";
import { authenticateUserOrService } from "../_shared/supabase.ts";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface FraudScoreBody extends Record<string, unknown> {
  user_id?: unknown;
}

Deno.serve(
  withEdgeHandler("fraud-score", async (req, ctx) => {
    assertMethod(req, ["POST"]);

    const auth = await authenticateUserOrService(req);
    ctx.setAdminClient(auth.adminClient);
    if (auth.user) {
      ctx.setUserId(auth.user.id);
    }

    const body = await parseJsonBody<FraudScoreBody>(req);
    ctx.setRequestPayload(body);

    if (typeof body.user_id !== "string" || !UUID_REGEX.test(body.user_id.trim())) {
      throw new AppError(
        400,
        "VALIDATION_ERROR",
        "user_id must be a valid UUID.",
      );
    }
    const targetUserId = body.user_id.trim();

    if (auth.authType === "user" && auth.user && auth.user.id !== targetUserId) {
      const { data: caller, error: callerErr } = await auth.adminClient
        .from("users")
        .select("role")
        .eq("id", auth.user.id)
        .maybeSingle();

      if (callerErr) {
        throw new AppError(500, "INTERNAL_ERROR", `Failed verifying caller role: ${callerErr.message}`);
      }

      if (!caller || !["admin", "super_admin"].includes(String(caller.role))) {
        throw new AppError(
          403,
          "FORBIDDEN",
          "You do not have permission to evaluate another user's fraud score.",
        );
      }
    }

    const oneHourAgoIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();

    const [userRes, devicesRes, txCountRes] = await Promise.all([
      auth.adminClient
        .from("users")
        .select("id, created_at")
        .eq("id", targetUserId)
        .maybeSingle(),
      auth.adminClient
        .from("user_devices")
        .select("device_id_hash, is_emulator, is_rooted, is_vpn, fraud_flags")
        .eq("user_id", targetUserId),
      auth.adminClient
        .from("ledger_entries")
        .select("id", { count: "exact", head: true })
        .eq("user_id", targetUserId)
        .gte("created_at", oneHourAgoIso),
    ]);

    if (userRes.error) {
      throw new AppError(500, "INTERNAL_ERROR", `Failed loading user: ${userRes.error.message}`);
    }
    if (!userRes.data) {
      throw new AppError(404, "NOT_FOUND", `User ${targetUserId} not found.`);
    }
    if (devicesRes.error) {
      throw new AppError(500, "INTERNAL_ERROR", `Failed loading user devices: ${devicesRes.error.message}`);
    }
    if (txCountRes.error) {
      throw new AppError(500, "INTERNAL_ERROR", `Failed loading transaction velocity: ${txCountRes.error.message}`);
    }

    const devices = devicesRes.data ?? [];
    const deviceHashes = devices
      .map((d) => d.device_id_hash)
      .filter((h): h is string => typeof h === "string" && h.length > 0);

    let otherAccountCount = 0;
    if (deviceHashes.length > 0) {
      const { data: sharedRows, error: sharedErr } = await auth.adminClient
        .from("user_devices")
        .select("user_id")
        .in("device_id_hash", deviceHashes)
        .neq("user_id", targetUserId);

      if (sharedErr) {
        throw new AppError(500, "INTERNAL_ERROR", `Failed checking multi-account devices: ${sharedErr.message}`);
      }
      otherAccountCount = new Set((sharedRows ?? []).map((r) => String(r.user_id))).size;
    }

    const evaluation = evaluateFraudScore({
      devices,
      otherAccountCount,
      txCountLastHour: txCountRes.count ?? 0,
      accountCreatedAt: String(userRes.data.created_at),
    });

    const evaluatedAt = new Date().toISOString();
    const { error: updateErr } = await auth.adminClient
      .from("users")
      .update({
        fraud_score: evaluation.score,
        updated_at: evaluatedAt,
      })
      .eq("id", targetUserId);

    if (updateErr) {
      throw new AppError(500, "INTERNAL_ERROR", `Failed persisting fraud score: ${updateErr.message}`);
    }

    return {
      user_id: targetUserId,
      score: evaluation.score,
      raw_score: evaluation.raw_score,
      reasons: evaluation.reasons,
      signals: evaluation.signals,
      evaluated_at: evaluatedAt,
    };
  }),
);
