import { assertEquals } from "jsr:@std/assert@1";
import {
  getProviderAdapter,
  getVideoProviderAdapter,
  hmacSha256Hex,
  parseVideoCounters,
} from "./providers.ts";
import { mapRpcError } from "./rpcErrors.ts";

const req = new Request("https://example.com/video-reward-callback", { method: "GET" });
const secret = "stub_secret_hideout";
const user = "11111111-1111-1111-1111-111111111111";

Deno.test("video adapters parse, verify strong HMAC only, and map coins", async () => {
  for (const code of ["hideout", "pixelpoint"]) {
    const adapter = getVideoProviderAdapter(code)!;
    const sig = hmacSha256Hex(secret, `vs-1:${user}:25`);
    const payload = { session_id: "vs-1", user_id: user, reward: "25", videos: "3", signature: sig };
    const parsed = adapter.parsePayload(payload, req);
    assertEquals(parsed.providerTxId, "vs-1");
    assertEquals(parsed.userId, user);
    assertEquals(await adapter.verifySignature(parsed, payload, secret, req), true);
    assertEquals(adapter.mapToCoins(parsed, { conversion: { mode: "multiplier", multiplier: 2 } }), 50);

    // weak tx-only HMAC is NOT accepted for video providers
    const weak = { ...payload, signature: hmacSha256Hex(secret, "vs-1") };
    assertEquals(await adapter.verifySignature(adapter.parsePayload(weak, req), weak, secret, req), false);
    // tampered amount fails
    const tampered = { ...payload, reward: "2500" };
    assertEquals(await adapter.verifySignature(adapter.parsePayload(tampered, req), tampered, secret, req), false);
    assertEquals(await adapter.verifySignature(parsed, payload, null, req), false);
  }
});

Deno.test("video providers are not reachable through the generic offerwall postback", () => {
  assertEquals(getProviderAdapter("hideout"), null);
  assertEquals(getProviderAdapter("pixelpoint"), null);
  assertEquals(getVideoProviderAdapter("cpx_research"), null);
});

Deno.test("parseVideoCounters reads optional counters", () => {
  assertEquals(parseVideoCounters({ videos_watched: "4", minutes: 7 }), { videos: 4, minutes: 7 });
  assertEquals(parseVideoCounters({ videos: "-1" }), { videos: 0, minutes: 0 });
});

Deno.test("mapRpcError maps SQL exception prefixes to HTTP errors", () => {
  const e1 = mapRpcError({ message: "NOT_FOUND: game not found" }, "x");
  assertEquals([e1.statusCode, e1.code, e1.message], [404, "NOT_FOUND", "game not found"]);
  assertEquals(mapRpcError({ message: "DAILY_CAP_REACHED: limit" }, "x").statusCode, 429);
  assertEquals(mapRpcError({ message: "ACCOUNT_BANNED: account is banned" }, "x").statusCode, 403);
  assertEquals(mapRpcError({ message: "VALIDATION_ERROR: bad" }, "x").statusCode, 400);
  const e2 = mapRpcError({ message: "deadlock detected" }, "rpc failed");
  assertEquals([e2.statusCode, e2.code], [500, "INTERNAL_ERROR"]);
});

Deno.test("mapRpcError maps Sprint 8 store/quest codes", () => {
  assertEquals(mapRpcError({ message: "INSUFFICIENT_BALANCE: available 0 < required 10" }, "x").statusCode, 402);
  assertEquals(mapRpcError({ message: "INVALID_STATE_TRANSITION: cannot fail" }, "x").statusCode, 409);
  assertEquals(mapRpcError({ message: "NOT_COMPLETED: step 2 of 3 is not complete" }, "x").code, "NOT_COMPLETED");
  assertEquals(mapRpcError({ message: "MISSION_EXPIRED: quest has ended" }, "x").statusCode, 410);
});
