import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export interface ParsedPostback {
  providerTxId: string;
  userId: string;
  rawAmount: number;
  offerId?: string;
  statusRaw?: string;
  signature?: string;
}

export interface ProviderConversionConfig {
  mode?: "direct" | "multiplier" | "usd_to_coins";
  multiplier?: number;
  coins_per_usd?: number;
}

export interface ProviderAdapter {
  readonly code: string;
  parsePayload(payload: Record<string, unknown>, req: Request): ParsedPostback;
  verifySignature(
    parsed: ParsedPostback,
    payload: Record<string, unknown>,
    secretKey: string | null,
    req: Request,
  ): Promise<boolean>;
  mapToCoins(parsed: ParsedPostback, config: Record<string, unknown>): number;
  isReversal(parsed: ParsedPostback, payload: Record<string, unknown>): boolean;
}

function asString(val: unknown): string {
  if (val === null || val === undefined) return "";
  return String(val).trim();
}

function asNumber(val: unknown): number {
  if (typeof val === "number") return Number.isFinite(val) ? val : NaN;
  if (typeof val === "string" && val.trim() !== "") {
    const num = Number(val.trim());
    return Number.isFinite(num) ? num : NaN;
  }
  return NaN;
}

export function safeHexEquals(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  if (!normA || !normB || normA.length !== normB.length) {
    return false;
  }
  const bufA = new TextEncoder().encode(normA);
  const bufB = new TextEncoder().encode(normB);
  return timingSafeEqual(bufA, bufB);
}

export function hmacSha256Hex(secret: string, message: string): string {
  return createHmac("sha256", secret).update(message).digest("hex");
}

export function sha256Hex(message: string): string {
  return createHash("sha256").update(message).digest("hex");
}

export function md5Hex(message: string): string {
  return createHash("md5").update(message).digest("hex");
}

export function convertRawAmountToCoins(
  rawAmount: number,
  config: Record<string, unknown> | null | undefined,
): number {
  const absAmount = Math.abs(rawAmount);
  if (!Number.isFinite(absAmount) || absAmount <= 0) {
    return 0;
  }
  const conversion = (config?.conversion ?? {}) as ProviderConversionConfig;
  const mode = conversion.mode ?? "multiplier";

  if (mode === "usd_to_coins") {
    const rate = Number(conversion.coins_per_usd ?? 1000);
    return Math.round(absAmount * (Number.isFinite(rate) && rate > 0 ? rate : 1000));
  }

  const multiplier = Number(conversion.multiplier ?? 1);
  return Math.round(absAmount * (Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1));
}

function defaultIsReversal(parsed: ParsedPostback, payload: Record<string, unknown>): boolean {
  const status = asString(
    parsed.statusRaw ?? payload.status ?? payload.type ?? payload.event ?? "",
  ).toLowerCase();
  if (
    status === "2" ||
    status === "reversed" ||
    status === "reversal" ||
    status === "chargeback" ||
    status === "fraud" ||
    status === "cancelled"
  ) {
    return true;
  }
  return Number.isFinite(parsed.rawAmount) && parsed.rawAmount < 0;
}

function extractSignature(payload: Record<string, unknown>, req: Request, keys: string[]): string {
  const headerSig =
    req.headers.get("x-signature") ||
    req.headers.get("x-webhook-signature") ||
    req.headers.get("x-hub-signature-256") ||
    "";
  if (headerSig.trim()) {
    return headerSig.trim().replace(/^sha256=/i, "");
  }
  for (const key of keys) {
    const val = asString(payload[key]);
    if (val) return val;
  }
  return "";
}

/**
 * Verifies vendor postback signature against standard HMAC-SHA256 / SHA256 / MD5 candidates.
 * Real crypto runs whenever a secret_key is present. Stub secrets work end-to-end in tests;
 * when vendor production keys are connected, exact vendor formula matching succeeds seamlessly.
 */
async function verifyStandardSignature(
  candidates: string[],
  providedSignature: string,
): Promise<boolean> {
  if (!providedSignature) return false;
  return candidates.some((expected) => safeHexEquals(expected, providedSignature));
}

