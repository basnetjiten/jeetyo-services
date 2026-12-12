import { assert, assertEquals } from "jsr:@std/assert@1";
import { createHmac } from "node:crypto";
import {
  ipAllowed,
  parseUnityCallback,
  unityHmac,
  unityRewardCoins,
  unitySignatureBase,
  verifyUnitySignature,
} from "./unity.ts";

const SECRET = "xyzKEY";

Deno.test("signature base matches Unity's documented example", () => {
  // Docs: ?productid=1234&sid=1234567890&oid=0987654321 → "oid=0987654321,productid=1234,sid=1234567890"
  const base = unitySignatureBase({ productid: "1234", sid: "1234567890", oid: "0987654321", hmac: "x" });
  assertEquals(base, "oid=0987654321,productid=1234,sid=1234567890");
});

Deno.test("verifies a correctly signed callback and rejects tampering", () => {
  const sid = "11111111-1111-1111-1111-111111111111";
  const unsigned = { sid, oid: "offer-1", productid: "rewarded" };
  const expected = createHmac("md5", SECRET)
    .update(`oid=offer-1,productid=rewarded,sid=${sid}`)
    .digest("hex");
  assertEquals(unityHmac(unsigned, SECRET), expected);

  const qs = new URLSearchParams({ ...unsigned, hmac: expected });
  assert(verifyUnitySignature(parseUnityCallback(qs), SECRET));

  // Uppercase hex is tolerated.
  const upper = new URLSearchParams({ ...unsigned, hmac: expected.toUpperCase() });
  assert(verifyUnitySignature(parseUnityCallback(upper), SECRET));

  // Changed user id → invalid.
  const tampered = new URLSearchParams({ ...unsigned, sid: "22222222-2222-2222-2222-222222222222", hmac: expected });
  assert(!verifyUnitySignature(parseUnityCallback(tampered), SECRET));

  // Wrong secret, missing secret, missing hmac → invalid.
  assert(!verifyUnitySignature(parseUnityCallback(qs), "other"));
  assert(!verifyUnitySignature(parseUnityCallback(qs), null));
  assert(!verifyUnitySignature(parseUnityCallback(new URLSearchParams(unsigned)), SECRET));
});

Deno.test("signs URL-decoded values", () => {
  const cb = parseUnityCallback(new URLSearchParams("sid=a%20b&oid=o1"));
  assertEquals(cb.sid, "a b");
  assertEquals(unitySignatureBase(cb.params), "oid=o1,sid=a b");
});

Deno.test("IP allowlist: exact IPs and IPv4 CIDRs", () => {
  const list = ["203.0.113.7", "198.51.100.0/24", "10.0.0.0/8"];
  assert(ipAllowed("203.0.113.7", list));
  assert(ipAllowed("198.51.100.255", list));
  assert(ipAllowed("10.200.1.1", list));
  assert(!ipAllowed("198.51.101.1", list));
  assert(!ipAllowed("203.0.113.8", list));
  assert(!ipAllowed("", list));
  assert(ipAllowed("1.2.3.4", ["0.0.0.0/0"]));
  assert(ipAllowed("192.168.1.1", ["192.168.1.1/32"]));
  assert(!ipAllowed("192.168.1.2", ["192.168.1.1/32"]));
});

Deno.test("reward coins: provider override, then ad_config, else 0", () => {
  assertEquals(unityRewardCoins({ reward_coins: 8 }, { rewarded_coins: 5 }), 8);
  assertEquals(unityRewardCoins({}, { rewarded_coins: 5 }), 5);
  assertEquals(unityRewardCoins(null, null), 0);
  assertEquals(unityRewardCoins({ reward_coins: -1 }, { rewarded_coins: 0 }), 0);
});
