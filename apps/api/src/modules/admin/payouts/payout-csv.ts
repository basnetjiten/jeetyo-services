/**
 * CSV for manual bulk payout (eSewa / Khalti / bank / PayPal / UPI portals).
 * `amount` + `currency` is what to pay; `amount_npr` is the coins' NPR value for accounting.
 * - RFC 4180 quoting.
 * - Formula-injection guard: cells starting with = + - @ (or tab/CR) are prefixed with '.
 */
export function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(header: string[], rows: unknown[][]): string {
  return [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

export const PAYOUT_CSV_HEADER = [
  'withdrawal_id',
  'user_email',
  'method',
  'account_id',
  'account_name',
  'bank_name',
  'amount_npr',
  'currency',
  'amount',
];
