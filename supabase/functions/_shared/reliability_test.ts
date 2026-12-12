import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import { DLQ_REPLAY_HEADER, isTransientError, isTrustedReplay, withRetry } from "./reliability.ts";

Deno.test("isTransientError recognises deadlocks, timeouts, 5xx and network failures only", () => {
  assertEquals(isTransientError({ code: "40P01", message: "deadlock detected" }), true);
  assertEquals(isTransientError({ code: "40001", message: "could not serialize" }), true);
  assertEquals(isTransientError({ status: 503, message: "Service Unavailable" }), true);
  assertEquals(isTransientError(new TypeError("fetch failed")), true);
  assertEquals(isTransientError({ code: "P0001", message: "INSUFFICIENT_BALANCE: available 0" }), false);
  assertEquals(isTransientError({ code: "23505", message: "duplicate key" }), false);
});

Deno.test("withRetry retries transient errors then succeeds; never retries business errors", async () => {
  let calls = 0;
  const ok = await withRetry(async () => {
    calls++;
    return calls < 3 ? { data: null, error: { code: "40P01", message: "deadlock" } } : { data: 1, error: null };
  }, { baseMs: 1 });
  assertEquals([calls, ok.data], [3, 1]);

  calls = 0;
  const biz = await withRetry(async () => {
    calls++;
    return { data: null, error: { code: "P0001", message: "INVALID_AMOUNT" } };
  }, { baseMs: 1 });
  assertEquals(calls, 1);
  assertEquals((biz.error as { code: string }).code, "P0001");

  calls = 0;
  await assertRejects(() => withRetry(async () => { calls++; throw new TypeError("fetch failed"); }, { attempts: 2, baseMs: 1 }));
  assertEquals(calls, 2);
});

Deno.test("isTrustedReplay requires the DLQ header AND the service-role bearer token", () => {
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-service-key");
  const mk = (h: Record<string, string>) => new Request("https://x/postback/cpx", { headers: h });
  assertEquals(isTrustedReplay(mk({ [DLQ_REPLAY_HEADER]: "1", authorization: "Bearer test-service-key" })), true);
  assertEquals(isTrustedReplay(mk({ [DLQ_REPLAY_HEADER]: "1", authorization: "Bearer wrong" })), false);
  assertEquals(isTrustedReplay(mk({ authorization: "Bearer test-service-key" })), false);
  assertEquals(isTrustedReplay(mk({ [DLQ_REPLAY_HEADER]: "1" })), false);
});
