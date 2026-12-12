import { createClient, type SupabaseClient, type User } from "npm:@supabase/supabase-js@2.49.1";
import { AppError } from "./errors.ts";

export interface AuthenticatedContext {
  user: User;
  userClient: SupabaseClient;
  adminClient: SupabaseClient;
}

export interface AuthOrServiceContext {
  authType: "user" | "service";
  user: User | null;
  userClient: SupabaseClient | null;
  adminClient: SupabaseClient;
}

function getEnvOrThrow(name: string): string {
  const val = Deno.env.get(name)?.trim();
  if (!val) {
    throw new AppError(500, "INTERNAL_ERROR", `Missing required environment variable: ${name}`);
  }
  return val;
}

// One admin client per isolate: avoids re-initialising supabase-js on every request
// (cold-start + per-request latency). The service-role client is stateless.
let adminClientSingleton: SupabaseClient | null = null;

export function createAdminClient(): SupabaseClient {
  if (adminClientSingleton) return adminClientSingleton;
  const url = getEnvOrThrow("SUPABASE_URL");
  const serviceRoleKey = getEnvOrThrow("SUPABASE_SERVICE_ROLE_KEY");
  adminClientSingleton = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return adminClientSingleton;
}

export function createUserClient(authHeader: string): SupabaseClient {
  const url = getEnvOrThrow("SUPABASE_URL");
  const anonKey = getEnvOrThrow("SUPABASE_ANON_KEY");
  return createClient(url, anonKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function constantTimeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function authenticateUser(req: Request): Promise<AuthenticatedContext> {
  const authHeader = req.headers.get("authorization") ?? "";
  if (!authHeader.toLowerCase().startsWith("bearer ")) {
    throw new AppError(
      401,
      "AUTH_INVALID_CREDENTIALS",
      "Missing or malformed Authorization Bearer token.",
      "प्रमाणीकरण टोकन आवश्यक छ।",
    );
  }

  const userClient = createUserClient(authHeader);
  const { data, error } = await userClient.auth.getUser();

  if (error || !data?.user) {
    const expired = error?.message?.toLowerCase().includes("expired") ?? false;
    throw new AppError(
      401,
      expired ? "AUTH_TOKEN_EXPIRED" : "AUTH_INVALID_CREDENTIALS",
      error?.message || "Invalid or expired authentication token.",
      expired
        ? "तपाईंको सत्र समाप्त भयो। कृपया पुन: लगइन गर्नुहोस्।"
        : "अमान्य प्रमाणीकरण टोकन।",
    );
  }

  return {
    user: data.user,
    userClient,
    adminClient: createAdminClient(),
  };
}

export async function authenticateUserOrService(
  req: Request,
): Promise<AuthOrServiceContext> {
  const serviceRoleKey = getEnvOrThrow("SUPABASE_SERVICE_ROLE_KEY");
  const authHeader = req.headers.get("authorization") ?? "";
  const apiKeyHeader = req.headers.get("apikey") ?? "";
  const bearerToken = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";

  if (
    (bearerToken && constantTimeEqual(bearerToken, serviceRoleKey)) ||
    (apiKeyHeader && constantTimeEqual(apiKeyHeader, serviceRoleKey))
  ) {
    return {
      authType: "service",
      user: null,
      userClient: null,
      adminClient: createAdminClient(),
    };
  }

  const userCtx = await authenticateUser(req);
  return {
    authType: "user",
    ...userCtx,
  };
}
