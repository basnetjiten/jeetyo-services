export const COINS_PER_NPR = 100;

export const KATHMANDU_TZ = 'Asia/Kathmandu';

/** Converts integer coin balance to NPR numeric value (100 coins = 1 NPR). */
export function coinsToNpr(coins: number): number {
  return Number((coins / COINS_PER_NPR).toFixed(2));
}

/** Formats a Date as YYYY-MM-DD in Asia/Kathmandu local calendar time. */
export function getKathmanduDate(date: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: KATHMANDU_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}
