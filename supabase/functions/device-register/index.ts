import { AppError } from "../_shared/errors.ts";
import { computeDeviceFlags } from "../_shared/fraud.ts";
import { assertMethod, parseJsonBody, withEdgeHandler } from "../_shared/handler.ts";
import { authenticateUser } from "../_shared/supabase.ts";

const ALLOWED_PLATFORMS = new Set(["android", "ios", "web"]);

interface DeviceRegisterBody extends Record<string, unknown> {
  device_id_hash?: unknown;
  platform?: unknown;
  model?: unknown;
  os_version?: unknown;
  app_version?: unknown;
  is_emulator?: unknown;
  is_rooted?: unknown;
  is_vpn?: unknown;
}

function extractClientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  const cfIp = req.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  return "0.0.0.0";
}

function isValidInet(ip: string): boolean {
  const ipv4 = /^(25[0-5]|2[0-4]\d|[01]?\d\d?)(\.(25[0-5]|2[0-4]\d|[01]?\d\d?)){3}$/;
  const ipv6 = /^[0-9a-fA-F:]+$/;
  return ipv4.test(ip) || (ip.includes(":") && ipv6.test(ip));
}

async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function optionalTrimmedString(val: unknown, field: string, maxLen: number): string | null {
  if (val === undefined || val === null) return null;
  if (typeof val !== "string") {
    throw new AppError(400, "VALIDATION_ERROR", `${field} must be a string.`);
  }
  const trimmed = val.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen) {
    throw new AppError(400, "VALIDATION_ERROR", `${field} exceeds max length of ${maxLen}.`);
  }
  return trimmed;
}

function optionalBoolean(val: unknown, field: string): boolean {
  if (val === undefined || val === null) return false;
  if (typeof val !== "boolean") {
    throw new AppError(400, "VALIDATION_ERROR", `${field} must be a boolean.`);
  }
  return val;
}

Deno.serve(
  withEdgeHandler("device-register", async (req, ctx) => {
    assertMethod(req, ["POST"]);

    const { user, adminClient } = await authenticateUser(req);
    ctx.setUserId(user.id);
    ctx.setAdminClient(adminClient);

    const body = await parseJsonBody<DeviceRegisterBody>(req);
    ctx.setRequestPayload(body);

    if (typeof body.device_id_hash !== "string" || body.device_id_hash.trim().length < 8) {
      throw new AppError(
        400,
        "VALIDATION_ERROR",
        "device_id_hash must be a non-empty string (min 8 chars).",
      );
    }
    const deviceIdHash = body.device_id_hash.trim().toLowerCase();
    if (deviceIdHash.length > 128) {
      throw new AppError(400, "VALIDATION_ERROR", "device_id_hash exceeds 128 characters.");
    }

    if (typeof body.platform !== "string" || !ALLOWED_PLATFORMS.has(body.platform.trim().toLowerCase())) {
      throw new AppError(
        400,
        "VALIDATION_ERROR",
        "platform must be one of: android, ios, web.",
      );
    }
    const platform = body.platform.trim().toLowerCase();

    const model = optionalTrimmedString(body.model, "model", 120);
    const osVersion = optionalTrimmedString(body.os_version, "os_version", 64);
    const appVersion = optionalTrimmedString(body.app_version, "app_version", 64);
    const isEmulator = optionalBoolean(body.is_emulator, "is_emulator");
    const isRooted = optionalBoolean(body.is_rooted, "is_rooted");
    const isVpn = optionalBoolean(body.is_vpn, "is_vpn");

    const clientIp = extractClientIp(req);
    const ipSalt = Deno.env.get("IP_HASH_SALT")?.trim() || Deno.env.get("SUPABASE_ANON_KEY")?.slice(0, 32) || "jeetyo-ip-salt";
    const ipHash = await sha256Hex(`${clientIp}:${ipSalt}`);

    const { count: otherAccountCount, error: countErr } = await adminClient
      .from("user_devices")
      .select("id", { count: "exact", head: true })
      .eq("device_id_hash", deviceIdHash)
      .neq("user_id", user.id);

    if (countErr) {
      throw new AppError(500, "INTERNAL_ERROR", `Failed checking device uniqueness: ${countErr.message}`);
    }

    const fraudFlags = computeDeviceFlags({
      isEmulator,
      isRooted,
      isVpn,
      otherAccountCount: otherAccountCount ?? 0,
    });
    const isFlagged = fraudFlags.length > 0;
    const nowIso = new Date().toISOString();

    const { error: upsertErr } = await adminClient
      .from("user_devices")
      .upsert(
        {
          user_id: user.id,
          device_id_hash: deviceIdHash,
          platform,
          model,
          device_model: model,
          os_version: osVersion,
          app_version: appVersion,
          is_emulator: isEmulator,
          is_rooted: isRooted,
          is_vpn: isVpn,
          ip_hash: ipHash,
          fraud_flags: fraudFlags,
          is_flagged: isFlagged,
          last_ip: isValidInet(clientIp) ? clientIp : null,
          last_seen_at: nowIso,
        },
        { onConflict: "user_id,device_id_hash" },
      );

    if (upsertErr) {
      throw new AppError(500, "INTERNAL_ERROR", `Failed upserting device_registry: ${upsertErr.message}`);
    }

    const { data: device, error: fetchErr } = await adminClient
      .from("device_registry")
      .select(
        "id, user_id, device_id_hash, platform, model, os_version, app_version, is_emulator, is_rooted, is_vpn, ip_hash, fraud_flags, is_flagged, last_seen_at, created_at",
      )
      .eq("user_id", user.id)
      .eq("device_id_hash", deviceIdHash)
      .single();

    if (fetchErr || !device) {
      throw new AppError(
        500,
        "INTERNAL_ERROR",
        `Failed reading registered device: ${fetchErr?.message ?? "not found"}`,
      );
    }

    return {
      device,
      fraud_flags: fraudFlags,
      is_flagged: isFlagged,
      multi_account_detected: (otherAccountCount ?? 0) > 0,
    };
  }),
);
