import type { SupabaseClient } from "npm:@supabase/supabase-js@2.49.1";

export type EdgeLogLevel = "debug" | "info" | "warn" | "error";

export interface EdgeLogInput {
  functionName: string;
  level?: EdgeLogLevel;
  message: string;
  context?: Record<string, unknown>;
  method?: string;
  path?: string;
  statusCode?: number;
  errorCode?: string | null;
  errorStack?: string;
  userId?: string | null;
  requestId: string;
  requestPayload?: unknown;
  metadata?: Record<string, unknown>;
}

const REDACTED_KEYS = new Set([
  "password",
  "token",
  "access_token",
  "refresh_token",
  "secret",
  "secret_key",
  "authorization",
  "apikey",
  "service_role",
]);

export function sanitizePayload(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map(sanitizePayload);
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (REDACTED_KEYS.has(k.toLowerCase())) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizePayload(v);
      }
    }
    return out;
  }
  if (typeof value === "string" && value.length > 500) {
    return `${value.slice(0, 500)}...`;
  }
  return value;
}

export async function logEdgeEvent(
  adminClient: SupabaseClient | null,
  input: EdgeLogInput,
): Promise<void> {
  if (!adminClient) {
    console.error("[edge_function_logs] No admin client available", input);
    return;
  }

  const level = input.level ?? "info";
  const truncatedMessage = input.message.slice(0, 2000);
  const safeContext = (sanitizePayload(input.context ?? input.metadata ?? {}) ?? {}) as Record<
    string,
    unknown
  >;

  try {
    const { error } = await adminClient.from("edge_function_logs").insert({
      function_name: input.functionName,
      level,
      message: truncatedMessage,
      context: safeContext,
      method: input.method ?? null,
      path: input.path ?? null,
      status_code: input.statusCode ?? null,
      error_code: input.errorCode ?? null,
      error_message: truncatedMessage,
      error_stack: input.errorStack ? input.errorStack.slice(0, 4000) : null,
      user_id: input.userId ?? null,
      request_id: input.requestId,
      request_payload: sanitizePayload(input.requestPayload),
      metadata: safeContext,
    });

    if (error) {
      console.error("[edge_function_logs] Failed inserting log:", error.message);
    }
  } catch (logErr) {
    console.error("[edge_function_logs] Unexpected logging error:", logErr);
  }
}

export interface EdgeErrorLogInput {
  functionName: string;
  method: string;
  path: string;
  statusCode: number;
  errorCode: string;
  errorMessage: string;
  errorStack?: string;
  userId?: string | null;
  requestId: string;
  requestPayload?: unknown;
  metadata?: Record<string, unknown>;
}

export async function logEdgeError(
  adminClient: SupabaseClient | null,
  input: EdgeErrorLogInput,
): Promise<void> {
  await logEdgeEvent(adminClient, {
    functionName: input.functionName,
    level: "error",
    message: input.errorMessage,
    context: input.metadata,
    method: input.method,
    path: input.path,
    statusCode: input.statusCode,
    errorCode: input.errorCode,
    errorStack: input.errorStack,
    userId: input.userId,
    requestId: input.requestId,
    requestPayload: input.requestPayload,
    metadata: input.metadata,
  });
}
