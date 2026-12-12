import { assertEquals } from "jsr:@std/assert@1";
import {
  getProviderAdapter,
  hmacSha256Hex,
  md5Hex,
  sha256Hex,
} from "./providers.ts";

const dummyReq = new Request("https://example.com/postback/test", { method: "POST" });

Deno.test("All 8 provider adapters parse payload, verify signature, map coins, and detect reversals", async () => {
  const secret = "stub-secret-test";

  // 1. cpx_research
  const cpx = getProviderAdapter("cpx_research")!;
  const cpxPayload = {
    trans_id: "cpx-1",
    user_id: "11111111-1111-1111-1111-111111111111",
    amount_local: 250,
    status: "1",
    hash: md5Hex(`cpx-1-${secret}`),
  };
  const cpxParsed = cpx.parsePayload(cpxPayload, dummyReq);
  assertEquals(cpxParsed.providerTxId, "cpx-1");
  assertEquals(await cpx.verifySignature(cpxParsed, cpxPayload, secret, dummyReq), true);
  assertEquals(cpx.mapToCoins(cpxParsed, { conversion: { mode: "multiplier", multiplier: 1 } }), 250);
  assertEquals(cpx.isReversal(cpxParsed, cpxPayload), false);
  const cpxReversed = { ...cpxPayload, status: "2" };
  assertEquals(cpx.isReversal(cpx.parsePayload(cpxReversed, dummyReq), cpxReversed), true);

  // 2. timewall (USD conversion + chargeback)
  const tw = getProviderAdapter("timewall")!;
  const twPayload = {
    tid: "tw-1",
    uid: "11111111-1111-1111-1111-111111111111",
    revenue: "0.25",
    type: "credit",
    hash: sha256Hex(`11111111-1111-1111-1111-1111111111110.25${secret}`),
  };
  const twParsed = tw.parsePayload(twPayload, dummyReq);
  assertEquals(await tw.verifySignature(twParsed, twPayload, secret, dummyReq), true);
  assertEquals(tw.mapToCoins(twParsed, { conversion: { mode: "usd_to_coins", coins_per_usd: 1000 } }), 250);
  assertEquals(tw.isReversal(twParsed, { ...twPayload, type: "chargeback" }), true);

  // 3..8 standard providers
  const specs: Array<{ code: string; txField: string; amtField: string }> = [
    { code: "monlix", txField: "tx_id", amtField: "amount" },
    { code: "pubscale", txField: "transaction_token", amtField: "reward" },
    { code: "notik", txField: "tx_id", amtField: "points" },
    { code: "growdeck", txField: "tx_id", amtField: "amount" },
    { code: "spawntap", txField: "tx_id", amtField: "amount" },
    { code: "klink", txField: "tx_id", amtField: "amount" },
  ];

  for (const s of specs) {
    const adapter = getProviderAdapter(s.code)!;
    const payload: Record<string, unknown> = {
      [s.txField]: `${s.code}-tx-9`,
      user_id: "11111111-1111-1111-1111-111111111111",
      [s.amtField]: 120,
      signature: hmacSha256Hex(
        secret,
        `${s.code}-tx-9:11111111-1111-1111-1111-111111111111:120`,
      ),
    };
    const parsed = adapter.parsePayload(payload, dummyReq);
    assertEquals(parsed.providerTxId, `${s.code}-tx-9`);
    assertEquals(await adapter.verifySignature(parsed, payload, secret, dummyReq), true);
    const badPayload = { ...payload, signature: "bad-sig" };
    assertEquals(
      await adapter.verifySignature(adapter.parsePayload(badPayload, dummyReq), badPayload, secret, dummyReq),
      false,
    );
    assertEquals(adapter.mapToCoins(parsed, { conversion: { mode: "multiplier", multiplier: 1 } }), 120);
  }
});