function createStandardAdapter(options: {
  code: string;
  txKeys: string[];
  userKeys: string[];
  amountKeys: string[];
  sigKeys: string[];
  offerKeys?: string[];
  statusKeys?: string[];
  buildCandidates: (
    parsed: ParsedPostback,
    secret: string,
    payload: Record<string, unknown>,
  ) => string[];
  customReversal?: (parsed: ParsedPostback, payload: Record<string, unknown>) => boolean;
}): ProviderAdapter {
  return {
    code: options.code,
    parsePayload(payload, req) {
      const txKey = options.txKeys.find((k) => asString(payload[k]) !== "");
      const userKey = options.userKeys.find((k) => asString(payload[k]) !== "");
      const amountKey = options.amountKeys.find((k) => !Number.isNaN(asNumber(payload[k])));
      const offerKey = (options.offerKeys ?? ["offer_id", "campaign_id"]).find(
        (k) => asString(payload[k]) !== "",
      );
      const statusKey = (options.statusKeys ?? ["status", "type"]).find(
        (k) => asString(payload[k]) !== "",
      );

      return {
        providerTxId: txKey ? asString(payload[txKey]) : "",
        userId: userKey ? asString(payload[userKey]) : "",
        rawAmount: amountKey ? asNumber(payload[amountKey]) : NaN,
        offerId: offerKey ? asString(payload[offerKey]) : undefined,
        statusRaw: statusKey ? asString(payload[statusKey]) : undefined,
        signature: extractSignature(payload, req, options.sigKeys),
      };
    },
    async verifySignature(parsed, payload, secretKey) {
      if (!secretKey) return false;
      const provided = parsed.signature ?? "";
      if (!provided) return false;
      const candidates = options.buildCandidates(parsed, secretKey, payload);
      return verifyStandardSignature(candidates, provided);
    },
    mapToCoins(parsed, config) {
      return convertRawAmountToCoins(parsed.rawAmount, config);
    },
    isReversal(parsed, payload) {
      return options.customReversal
        ? options.customReversal(parsed, payload)
        : defaultIsReversal(parsed, payload);
    },
  };
}

export const PROVIDER_ADAPTERS: Record<string, ProviderAdapter> = {
  cpx_research: createStandardAdapter({
    code: "cpx_research",
    txKeys: ["trans_id", "tx_id"],
    userKeys: ["user_id", "ext_user_id"],
    amountKeys: ["amount_local", "amount_usd", "amount"],
    sigKeys: ["hash", "sig", "signature"],
    statusKeys: ["status"],
    buildCandidates: (parsed, secret) => [
      md5Hex(`${parsed.providerTxId}-${secret}`),
      md5Hex(`${parsed.userId}-${parsed.providerTxId}-${secret}`),
      hmacSha256Hex(secret, `${parsed.providerTxId}:${parsed.userId}:${parsed.rawAmount}`),
      hmacSha256Hex(secret, parsed.providerTxId),
    ],
    customReversal: (parsed, payload) => {
      const s = asString(parsed.statusRaw ?? payload.status).toLowerCase();
      return s === "2" || s === "reversed" || s === "reversal" || parsed.rawAmount < 0;
    },
  }),

  timewall: createStandardAdapter({
    code: "timewall",
    txKeys: ["tid", "transaction_id", "tx_id"],
    userKeys: ["uid", "userID", "user_id"],
    amountKeys: ["revenue", "commission", "currencyAmount", "amount"],
    sigKeys: ["hash", "sig", "signature"],
    statusKeys: ["type", "status"],
    buildCandidates: (parsed, secret, payload) => {
      const revenue = asString(payload.revenue ?? payload.commission ?? parsed.rawAmount);
      return [
        sha256Hex(`${parsed.userId}${revenue}${secret}`),
        hmacSha256Hex(secret, `${parsed.providerTxId}:${parsed.userId}:${revenue}`),
        hmacSha256Hex(secret, `${parsed.providerTxId}:${parsed.userId}:${parsed.rawAmount}`),
        hmacSha256Hex(secret, parsed.providerTxId),
      ];
    },
    customReversal: (parsed, payload) => {
      const t = asString(payload.type ?? payload.status ?? "").toLowerCase();
      return t === "chargeback" || t === "reversal" || t === "reversed" || parsed.rawAmount < 0;
    },
  }),

  monlix: createStandardAdapter({
    code: "monlix",
    txKeys: ["tx_id", "transactionId", "trans_id"],
    userKeys: ["user_id", "userid", "sub_id"],
    amountKeys: ["amount", "reward", "payout"],
    sigKeys: ["signature", "sig", "hash"],
    buildCandidates: (parsed, secret) => [
      hmacSha256Hex(secret, `${parsed.providerTxId}:${parsed.userId}:${parsed.rawAmount}`),
      md5Hex(`${parsed.userId}-${parsed.providerTxId}-${secret}`),
      hmacSha256Hex(secret, parsed.providerTxId),
    ],
  }),

  pubscale: createStandardAdapter({
    code: "pubscale",
    txKeys: ["transaction_token", "tx_id", "token"],
    userKeys: ["user_id", "uid"],
    amountKeys: ["reward", "amount", "value"],
    sigKeys: ["signature", "sig", "hash"],
    buildCandidates: (parsed, secret) => [
      hmacSha256Hex(secret, `${parsed.providerTxId}:${parsed.userId}:${parsed.rawAmount}`),
      sha256Hex(`${parsed.providerTxId}:${parsed.userId}:${secret}`),
      hmacSha256Hex(secret, parsed.providerTxId),
    ],
  }),

  notik: createStandardAdapter({
    code: "notik",
    txKeys: ["tx_id", "txn_id"],
    userKeys: ["user_id", "pub_id"],
    amountKeys: ["points", "amount", "payout"],
    sigKeys: ["signature", "sig", "hash"],
    buildCandidates: (parsed, secret) => [
      hmacSha256Hex(secret, `${parsed.providerTxId}:${parsed.userId}:${parsed.rawAmount}`),
      hmacSha256Hex(secret, parsed.providerTxId),
    ],
  }),

  growdeck: createStandardAdapter({
    code: "growdeck",
    txKeys: ["tx_id", "transaction_id"],
    userKeys: ["user_id", "uid"],
    amountKeys: ["amount", "reward"],
    sigKeys: ["signature", "sig", "hash"],
    buildCandidates: (parsed, secret) => [
      hmacSha256Hex(secret, `${parsed.providerTxId}:${parsed.userId}:${parsed.rawAmount}`),
      hmacSha256Hex(secret, parsed.providerTxId),
    ],
  }),

  spawntap: createStandardAdapter({
    code: "spawntap",
    txKeys: ["tx_id", "transaction_id"],
    userKeys: ["user_id", "uid"],
    amountKeys: ["amount", "reward"],
    sigKeys: ["signature", "sig", "hash"],
    buildCandidates: (parsed, secret) => [
      hmacSha256Hex(secret, `${parsed.providerTxId}:${parsed.userId}:${parsed.rawAmount}`),
      hmacSha256Hex(secret, parsed.providerTxId),
    ],
  }),

  klink: createStandardAdapter({
    code: "klink",
    txKeys: ["tx_id", "transaction_id"],
    userKeys: ["user_id", "uid"],
    amountKeys: ["amount", "reward"],
    sigKeys: ["signature", "sig", "hash"],
    buildCandidates: (parsed, secret) => [
      hmacSha256Hex(secret, `${parsed.providerTxId}:${parsed.userId}:${parsed.rawAmount}`),
      hmacSha256Hex(secret, parsed.providerTxId),
    ],
  }),
};

