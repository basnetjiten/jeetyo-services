/**
 * End-to-end Sprint 1 verification script:
 * 1. Signs in seeded users (via anon key + password) — confirms zero service_role in client flow
 * 2. Tests GET /me, POST /device-register, POST /fraud-score
 * 3. Tests RLS isolation from real HTTP REST client (user A cannot read user B, cannot UPDATE wallets.balance)
 * 4. Tests concurrent credit_wallet() safety (parallel RPC calls -> zero lost updates)
 * 5. Tests edge_function_logs captures intentional 4xx errors
 *
 * Usage:
 *   SUPABASE_URL=... SUPABASE_ANON_KEY=... SUPABASE_SERVICE_ROLE_KEY=... node supabase/scripts/verify_sprint1.mjs
 */
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";

const url = process.env.SUPABASE_URL?.trim();
const anonKey = process.env.SUPABASE_ANON_KEY?.trim();
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
const testPassword = process.env.SEED_TEST_PASSWORD || "JeetyoTest!2026";

if (!url || !anonKey || !serviceRoleKey) {
  console.error("Missing SUPABASE_URL, SUPABASE_ANON_KEY, or SUPABASE_SERVICE_ROLE_KEY");
  process.exit(1);
}

const admin = createClient(url, serviceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

async function signInAs(email) {
  const client = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await client.auth.signInWithPassword({
    email,
    password: testPassword,
  });
  assert.ifError(error);
  assert.ok(data.session?.access_token, `Expected session token for ${email}`);
  return { client, user: data.user, token: data.session.access_token };
}

async function callEdge(slug, { method = "GET", token, apiKey = anonKey, body } = {}) {
  const res = await fetch(`${url}/functions/v1/${slug}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      apikey: apiKey,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json();
  return { status: res.status, json };
}

async function main() {
  const alice = await signInAs("sprint1.alice@jeetyo.test");
  const bob = await signInAs("sprint1.bob@jeetyo.test");

  // 1. GET /me
  const meRes = await callEdge("me", { method: "GET", token: alice.token });
  assert.equal(meRes.status, 200, `GET /me failed: ${JSON.stringify(meRes.json)}`);
  assert.equal(meRes.json.success, true);
  assert.equal(meRes.json.data.profile.id, alice.user.id);
  assert.match(meRes.json.data.profile.referral_code, /^[A-Z0-9]{8}$/);
  assert.ok(meRes.json.data.wallet.balance >= 1000);
  assert.equal(meRes.json.data.coin_rate.coins_per_npr, 100);
  assert.equal(typeof meRes.json.data.feature_flags.daily_checkin_enabled, "boolean");
  console.log("PASS: GET /me");

  // 2. POST /device-register (normal device for Alice, emulator+rooted shared device for Bob)
  const sharedHash = "deadbeefcafebabe1234567890abcdef1234567890abcdef1234567890abcdef";
  const devAlice = await callEdge("device-register", {
    method: "POST",
    token: alice.token,
    body: {
      device_id_hash: sharedHash,
      platform: "android",
      model: "Pixel 8",
      os_version: "15",
      is_emulator: false,
      is_rooted: false,
    },
  });
  assert.equal(devAlice.status, 200, `device-register Alice failed: ${JSON.stringify(devAlice.json)}`);
  assert.ok(devAlice.json.data.device.ip_hash.length === 64);

  const devBob = await callEdge("device-register", {
    method: "POST",
    token: bob.token,
    body: {
      device_id_hash: sharedHash,
      platform: "android",
      model: "Android SDK built for arm64",
      os_version: "14",
      is_emulator: true,
      is_rooted: true,
    },
  });
  assert.equal(devBob.status, 200, `device-register Bob failed: ${JSON.stringify(devBob.json)}`);
  assert.ok(devBob.json.data.fraud_flags.includes("emulator"));
  assert.ok(devBob.json.data.fraud_flags.includes("rooted"));
  assert.ok(devBob.json.data.fraud_flags.includes("multiple_accounts"));
  console.log("PASS: POST /device-register");

  // 3. POST /fraud-score for Bob (should include emulator +30, root +20, multi-account +40, new_account +5 = 95)
  const fraudBob = await callEdge("fraud-score", {
    method: "POST",
    token: bob.token,
    body: { user_id: bob.user.id },
  });
  assert.equal(fraudBob.status, 200, `fraud-score Bob failed: ${JSON.stringify(fraudBob.json)}`);
  assert.ok(fraudBob.json.data.score >= 90, `Unexpected fraud score: ${fraudBob.json.data.score}`);
  assert.ok(fraudBob.json.data.reasons.includes("emulator"));
  assert.ok(fraudBob.json.data.reasons.includes("root"));
  assert.ok(fraudBob.json.data.reasons.includes("multiple_accounts_on_device"));
  console.log("PASS: POST /fraud-score");

  // 4. RLS tests over PostgREST HTTP API as authenticated Alice
  const { data: bobProfile } = await alice.client
    .from("profiles")
    .select("*")
    .eq("id", bob.user.id);
  assert.equal(bobProfile?.length ?? 0, 0, "Alice must not read Bob's profile");

  const { data: bobWallet } = await alice.client
    .from("wallets")
    .select("*")
    .eq("user_id", bob.user.id);
  assert.equal(bobWallet?.length ?? 0, 0, "Alice must not read Bob's wallet");

  const { data: bobLedger } = await alice.client
    .from("ledger_entries")
    .select("*")
    .eq("user_id", bob.user.id);
  assert.equal(bobLedger?.length ?? 0, 0, "Alice must not read Bob's ledger");

  const { error: walletUpdateErr } = await alice.client
    .from("wallets")
    .update({ balance: 999999 })
    .eq("user_id", alice.user.id);
  assert.ok(walletUpdateErr, "Client must not be able to UPDATE wallets.balance");
  console.log("PASS: Live RLS isolation & client wallet mutation block");

  // 5. Intentional error logging check -> edge_function_logs
  const badFraud = await callEdge("fraud-score", {
    method: "POST",
    token: alice.token,
    body: { user_id: bob.user.id }, // Alice cannot score Bob -> 403
  });
  assert.equal(badFraud.status, 403);
  const { data: logs, error: logErr } = await admin
    .from("edge_function_logs")
    .select("*")
    .eq("request_id", badFraud.json.meta.request_id);
  assert.ifError(logErr);
  assert.equal(logs.length, 1, "Expected 403 error to be logged to edge_function_logs");
  console.log("PASS: Error logged to edge_function_logs");

  // 6. Concurrent credits test on Charlie via credit_wallet()
  const charlie = await signInAs("sprint1.charlie@jeetyo.test");
  const { data: beforeWallet } = await admin
    .from("wallets")
    .select("balance")
    .eq("user_id", charlie.user.id)
    .single();
  const startBal = Number(beforeWallet.balance);
  const batchId = Date.now();
  const nParallel = 10;

  const creditResults = await Promise.all(
    Array.from({ length: nParallel }, (_, idx) =>
      admin.rpc("credit_wallet", {
        p_user_id: charlie.user.id,
        p_amount: 10,
        p_source: "bonus",
        p_reference_id: `concurrency-${batchId}`,
        p_idempotency_key: `concurrency:${batchId}:${idx}`,
        p_description: `Concurrent credit #${idx}`,
      }),
    ),
  );
  for (const res of creditResults) {
    assert.ifError(res.error);
  }

  const { data: afterWallet } = await admin
    .from("wallets")
    .select("balance")
    .eq("user_id", charlie.user.id)
    .single();
  assert.equal(
    Number(afterWallet.balance),
    startBal + nParallel * 10,
    "Concurrent credits must not lose updates",
  );
  console.log("PASS: Concurrent credit_wallet() row-lock safety");

  // Restore Charlie's balance back to startBal via debit_wallet()
  const { error: restoreErr } = await admin.rpc("debit_wallet", {
    p_user_id: charlie.user.id,
    p_amount: nParallel * 10,
    p_source: "admin_adjustment",
    p_reference_id: `concurrency-revert-${batchId}`,
    p_idempotency_key: `concurrency-revert:${batchId}`,
    p_description: "Revert concurrency test credits",
  });
  assert.ifError(restoreErr);

  console.log(
    JSON.stringify(
      {
        status: "ALL_SPRINT1_CHECKS_PASSED",
        sample_me: meRes.json,
        sample_device_register: devAlice.json,
        sample_fraud_score: fraudBob.json,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
