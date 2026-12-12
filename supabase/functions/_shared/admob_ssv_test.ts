import { assert, assertEquals } from "jsr:@std/assert@1";
import { Buffer } from "node:buffer";
import { generateKeyPairSync, sign } from "node:crypto";
import { AdMobKeyCache, parseAdMobKeys, splitSsvQuery, verifyAdMobSsv } from "./admob_ssv.ts";

const KEY_ID = "3335741209";
const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const der = Buffer.from(publicKey.export({ format: "der", type: "spki" })).toString("base64");
const content = "ad_network=5450213213286189855&ad_unit=1234567890&custom_data=nonce%3Aabc" +
  "&reward_amount=1&reward_item=Reward&timestamp=1507770365237823" +
  "&transaction_id=18fa792de1bca816048293fc71035638&user_id=11111111-2222-3333-4444-555555555555";
const sig = Buffer.from(sign("sha256", Buffer.from(content), { key: privateKey, dsaEncoding: "der" })).toString("base64url");
const query = `${content}&signature=${sig}&key_id=${KEY_ID}`;

function cacheWith(keyB64: string, counter = { n: 0 }) {
  return new AdMobKeyCache(async () => {
    counter.n++;
    return { ok: true, json: async () => ({ keys: [{ keyId: Number(KEY_ID), pem: "-", base64: keyB64 }] }) };
  });
}

Deno.test("AdMob SSV: genuine Google-style signature verifies", async () => {
  const r = await verifyAdMobSsv(`?${query}`, cacheWith(der));
  assertEquals(r.valid, true);
});

Deno.test("AdMob SSV: any tampering (amount, user, transaction) is rejected", async () => {
  const cache = cacheWith(der);
  for (const [from, to] of [["reward_amount=1", "reward_amount=99"], ["user_id=1111", "user_id=9999"], ["transaction_id=18fa", "transaction_id=28fa"]]) {
    const r = await verifyAdMobSsv(query.replace(from, to), cache);
    assertEquals(r.valid, false, from);
  }
});

Deno.test("AdMob SSV: forged / malformed / junk signatures never pass", async () => {
  const cache = cacheWith(der);
  assertEquals((await verifyAdMobSsv(content, cache)).valid, false);
  assertEquals((await verifyAdMobSsv(`${content}&signature=invalid&key_id=${KEY_ID}`, cache)).valid, false);
  assertEquals((await verifyAdMobSsv(`${content}&signature=valid-stub-sig-123&key_id=${KEY_ID}`, cache)).valid, false);
  const other = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const forged = Buffer.from(sign("sha256", Buffer.from(content), { key: other.privateKey, dsaEncoding: "der" })).toString("base64url");
  assertEquals((await verifyAdMobSsv(`${content}&signature=${forged}&key_id=${KEY_ID}`, cache)).valid, false);
});

Deno.test("AdMob SSV: unknown key_id refetches once (rotation), then rejects", async () => {
  const counter = { n: 0 };
  const r = await verifyAdMobSsv(`${content}&signature=${sig}&key_id=42`, cacheWith(der, counter));
  assertEquals(r.valid, false);
  assert(!r.valid && r.reason === "UNKNOWN_KEY");
  assertEquals(counter.n, 2);
});

Deno.test("AdMob SSV: key server down rejects (Google retries the callback)", async () => {
  const down = new AdMobKeyCache(async () => ({ ok: false, json: async () => ({}) }));
  const r = await verifyAdMobSsv(query, down);
  assert(!r.valid && r.reason === "KEYS_UNAVAILABLE");
});

Deno.test("AdMob SSV: parsing helpers", () => {
  assertEquals(splitSsvQuery(query)?.content, content);
  assertEquals(splitSsvQuery(query)?.keyId, KEY_ID);
  assertEquals(parseAdMobKeys({ keys: [{ keyId: 1, base64: "" }] }).size, 0);
});
