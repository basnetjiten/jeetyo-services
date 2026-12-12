import type { SupabaseClient } from "@supabase/supabase-js";
import { AppError, corsHeaders, errorEnvelope, successEnvelope } from "./errors.ts";
import { logEdgeError } from "./logger.ts";
import { createAdminClient } from "./supabase.ts";

export interface HandlerContext {
  requestId: string;
  setUserId: (userId: string | null) => void;
  setRequestPayload: (payload: unknown) => void;
  setAdminClient: (client: SupabaseClient) => void;
}

export function assertMethod(req: Request, allowed: string[]): void {
  if (!allowed.includes(req.method.toUpperCase())) {
    throw new AppError(
      405,
      "METHOD_NOT_ALLOWED",
      `Method ${req.method} not allowed. Expected: ${allowed.join(", ")}.`,
    );
  }
}

export async function parseJsonBody<T extends Record<string, unknown>>(
  req: Request,
): Promise<T> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    throw new AppError(
      400,
      "VALIDATION_ERROR",
      "Request body must be valid JSON.",
      "अनुरोध डेटा मान्य JSON हुनुपर्छ।",
    );
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AppError(
      400,
      "VALIDATION_ERROR",
      "Request body must be a JSON object.",
      "अनुरोध डेटा मान्य JSON वस्तु हुनुपर्छ।",
    );
  }

  return raw as T;
}

export function withEdgeHandler<T>(
  functionName: string,
  fn: (req: Request, ctx: HandlerContext) => Promise<T>,
): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const requestId = req.headers.get("x-request-id")?.trim() || crypto.randomUUID();
    const url = new URL(req.url);
    let userId: string | null = null;
    let requestPayload: unknown = null;
    let adminClient: SupabaseClient | null = null;

    const ctx: HandlerContext = {
      requestId,
      setUserId: (id) => {
        userId = id;
      },
      setRequestPayload: (payload) => {
        requestPayload = payload;
      },
      setAdminClient: (client) => {
        adminClient = client;
      },
    };

    try {
      const data = await fn(req, ctx);
      return successEnvelope(data, requestId);
    } catch (rawError) {
      const err =
        rawError instanceof AppError
          ? rawError
          : new AppError(
              500,
              "INTERNAL_ERROR",
              rawError instanceof Error ? rawError.message : "Unexpected internal error",
              "अप्रत्याशित त्रुटि देखा पर्‍यो। कृपया पछि पुन: प्रयास गर्नुहोस्।",
            );

      if (!adminClient) {
        try {
          adminClient = createAdminClient();
        } catch {
          adminClient = null;
        }
      }

      await logEdgeError(adminClient, {
        functionName,
        method: req.method,
        path: url.pathname,
        statusCode: err.statusCode,
        errorCode: err.code,
        errorMessage: err.message,
        errorStack: rawError instanceof Error ? rawError.stack : undefined,
        userId,
        requestId,
        requestPayload,
        metadata: err.details !== undefined ? { details: err.details } : {},
      });

      return errorEnvelope(err, requestId);
    }
  };
}
