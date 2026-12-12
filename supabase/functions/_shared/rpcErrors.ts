import { AppError, type EdgeErrorCode } from "./errors.ts";

/** `PREFIX: message` exceptions raised by SQL RPCs → HTTP status + stable error code. */
const RPC_ERROR_STATUS: Partial<Record<EdgeErrorCode, number>> = {
  VALIDATION_ERROR: 400,
  INVALID_AMOUNT: 400,
  FORBIDDEN: 403,
  ACCOUNT_BANNED: 403,
  ACCOUNT_SUSPENDED: 403,
  ACCOUNT_NOT_ACTIVE: 403,
  NOT_FOUND: 404,
  INSUFFICIENT_BALANCE: 402,
  INVALID_STATE_TRANSITION: 409,
  ALREADY_CLAIMED: 409,
  NOT_COMPLETED: 409,
  NOT_STARTED: 409,
  MISSION_EXPIRED: 410,
  DAILY_CAP_REACHED: 429,
  RATE_LIMITED: 429,
};

const RPC_ERROR_PATTERN = /^([A-Z_]+):\s*(.*)$/s;

export function mapRpcError(error: { message?: string } | null | undefined, fallback: string): AppError {
  const msg = error?.message ?? fallback;
  const match = msg.match(RPC_ERROR_PATTERN);
  if (match) {
    const code = match[1] as EdgeErrorCode;
    const status = RPC_ERROR_STATUS[code];
    if (status) return new AppError(status, code, match[2] || code);
  }
  return new AppError(500, "INTERNAL_ERROR", `${fallback}: ${msg}`);
}
