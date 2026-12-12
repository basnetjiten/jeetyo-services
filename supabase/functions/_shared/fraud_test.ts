import { assertEquals } from "jsr:@std/assert@1";
import { computeDeviceFlags, evaluateFraudScore } from "./fraud.ts";

Deno.test("computeDeviceFlags flags emulator, root, vpn, and multi-account", () => {
  assertEquals(
    computeDeviceFlags({
      isEmulator: true,
      isRooted: true,
      isVpn: false,
      otherAccountCount: 1,
    }),
    ["emulator", "rooted", "multiple_accounts"],
  );

  assertEquals(
    computeDeviceFlags({
      isEmulator: false,
      isRooted: false,
      isVpn: false,
      otherAccountCount: 0,
    }),
    [],
  );
});

Deno.test("evaluateFraudScore applies exact Sprint 1 weights and clamps at 100", () => {
  const now = Date.parse("2026-11-28T12:00:00Z");

  // Emulator (+30) + root (+20) + vpn (+20) + multi-account (+40) + velocity (+15) + new (+5) = 130 -> 100
  const maxResult = evaluateFraudScore({
    devices: [{ device_id_hash: "abc", is_emulator: true, is_rooted: true, is_vpn: true }],
    otherAccountCount: 2,
    txCountLastHour: 21,
    accountCreatedAt: "2026-11-28T11:00:00Z",
    nowMs: now,
  });
  assertEquals(maxResult.score, 100);
  assertEquals(maxResult.raw_score, 130);
  assertEquals(maxResult.reasons, [
    "emulator",
    "root",
    "vpn",
    "multiple_accounts_on_device",
    "velocity",
    "new_account",
  ]);

  // Exactly 20 tx/hr should NOT trigger velocity (>20 required), older account (>24h) should NOT trigger new_account
  const cleanResult = evaluateFraudScore({
    devices: [{ device_id_hash: "abc", is_emulator: false, is_rooted: false, is_vpn: false }],
    otherAccountCount: 0,
    txCountLastHour: 20,
    accountCreatedAt: "2026-11-26T00:00:00Z",
    nowMs: now,
  });
  assertEquals(cleanResult.score, 0);
  assertEquals(cleanResult.reasons, []);

  // Partial score: emulator (+30) + new account (+5) = 35
  const partialResult = evaluateFraudScore({
    devices: [{ device_id_hash: "abc", is_emulator: true, is_rooted: false, is_vpn: false }],
    otherAccountCount: 0,
    txCountLastHour: 5,
    accountCreatedAt: "2026-11-28T10:00:00Z",
    nowMs: now,
  });
  assertEquals(partialResult.score, 35);
  assertEquals(partialResult.reasons, ["emulator", "new_account"]);
});
