import type { SupabaseClient } from "npm:@supabase/supabase-js@2.49.1";
import { AppError } from "./errors.ts";

export interface RateLimitRule {
  action: string;
  windowSeconds: number;
  maxCount: number;
}

export interface RateLimitResult {
  allowed: boolean;
  code: "OK" | "RATE_LIMITED";
  failedAction?: string;
  count?: number;
  limit?: number;
  windowStart?: string;
}

/**
 * Atomic rate-limit middleware backed by `public.rate_limits` and `public.rpc_check_rate_limit`.
 * Evaluates all rules sequentially; fails immediately with RATE_LIMITED if any window is exceeded.
 */
export async function checkRateLimits(
  adminClient: SupabaseClient,
  userId: string,
  rules: RateLimitRule[],
): Promise<RateLimitResult> {
  for (const rule of rules) {
    if (!Number.isFinite(rule.maxCount) || rule.maxCount <= 0) {
      continue;
    }

    const { data, error } = await adminClient.rpc("rpc_check_rate_limit", {
      p_user_id: userId,
      p_action: rule.action,
      p_window_seconds: rule.windowSeconds,
      p_max_count: Math.trunc(rule.maxCount),
    });

    if (error) {
      throw new AppError(
        500,
        "INTERNAL_ERROR",
        `Rate limit check failed (${rule.action}): ${error.message}`,
      );
    }

    const row = (data ?? {}) as {
      allowed?: boolean;
      code?: string;
      count?: number;
      limit?: number;
      window_start?: string;
    };

    if (!row.allowed) {
      return {
        allowed: false,
        code: "RATE_LIMITED",
        failedAction: rule.action,
        count: row.count,
        limit: row.limit,
        windowStart: row.window_start,
      };
    }
  }

  return { allowed: true, code: "OK" };
}
