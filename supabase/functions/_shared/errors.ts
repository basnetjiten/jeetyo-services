export const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-request-id, idempotency-key",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

export type EdgeErrorCode =
  | "AUTH_INVALID_CREDENTIALS"
  | "AUTH_TOKEN_EXPIRED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "VALIDATION_ERROR"
  | "METHOD_NOT_ALLOWED"
  | "RATE_LIMITED"
  | "DAILY_CAP_REACHED"
  | "INVALID_AMOUNT"
  | "ACCOUNT_BANNED"
  | "ACCOUNT_SUSPENDED"
  | "ACCOUNT_NOT_ACTIVE"
  | "INSUFFICIENT_BALANCE"
  | "INVALID_STATE_TRANSITION"
  | "ALREADY_CLAIMED"
  | "NOT_COMPLETED"
  | "NOT_STARTED"
  | "MISSION_EXPIRED"
  | "INTERNAL_ERROR";

export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: EdgeErrorCode,
    message: string,
    public readonly messageNe?: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });
}

export function successEnvelope<T>(
  data: T,
  requestId: string,
  status = 200,
): Response {
  return jsonResponse(status, {
    success: true,
    data,
    error: null,
    meta: {
      request_id: requestId,
      server_time: new Date().toISOString(),
    },
  });
}

export function errorEnvelope(
  err: AppError,
  requestId: string,
): Response {
  return jsonResponse(err.statusCode, {
    success: false,
    data: null,
    error: {
      code: err.code,
      message: err.message,
      message_ne: err.messageNe ?? err.message,
      ...(err.details !== undefined ? { details: err.details } : {}),
    },
    meta: {
      request_id: requestId,
      server_time: new Date().toISOString(),
    },
  });
}
