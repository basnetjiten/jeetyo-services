export interface DeviceFraudRow {
  device_id_hash: string;
  is_emulator?: boolean | null;
  is_rooted?: boolean | null;
  is_vpn?: boolean | null;
  fraud_flags?: string[] | null;
}

export interface FraudSignalBreakdown {
  emulator: { triggered: boolean; weight: 30 };
  root: { triggered: boolean; weight: 20 };
  vpn: { triggered: boolean; weight: 20 };
  multiple_accounts_on_device: { triggered: boolean; weight: 40; shared_account_count: number };
  velocity_gt_20_per_hour: { triggered: boolean; weight: 15; tx_count_last_hour: number };
  new_account: { triggered: boolean; weight: 5; account_age_hours: number };
}

export interface FraudScoreEvaluation {
  score: number;
  raw_score: number;
  reasons: string[];
  signals: FraudSignalBreakdown;
}

export function computeDeviceFlags(input: {
  isEmulator: boolean;
  isRooted: boolean;
  isVpn: boolean;
  otherAccountCount: number;
}): string[] {
  const flags: string[] = [];
  if (input.isEmulator) flags.push("emulator");
  if (input.isRooted) flags.push("rooted");
  if (input.isVpn) flags.push("vpn");
  if (input.otherAccountCount > 0) flags.push("multiple_accounts");
  return flags;
}

export function evaluateFraudScore(input: {
  devices: DeviceFraudRow[];
  otherAccountCount: number;
  txCountLastHour: number;
  accountCreatedAt: string;
  nowMs?: number;
}): FraudScoreEvaluation {
  const now = input.nowMs ?? Date.now();
  const createdMs = new Date(input.accountCreatedAt).getTime();
  const accountAgeHours = Number.isFinite(createdMs)
    ? Math.max(0, Number(((now - createdMs) / (1000 * 60 * 60)).toFixed(2)))
    : 0;

  const hasEmulator = input.devices.some(
    (d) => Boolean(d.is_emulator) || Boolean(d.fraud_flags?.includes("emulator")),
  );
  const hasRoot = input.devices.some(
    (d) => Boolean(d.is_rooted) || Boolean(d.fraud_flags?.includes("rooted")),
  );
  const hasVpn = input.devices.some(
    (d) => Boolean(d.is_vpn) || Boolean(d.fraud_flags?.includes("vpn")),
  );
  const hasMultipleAccounts = input.otherAccountCount > 0;
  const hasVelocity = input.txCountLastHour > 20;
  const isNewAccount = accountAgeHours < 24;

  let rawScore = 0;
  const reasons: string[] = [];

  if (hasEmulator) {
    rawScore += 30;
    reasons.push("emulator");
  }
  if (hasRoot) {
    rawScore += 20;
    reasons.push("root");
  }
  if (hasVpn) {
    rawScore += 20;
    reasons.push("vpn");
  }
  if (hasMultipleAccounts) {
    rawScore += 40;
    reasons.push("multiple_accounts_on_device");
  }
  if (hasVelocity) {
    rawScore += 15;
    reasons.push("velocity");
  }
  if (isNewAccount) {
    rawScore += 5;
    reasons.push("new_account");
  }

  return {
    score: Math.min(100, Math.max(0, rawScore)),
    raw_score: rawScore,
    reasons,
    signals: {
      emulator: { triggered: hasEmulator, weight: 30 },
      root: { triggered: hasRoot, weight: 20 },
      vpn: { triggered: hasVpn, weight: 20 },
      multiple_accounts_on_device: {
        triggered: hasMultipleAccounts,
        weight: 40,
        shared_account_count: input.otherAccountCount,
      },
      velocity_gt_20_per_hour: {
        triggered: hasVelocity,
        weight: 15,
        tx_count_last_hour: input.txCountLastHour,
      },
      new_account: {
        triggered: isNewAccount,
        weight: 5,
        account_age_hours: accountAgeHours,
      },
    },
  };
}
