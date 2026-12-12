// Unity Ads server-to-server (S2S) redeem callbacks.
// Spec: https://docs.unity.com/ads/en-us/manual/ImplementingS2SRedeemCallbacks
//
//   GET <callback_url>?<your params>&sid=<serverId>&oid=<offer id>&hmac=<signature>
//
// - `sid`  = the value the app set with PlayerMetaData.setServerId (our users.id UUID)
// - `oid`  = unique offer id from Unity (our idempotency key)
// - `hmac` = HMAC-MD5(secret, "k1=v1,k2=v2,…") over every param except `hmac`, keys sorted
//            alphabetically, values URL-decoded, lowercase hex
// Success = HTTP 200 with body "1". Anything else is a failure for Unity.
import { createHmac } from "node:crypto";
import { safeHexEquals } from "./providers.ts";

export const UNITY_PROVIDER_CODE = "unity";

export interface UnityCallback {
  sid: string;
  oid: string;
  hmac: string;
  params: Record<string, string>;
}

export function parseUnityCallback(searchParams: URLSearchParams): UnityCallback {
  const params: Record<string, string> = {};
  for (const [k, v] of searchParams.entries()) params[k] = v;
  return {
    sid: (params.sid ?? "").trim(),
    oid: (params.oid ?? "").trim(),
    hmac: (params.hmac ?? "").trim(),
    params,
  };
}

/** The exact string Unity signs: every param but `hmac`, sorted by key, `key=value` joined by commas. */
export function unitySignatureBase(params: Record<string, string>): string {
  return Object.keys(params)
    .filter((k) => k !== "hmac")
    .sort()
    .map((k) => `${k}=${params[k] ?? ""}`)
    .join(",");
}

export function unityHmac(params: Record<string, string>, secret: string): string {
  return createHmac("md5", secret).update(unitySignatureBase(params)).digest("hex");
}

export function verifyUnitySignature(cb: UnityCallback, secret: string | null): boolean {
  if (!secret || !cb.hmac) return false;
  return safeHexEquals(unityHmac(cb.params, secret), cb.hmac);
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.trim().split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

/** True when `ip` matches an entry of the allowlist: an exact IP or an IPv4 CIDR (`1.2.3.0/24`). */
export function ipAllowed(ip: string, allowlist: string[]): boolean {
  const target = ip.trim();
  if (!target) return false;
  const targetInt = ipv4ToInt(target);
  for (const raw of allowlist) {
    const entry = raw.trim();
    if (!entry) continue;
    if (!entry.includes("/")) {
      if (entry === target) return true;
      continue;
    }
    const [base, bitsRaw] = entry.split("/");
    const bits = Number(bitsRaw);
    const baseInt = ipv4ToInt(base);
    if (targetInt === null || baseInt === null || !Number.isInteger(bits) || bits < 0 || bits > 32) continue;
    // JS bitwise ops are signed 32-bit; compare network prefixes by division instead.
    const block = 2 ** (32 - bits);
    if (Math.floor(targetInt / block) === Math.floor(baseInt / block)) return true;
  }
  return false;
}

/** Coins for one rewarded view: provider config override, else app_config.ad_config.rewarded_coins. */
export function unityRewardCoins(
  providerConfig: Record<string, unknown> | null | undefined,
  adConfig: Record<string, unknown> | null | undefined,
): number {
  const fromProvider = Number(providerConfig?.reward_coins);
  if (Number.isInteger(fromProvider) && fromProvider > 0) return fromProvider;
  const fromAdConfig = Number(adConfig?.rewarded_coins);
  if (Number.isInteger(fromAdConfig) && fromAdConfig > 0) return fromAdConfig;
  return 0;
}
