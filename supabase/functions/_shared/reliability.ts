// Reliability helpers for Edge Functions: transient-error retry, per-isolate caches
// (app_config + Vault provider secrets, 5 min TTL) and the postback dead-letter queue.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.49.1";
import { timingSafeEqual } from "node:crypto";

// ── Retry ─────────────────────────────────────────────────────────────────────
const TRANSIENT_PG_CODES = new Set([
  "40001", // serialization_failure
  "40P01", // deadlock_detected
  "55P03", // lock_not_available
  "57014", // query_canceled (statement timeout)
  "57P01", // admin_shutdown
  "53300", // too_many_connections
  "08000", "08003", "08006", "08001", "08004", // connection exceptions
]);

export function isTransientError(err: unknown): boolean {
  if (!err) return false;
  const e = err as { code?: string; message?: string; status?: number; name?: string };
  if (e.code && TRANSIENT_PG_CODES.has(e.code)) return true;
  if (typeof e.status === "number" && (e.status === 429 || e.status >= 500)) return true;
  const msg = (e.message ?? String(err)).toLowerCase();
  return (
    e.name === "TypeError" && msg.includes("fetch") ||
    msg.includes("fetch failed") || msg.includes("network") || msg.includes("timeout") ||
    msg.includes("econnreset") || msg.includes("connection") || msg.includes("503") ||
    msg.includes("502") || msg.includes("504")
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Retries a supabase-js call ({data, error}) on transient failures with exponential backoff
 * + jitter. Safe only for idempotent operations (all crediting RPCs carry idempotency keys).
 */
export async function withRetry<T extends { error: unknown }>(
  fn: () => PromiseLike<T>,
  opts: { attempts?: number; baseMs?: number } = {},
): Promise<T> {
  const attempts = opts.attempts ?? 3;
  const base = opts.baseMs ?? 150;
  let last: T | undefined;
  for (let i = 0; i < attempts; i++) {
    try {
      last = await fn();
      if (!last.error || !isTransientError(last.error) || i === attempts - 1) return last;
    } catch (err) {
      if (!isTransientError(err) || i === attempts - 1) throw err;
    }
    await sleep(base * 2 ** i + Math.floor(Math.random() * base));
  }
  return last as T;
}

// ── Caches (per isolate; warm isolates skip the round trip) ──────────────────
const TTL_MS = 5 * 60 * 1000;
const configCache = new Map<string, { value: unknown; at: number }>();
const secretCache = new Map<string, { value: string | null; at: number }>();

export async function getAppConfig<T = Record<string, unknown>>(
  admin: SupabaseClient,
  key: string,
): Promise<T | null> {
  const hit = configCache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value as T | null;
  const { data, error } = await admin.from("app_config").select("value").eq("key", key).maybeSingle();
  if (error) throw new Error(`app_config.${key}: ${error.message}`);
  const value = (data?.value ?? null) as T | null;
  configCache.set(key, { value, at: Date.now() });
  return value;
}

/** Postback signing secret from Supabase Vault (falls back to a legacy column value if given). */
export async function getProviderSecret(
  admin: SupabaseClient,
  providerCode: string,
  legacy?: string | null,
): Promise<string | null> {
  const hit = secretCache.get(providerCode);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value ?? legacy ?? null;
  const { data, error } = await withRetry(() => admin.rpc("get_provider_secret", { p_code: providerCode }));
  if (error) throw new Error(`get_provider_secret(${providerCode}): ${(error as { message?: string }).message}`);
  const value = (data as string | null) ?? null;
  secretCache.set(providerCode, { value, at: Date.now() });
  return value ?? legacy ?? null;
}

export function __resetCachesForTests(): void {
  configCache.clear();
  secretCache.clear();
}

// ── Dead-letter queue ─────────────────────────────────────────────────────────
export const DLQ_REPLAY_HEADER = "x-jeetyo-dlq-replay";

function safeEqual(a: string, b: string): boolean {
  const ab = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** A replay sent by apps/cron: DLQ header + service-role bearer token. */
export function isTrustedReplay(req: Request): boolean {
  if (!req.headers.get(DLQ_REPLAY_HEADER)) return false;
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const auth = req.headers.get("authorization") ?? "";
  const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  return !!key && !!token && safeEqual(token, key);
}

const FORWARDED_HEADERS = ["content-type", "x-signature", "x-webhook-signature", "x-hub-signature-256"];

/** Stores a failed postback for replay. Never throws; replays never re-enqueue themselves. */
export async function recordDeadLetter(
  admin: SupabaseClient | null,
  input: {
    functionName: "postback" | "ad-reward-callback" | "video-reward-callback" | "unity-ads-callback";
    providerCode: string | null;
    req: Request;
    rawPayload: Record<string, unknown>;
    error: string;
  },
): Promise<void> {
  if (!admin || isTrustedReplay(input.req)) return;
  try {
    const url = new URL(input.req.url);
    const headers: Record<string, string> = {};
    for (const h of FORWARDED_HEADERS) {
      const v = input.req.headers.get(h);
      if (v) headers[h] = v;
    }
    await admin.from("postback_dead_letters").insert({
      function_name: input.functionName,
      provider_code: input.providerCode,
      method: input.req.method,
      path: url.pathname.replace(/^\/functions\/v1/, ""),
      query: url.search,
      body: input.req.method === "POST" ? JSON.stringify(input.rawPayload) : null,
      headers: input.req.method === "POST" ? { ...headers, "content-type": "application/json" } : headers,
      error: input.error.slice(0, 2000),
    });
  } catch (err) {
    console.error("recordDeadLetter failed", err);
  }
}
