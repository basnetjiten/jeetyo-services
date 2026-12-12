/**
 * Idempotent Sprint 1 seed script:
 * - Creates 3 test users via Supabase Auth Admin API (trigger creates profiles + 0-balance wallets)
 * - Links user 2 & user 3 referred_by -> user 1 referral_code
 * - Seeds each wallet with 1000 coins via SQL function credit_wallet()
 *
 * Usage:
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node supabase/scripts/seed_test_users.mjs
 */
import { createClient } from "@supabase/supabase-js";

const url = process.env.SUPABASE_URL?.trim();
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

if (!url || !serviceRoleKey) {
  console.error("Missing required env vars: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY");
  process.exit(1);
}

const admin = createClient(url, serviceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const TEST_PASSWORD = process.env.SEED_TEST_PASSWORD || "JeetyoTest!2026";
const SEED_COINS = 1000;

const TEST_USERS = [
  { email: "sprint1.alice@jeetyo.test", full_name: "Alice Test", locale: "en" },
  { email: "sprint1.bob@jeetyo.test", full_name: "Bob Test", locale: "en" },
  { email: "sprint1.charlie@jeetyo.test", full_name: "Charlie Test", locale: "ne" },
];

async function findUserByEmail(email) {
  let page = 1;
  while (true) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 100 });
    if (error) throw error;
    const match = data.users.find((u) => u.email?.toLowerCase() === email.toLowerCase());
    if (match) return match;
    if (data.users.length < 100) return null;
    page += 1;
  }
}

async function ensureTestUser(spec, referredByCode) {
  const existing = await findUserByEmail(spec.email);
  if (existing) {
    return { user: existing, created: false };
  }

  const { data, error } = await admin.auth.admin.createUser({
    email: spec.email,
    password: TEST_PASSWORD,
    email_confirm: true,
    user_metadata: {
      full_name: spec.full_name,
      locale: spec.locale,
      ...(referredByCode ? { referred_by: referredByCode } : {}),
    },
  });
  if (error || !data.user) {
    throw new Error(`Failed creating auth user ${spec.email}: ${error?.message}`);
  }
  return { user: data.user, created: true };
}

async function main() {
  const results = [];
  let aliceReferralCode = null;

  for (let i = 0; i < TEST_USERS.length; i++) {
    const spec = TEST_USERS[i];
    const { user, created } = await ensureTestUser(spec, i > 0 ? aliceReferralCode : null);

    // Fetch trigger-created profile
    const { data: profile, error: profErr } = await admin
      .from("profiles")
      .select("id, email, full_name, referral_code, referred_by, locale")
      .eq("id", user.id)
      .single();

    if (profErr || !profile) {
      throw new Error(`Profile not created for ${spec.email}: ${profErr?.message}`);
    }

    if (i === 0) {
      aliceReferralCode = profile.referral_code;
    }

    // Seed wallet with 1000 coins via credit_wallet() idempotently
    const { data: creditRes, error: creditErr } = await admin.rpc("credit_wallet", {
      p_user_id: user.id,
      p_amount: SEED_COINS,
      p_source: "bonus",
      p_reference_id: "sprint1-seed",
      p_idempotency_key: `sprint1:seed:${user.id}`,
      p_description: "Sprint 1 test user seed (1000 coins)",
      p_metadata: { sprint: 1, seeded: true },
    });

    if (creditErr) {
      throw new Error(`credit_wallet() failed for ${spec.email}: ${creditErr.message}`);
    }

    results.push({
      email: spec.email,
      user_id: user.id,
      created,
      referral_code: profile.referral_code,
      referred_by: profile.referred_by,
      wallet_balance: creditRes?.wallet?.balance ?? creditRes?.wallet?.balance_cached,
      replayed: creditRes?.replayed ?? false,
    });
  }

  console.log(JSON.stringify({ seeded_users: results }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
