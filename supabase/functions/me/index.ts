import { AppError } from "../_shared/errors.ts";
import { assertMethod, withEdgeHandler } from "../_shared/handler.ts";
import { authenticateUser } from "../_shared/supabase.ts";

Deno.serve(
  withEdgeHandler("me", async (req, ctx) => {
    assertMethod(req, ["GET"]);

    const { user, userClient, adminClient } = await authenticateUser(req);
    ctx.setUserId(user.id);
    ctx.setAdminClient(adminClient);

    const [profileRes, walletRes, flagsRes, coinRateRes] = await Promise.all([
      userClient
        .from("profiles")
        .select(
          "id, email, full_name, phone, phone_verified, email_verified, auth_provider, profile_image, locale, role, status, referral_code, referred_by, kyc_status, fraud_score, last_logged_in_at, created_at, updated_at",
        )
        .eq("id", user.id)
        .maybeSingle(),
      userClient
        .from("wallets")
        .select(
          "user_id, balance, balance_cached, locked_balance, lifetime_earned, lifetime_withdrawn, updated_at",
        )
        .eq("user_id", user.id)
        .maybeSingle(),
      userClient.from("feature_flags").select("key, enabled").order("key"),
      userClient.from("app_config").select("value").eq("key", "coin_rate").maybeSingle(),
    ]);

    if (profileRes.error) {
      throw new AppError(500, "INTERNAL_ERROR", `Failed to load profile: ${profileRes.error.message}`);
    }
    if (walletRes.error) {
      throw new AppError(500, "INTERNAL_ERROR", `Failed to load wallet: ${walletRes.error.message}`);
    }
    if (flagsRes.error) {
      throw new AppError(500, "INTERNAL_ERROR", `Failed to load feature flags: ${flagsRes.error.message}`);
    }
    if (coinRateRes.error) {
      throw new AppError(500, "INTERNAL_ERROR", `Failed to load coin rate: ${coinRateRes.error.message}`);
    }

    if (!profileRes.data) {
      throw new AppError(404, "NOT_FOUND", "User profile not found.");
    }
    if (!walletRes.data) {
      throw new AppError(404, "NOT_FOUND", "User wallet not found.");
    }

    const featureFlags: Record<string, boolean> = {};
    for (const row of flagsRes.data ?? []) {
      featureFlags[String(row.key)] = Boolean(row.enabled);
    }

    const coinRate = coinRateRes.data?.value ?? { coins_per_npr: 100, currency: "NPR" };

    return {
      profile: profileRes.data,
      wallet: walletRes.data,
      feature_flags: featureFlags,
      coin_rate: coinRate,
    };
  }),
);