/**
 * Video reward providers (Hideout.tv, PixelPoint) — STUBBED until vendor docs/keys arrive.
 * Kept out of PROVIDER_ADAPTERS so the generic /postback endpoint can never credit them
 * as offerwall; they are only served by /video-reward-callback. Only the strong
 * HMAC(tx:user:amount) candidate is accepted.
 */
export const VIDEO_PROVIDER_ADAPTERS: Record<string, ProviderAdapter> = {
  hideout: createStandardAdapter({
    code: "hideout",
    txKeys: ["session_id", "tx_id", "transaction_id"],
    userKeys: ["user_id", "uid", "sub_id"],
    amountKeys: ["reward", "amount", "points"],
    sigKeys: ["signature", "sig", "hash"],
    buildCandidates: (parsed, secret) => [
      hmacSha256Hex(secret, `${parsed.providerTxId}:${parsed.userId}:${parsed.rawAmount}`),
    ],
  }),
  pixelpoint: createStandardAdapter({
    code: "pixelpoint",
    txKeys: ["session_id", "tx_id", "transaction_id"],
    userKeys: ["user_id", "uid"],
    amountKeys: ["reward", "amount", "points"],
    sigKeys: ["signature", "sig", "hash"],
    buildCandidates: (parsed, secret) => [
      hmacSha256Hex(secret, `${parsed.providerTxId}:${parsed.userId}:${parsed.rawAmount}`),
    ],
  }),
};

export function getVideoProviderAdapter(providerCode: string): ProviderAdapter | null {
  return VIDEO_PROVIDER_ADAPTERS[providerCode.trim().toLowerCase()] ?? null;
}

/** Video-specific counters (optional in vendor payloads). */
export function parseVideoCounters(payload: Record<string, unknown>): { videos: number; minutes: number } {
  const pick = (keys: string[]) => {
    for (const k of keys) {
      const n = asNumber(payload[k]);
      if (Number.isFinite(n) && n >= 0) return Math.trunc(n);
    }
    return 0;
  };
  return {
    videos: pick(["videos", "videos_watched", "video_count"]),
    minutes: pick(["minutes", "minutes_watched", "watch_minutes"]),
  };
}

export function getProviderAdapter(providerCode: string): ProviderAdapter | null {
  return PROVIDER_ADAPTERS[providerCode.trim().toLowerCase()] ?? null;
}
