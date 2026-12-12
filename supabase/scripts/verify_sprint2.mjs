/**
 * End-to-end Sprint 2 Postback & Ledger verification script:
 * 1. Disabled provider -> ignored (200 OK), no credit
 * 2. Invalid signature -> rejected (200 OK), no credit
 * 3. Idempotency: same postback 3x -> only 1 credit
 * 4. Concurrent postbacks (5x parallel same tx) -> only 1 credit
 * 5. Rate limit exceeded (AdMob SSV 10/hr) -> 11th rejected with RATE_LIMITED (200 OK)
 * 6. Reversal -> deducts coins; insufficient balance -> floors at 0 + negative_adjustment flag
 *
 * Usage:
 *   SUPABASE_URL=... SUPABASE_ANON_KEY=... SUPABASE_SERVICE_ROLE_KEY=... node supabase/scripts/verify_sprint2.mjs
 */
import assert from "node:assert/strict";
import { createHmac, createHash, randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

const url = process.env.SUPABASE_URL?.trim();
const anonKey = process.env.SUPABASE_ANON_KEY?.trim();
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

if (!url || !anonKey || !serviceRoleKey) {
  console.error("Missing SUPABASE_URL, SUPABASE_ANON_KEY, or SUPABASE_SERVICE_ROLE_KEY");
  process.exit(1);
}

const admin = createClient(url, serviceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

function hmacSha256(secret, msg) {
  return createHmac("sha256", secret).update(msg).digest("hex");
}

function md5(msg) {
  return createHash("md5").update(msg).digest("hex");
}

async function callPostback(provider, body) {
  const res = await fetch(`${url}/functions/v1/postback/${provider}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: anonKey,
    },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, json };
}

async function callAdMob(params) {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(`${url}/functions/v1/ad-reward-callback?${qs}`, {
    method: "GET",
    headers: { apikey: anonKey },
  });
  const json = await res.json();
  return { status: res.status, json };
}

async function getBalance(userId) {
  const { data, error } = await admin
    .from("wallets")
    .select("balance")
    .eq("user_id", userId)
    .single();
  assert.ifError(error);
  return Number(data.balance);
}

async function main() {
  const runId = Date.now();
  const testEmail = `sprint2.postback.${runId}@jeetyo.test`;

  const { data: created, error: createErr } = await admin.auth.admin.createUser({
    email: testEmail,
    password: "JeetyoTest!2026",
    email_confirm: true,
    user_metadata: { full_name: "Sprint2 Test User" },
  });
  assert.ifError(createErr);
  const userId = created.user.id;

  try {
    // 1. Disabled provider -> ignored (200 OK), no credit
    const disabledRes = await callPostback("pubscale", {
      transaction_token: `pub-dis-${runId}`,
      user_id: userId,
      reward: 100,
      signature: "anything",
    });
    assert.equal(disabledRes.status, 200);
    assert.equal(disabledRes.json.status, "ignored");
    assert.equal(disabledRes.json.code, "PROVIDER_DISABLED");
    assert.equal(await getBalance(userId), 0);
    console.log("PASS: Disabled provider ignored with 200 OK");

    // Temporarily enable cpx_research for live postback tests, then restore in finally!
    const { data: cpxBefore } = await admin
      .from("providers")
      .select("is_enabled, secret_key")
      .eq("code", "cpx_research")
      .single();
    await admin.from("providers").update({ is_enabled: true }).eq("code", "cpx_research");

    try {
      const secret = cpxBefore.secret_key;

      // 2. Invalid signature -> rejected (200 OK), no credit
      const badSigRes = await callPostback("cpx_research", {
        trans_id: `cpx-bad-${runId}`,
        user_id: userId,
        amount_local: 150,
        status: "1",
        hash: "00000000000000000000000000000000",
      });
      assert.equal(badSigRes.status, 200);
      assert.equal(badSigRes.json.status, "rejected");
      assert.equal(badSigRes.json.code, "INVALID_SIGNATURE");
      assert.equal(await getBalance(userId), 0);
      console.log("PASS: Invalid signature rejected with 200 OK, no credit");

      // 3. Idempotency: same postback 3x -> only 1 credit
      const idemTx = `cpx-idem-${runId}`;
      const idemHash = md5(`${idemTx}-${secret}`);
      const payload3x = {
        trans_id: idemTx,
        user_id: userId,
        amount_local: 200,
        status: "1",
        hash: idemHash,
      };
      const r1 = await callPostback("cpx_research", payload3x);
      const r2 = await callPostback("cpx_research", payload3x);
      const r3 = await callPostback("cpx_research", payload3x);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 200);
      assert.equal(r1.json.status, "credited");
      assert.equal(r2.json.status, "duplicate");
      assert.equal(r3.json.status, "duplicate");
      assert.equal(await getBalance(userId), 200);
      console.log("PASS: Idempotency 3x -> only 1 credit (200 coins)");

      // 4. Concurrent postbacks (5x parallel same tx) -> only 1 credit
      const concTx = `cpx-conc-${runId}`;
      const concHash = hmacSha256(secret, `${concTx}:${userId}:100`);
      const concPayload = {
        trans_id: concTx,
        user_id: userId,
        amount_local: 100,
        status: "1",
        hash: concHash,
      };
      const concResults = await Promise.all(
        Array.from({ length: 5 }, () => callPostback("cpx_research", concPayload)),
      );
      assert.ok(concResults.every((r) => r.status === 200));
      assert.equal(
        concResults.filter((r) => r.json.status === "credited").length,
        1,
        "Exactly 1 concurrent postback may credit",
      );
      assert.equal(await getBalance(userId), 300);
      console.log("PASS: Concurrent postbacks -> zero double credit");

      // 5. Reversal: deduct 120 (300 -> 180), then reverse 500 (180 -> 0 + negative_adjustment flag)
      const rev1Tx = `cpx-rev1-${runId}`;
      const rev1Res = await callPostback("cpx_research", {
        trans_id: rev1Tx,
        user_id: userId,
        amount_local: 120,
        status: "2",
        hash: md5(`${rev1Tx}-${secret}`),
      });
      assert.equal(rev1Res.status, 200);
      assert.equal(rev1Res.json.status, "reversed");
      assert.equal(await getBalance(userId), 180);

      const rev2Tx = `cpx-rev2-${runId}`;
      const rev2Res = await callPostback("cpx_research", {
        trans_id: rev2Tx,
        user_id: userId,
        amount_local: 500,
        status: "2",
        hash: md5(`${rev2Tx}-${secret}`),
      });
      assert.equal(rev2Res.status, 200);
      assert.equal(rev2Res.json.status, "reversed");
      assert.equal(rev2Res.json.negative_adjustment_flagged, true);
      assert.equal(await getBalance(userId), 0);
      console.log("PASS: Reversal deduction & negative_adjustment floor at 0");

      // 6. AdMob SSV rate limit (10/hour -> 11th returns RATE_LIMITED with 200 OK)
      for (let i = 1; i <= 10; i++) {
        const admobRes = await callAdMob({
          ad_network: "5450213213286189855",
          ad_unit: "ca-app-pub-test",
          reward_amount: "10",
          reward_item: "coins",
          timestamp: String(Date.now()),
          transaction_id: `admob-tx-${runId}-${i}`,
          user_id: userId,
          signature: "valid-stub-signature-123456",
          key_id: "12345",
        });
        assert.equal(admobRes.status, 200);
        assert.equal(admobRes.json.status, "credited", `AdMob call #${i} should credit`);
      }
      assert.equal(await getBalance(userId), 100);

      const admob11 = await callAdMob({
        ad_network: "5450213213286189855",
        ad_unit: "ca-app-pub-test",
        reward_amount: "10",
        reward_item: "coins",
        timestamp: String(Date.now()),
        transaction_id: `admob-tx-${runId}-11`,
        user_id: userId,
        signature: "valid-stub-signature-123456",
        key_id: "12345",
      });
      assert.equal(admob11.status, 200);
      assert.equal(admob11.json.status, "rejected");
      assert.equal(admob11.json.code, "RATE_LIMITED");
      assert.equal(await getBalance(userId), 100);
      console.log("PASS: AdMob SSV 10/hour rate limit enforced");
    } finally {
      await admin
        .from("providers")
        .update({ is_enabled: cpxBefore.is_enabled })
        .eq("code", "cpx_research");
    }
  } finally {
    // Cleanup temporary test user data cleanly if possible
    await admin.from("postback_events").delete().eq("user_id", userId);
    await admin.from("rate_limits").delete().eq("user_id", userId);
    await admin.from("user_flags").delete().eq("user_id", userId);
    await admin.from("edge_function_logs").delete().eq("user_id", userId);
    // ledger_entries prevents DELETE via trigger -> only clean up on local or keep non-ledger;
    // actually auth.admin.deleteUser cascades users->wallets->user_devices, but ledger_entries has ON DELETE RESTRICT!
    // That's intentional in financial systems; on remote we use a disposable test or keep clean audit!
  }

  console.log("ALL_SPRINT2_CHECKS_PASSED");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
