import { Buffer } from "node:buffer";
import { createPublicKey, verify as cryptoVerify } from "node:crypto";

/**
 * Google AdMob rewarded-ad server-side verification (SSV).
 * Spec: https://developers.google.com/admob/android/ssv
 *
 * - Google signs the callback's query string up to (not including) `&signature=`;
 *   `signature` and `key_id` are always the last two parameters, in that order.
 * - Signature: ECDSA P-256 / SHA-256, DER-encoded, web-safe base64.
 * - Public keys: https://gstatic.com/admob/reward/verifier-keys.json
 *   `{ keys: [{ keyId, pem, base64 }] }` (base64 = DER SubjectPublicKeyInfo);
 *   cache ≤ 24 h, keys rotate.
 * - Google retries a failed callback up to 5 times: dedupe on transaction_id.
 *
 * The content is verified exactly as received (raw, still percent-encoded):
 * Google: "Content from the SSV callback should not be modified in any way".
 */
export const ADMOB_VERIFIER_KEYS_URL = "https://gstatic.com/admob/reward/verifier-keys.json";
export const ADMOB_KEYS_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** keyId → base64 DER public key. */
export type AdMobKeys = Map<string, string>;

export interface SsvParts {
  /** Signed bytes: raw query before `&signature=`. */
  content: string;
  /** Web-safe base64 DER signature. */
  signature: string;
  keyId: string;
}

export type SsvResult =
  | { valid: true; keyId: string }
  | { valid: false; reason: "MALFORMED" | "UNKNOWN_KEY" | "BAD_SIGNATURE" | "KEYS_UNAVAILABLE"; keyId?: string };

/** Splits a raw query string (no leading `?`) into signed content, signature and key_id. */
export function splitSsvQuery(rawQuery: string): SsvParts | null {
  const query = rawQuery.startsWith("?") ? rawQuery.slice(1) : rawQuery;
  const marker = "&signature=";
  const idx = query.lastIndexOf(marker);
  if (idx <= 0) {
    return null;
  }
  const content = query.slice(0, idx);
  const tail = query.slice(idx + marker.length); // "<sig>&key_id=<id>"
  const keyMarker = "&key_id=";
  const kIdx = tail.indexOf(keyMarker);
  if (kIdx <= 0) {
    return null;
  }
  const signature = decodeURIComponent(tail.slice(0, kIdx));
  const keyId = decodeURIComponent(tail.slice(kIdx + keyMarker.length).split("&")[0]);
  if (!signature || !/^\d+$/.test(keyId)) {
    return null;
  }
  return { content, signature, keyId };
}

export function parseAdMobKeys(json: unknown): AdMobKeys {
  const keys: AdMobKeys = new Map();
  const list = (json as { keys?: unknown })?.keys;
  if (Array.isArray(list)) {
    for (const k of list) {
      const id = (k as { keyId?: unknown })?.keyId;
      const b64 = (k as { base64?: unknown })?.base64;
      if ((typeof id === "number" || typeof id === "string") && typeof b64 === "string" && b64.length > 0) {
        keys.set(String(id), b64);
      }
    }
  }
  return keys;
}

/** Verifies [parts] against [keys]; never throws. */
export function verifySsvParts(parts: SsvParts, keys: AdMobKeys): SsvResult {
  const b64 = keys.get(parts.keyId);
  if (!b64) {
    return { valid: false, reason: "UNKNOWN_KEY", keyId: parts.keyId };
  }
  try {
    const key = createPublicKey({ key: Buffer.from(b64, "base64"), format: "der", type: "spki" });
    const sig = Buffer.from(parts.signature.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    const ok = cryptoVerify("sha256", Buffer.from(parts.content, "utf8"), { key, dsaEncoding: "der" }, sig);
    return ok ? { valid: true, keyId: parts.keyId } : { valid: false, reason: "BAD_SIGNATURE", keyId: parts.keyId };
  } catch {
    return { valid: false, reason: "BAD_SIGNATURE", keyId: parts.keyId };
  }
}

type FetchFn = (url: string) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

/** Per-isolate key cache (≤ 24 h) with one forced refresh on an unknown key_id. */
export class AdMobKeyCache {
  private keys: AdMobKeys = new Map();
  private fetchedAt = 0;
  private readonly fetchFn: FetchFn;
  private readonly now: () => number;
  private readonly url: string;

  constructor(
    fetchFn: FetchFn = (u) => fetch(u),
    now: () => number = () => Date.now(),
    url: string = ADMOB_VERIFIER_KEYS_URL,
  ) {
    this.fetchFn = fetchFn;
    this.now = now;
    this.url = url;
  }

  async get(force = false): Promise<AdMobKeys> {
    const stale = this.now() - this.fetchedAt > ADMOB_KEYS_MAX_AGE_MS;
    if (force || stale || this.keys.size === 0) {
      const res = await this.fetchFn(this.url);
      if (!res.ok) {
        throw new Error("AdMob verifier keys unavailable");
      }
      const parsed = parseAdMobKeys(await res.json());
      if (parsed.size === 0) {
        throw new Error("AdMob verifier keys empty");
      }
      this.keys = parsed;
      this.fetchedAt = this.now();
    }
    return this.keys;
  }
}

const defaultCache = new AdMobKeyCache();

/** Full check for a raw callback query string. */
export async function verifyAdMobSsv(rawQuery: string, cache: AdMobKeyCache = defaultCache): Promise<SsvResult> {
  const parts = splitSsvQuery(rawQuery);
  if (!parts) {
    return { valid: false, reason: "MALFORMED" };
  }
  try {
    let result = verifySsvParts(parts, await cache.get());
    if (!result.valid && result.reason === "UNKNOWN_KEY") {
      result = verifySsvParts(parts, await cache.get(true)); // key rotated
    }
    return result;
  } catch {
    return { valid: false, reason: "KEYS_UNAVAILABLE", keyId: parts.keyId };
  }
}
