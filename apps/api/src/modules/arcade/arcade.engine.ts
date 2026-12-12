import { randomInt } from 'crypto';
import type { CupsRoundSecret, ScratchPrizeRecord, SlotOutcomeRecord } from '@app/data-access';

/**
 * Pure helpers for the arcade games. The prize/outcome is always drawn in Postgres; these
 * functions only build what the app shows so it agrees with that draw, and generate the
 * Three Cups shuffles. `rand(n)` returns an integer in [0, n) (crypto RNG by default).
 */
export type Rand = (n: number) => number;
export const cryptoRand: Rand = (n) => randomInt(0, n);

function pick<T>(items: readonly T[], rand: Rand): T {
  return items[rand(items.length)];
}

function shuffle<T>(items: T[], rand: Rand): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ── Three Cups ────────────────────────────────────────────────────────────────
export interface CupsRoundConfig {
  swaps: number;
  swap_ms: number;
}

export const DEFAULT_CUPS_ROUNDS: CupsRoundConfig[] = [
  { swaps: 6, swap_ms: 520 },
  { swaps: 9, swap_ms: 400 },
  { swaps: 13, swap_ms: 300 },
];

/** Position of the pearl after the swaps: each swap exchanges the cups at two positions. */
export function followPearl(startCup: number, swaps: [number, number][]): number {
  return swaps.reduce((pos, [a, b]) => (pos === a ? b : pos === b ? a : pos), startCup);
}

export function generateCupsRounds(
  config: CupsRoundConfig[],
  rand: Rand = cryptoRand,
): CupsRoundSecret[] {
  const pairs: [number, number][] = [
    [0, 1],
    [1, 2],
    [0, 2],
  ];
  return config.map((round) => {
    const swapCount = Math.min(Math.max(Math.floor(round.swaps), 1), 40);
    const swapMs = Math.min(Math.max(Math.floor(round.swap_ms), 150), 2000);
    const startCup = rand(3);
    const swaps: [number, number][] = [];
    for (let i = 0; i < swapCount; i++) {
      swaps.push([...pick(pairs, rand)] as [number, number]);
    }
    return { start_cup: startCup, swaps, swap_ms: swapMs, pearl_cup: followPearl(startCup, swaps) };
  });
}

// ── Scratch card ──────────────────────────────────────────────────────────────
export const SCRATCH_NO_PRIZE = 'none';

/**
 * 3×3 card for a drawn prize. A winning card shows the prize symbol exactly 3 times and no
 * other symbol 3 times; a losing card ('none') shows no symbol 3 times.
 */
export function buildScratchGrid(
  winningSymbol: string,
  prizes: Pick<ScratchPrizeRecord, 'symbol'>[],
  rand: Rand = cryptoRand,
): string[] {
  const all = [...new Set(prizes.map((p) => p.symbol).filter((s) => s !== SCRATCH_NO_PRIZE))];
  const fillers = all.filter((s) => s !== winningSymbol);
  if (fillers.length < 5) {
    // 6 (or 9) cells with at most 2 of each need ≥3 (≥5) symbols; pad with neutral ones.
    for (const extra of ['coin', 'clover', 'star', 'gem', 'crown', 'pearl', 'heart']) {
      if (extra !== winningSymbol && !fillers.includes(extra)) fillers.push(extra);
    }
  }
  const cells: string[] = [];
  const isWin = winningSymbol !== SCRATCH_NO_PRIZE;
  if (isWin) cells.push(winningSymbol, winningSymbol, winningSymbol);
  const counts = new Map<string, number>();
  while (cells.length < 9) {
    const s = pick(fillers, rand);
    const c = counts.get(s) ?? 0;
    if (c >= 2) continue;
    counts.set(s, c + 1);
    cells.push(s);
  }
  return shuffle(cells, rand);
}

// ── Mega Slots ────────────────────────────────────────────────────────────────
export const SLOT_REELS = 5;
export const SLOT_ROWS = 3;
export const SLOT_PAYLINE_ROW = 1;
export const DEFAULT_SLOT_SYMBOLS = [
  'cherry',
  'lemon',
  'grape',
  'bell',
  'star',
  'seven',
  'diamond',
];

/**
 * Reels (5 × 3, top→bottom) whose middle row pays exactly the drawn outcome: `count`
 * of `symbol` from reel 1 and, when count < 5, a different symbol on the next reel. A
 * no-win outcome never shows 3 equal symbols from reel 1. Other rows are decoration.
 */
export function buildSlotReels(
  outcome: Pick<SlotOutcomeRecord, 'symbol' | 'match_count'>,
  symbols: string[] = DEFAULT_SLOT_SYMBOLS,
  rand: Rand = cryptoRand,
): string[][] {
  const pool = symbols.length >= 2 ? symbols : DEFAULT_SLOT_SYMBOLS;
  const line: string[] = [];
  if (outcome.symbol && outcome.match_count) {
    const count = Math.min(Math.max(outcome.match_count, 1), SLOT_REELS);
    for (let i = 0; i < count; i++) line.push(outcome.symbol);
    if (count < SLOT_REELS)
      line.push(
        pick(
          pool.filter((s) => s !== outcome.symbol),
          rand,
        ),
      );
  } else {
    const first = pick(pool, rand);
    const second = pick(pool, rand);
    line.push(first, second);
    line.push(
      first === second
        ? pick(
            pool.filter((s) => s !== first),
            rand,
          )
        : pick(pool, rand),
    );
  }
  while (line.length < SLOT_REELS) line.push(pick(pool, rand));

  return line.map((middle) => {
    const reel = [pick(pool, rand), middle, pick(pool, rand)];
    return reel;
  });
}

/** Middle-row result of a reel set: [symbol, count] when ≥3 equal from reel 1, else null. */
export function evaluatePayline(reels: string[][]): [string, number] | null {
  const line = reels.map((r) => r[SLOT_PAYLINE_ROW]);
  let n = 1;
  while (n < line.length && line[n] === line[0]) n++;
  return n >= 3 ? [line[0], n] : null;
}

// ── Odds disclosure (same weights the draw uses) ─────────────────────────────
export function withProbabilities<T extends { weight: number }>(rows: T[]) {
  const total = rows.reduce((sum, r) => sum + Math.max(0, Number(r.weight) || 0), 0);
  return {
    total,
    rows: rows.map((r) => {
      const probability = total > 0 ? Math.max(0, Number(r.weight) || 0) / total : 0;
      return { ...r, probability, percent: Math.round(probability * 10000) / 100 };
    }),
  };
}

export const ODDS_METHOD =
  'Each play draws one result on our server using a cryptographically secure random number, ' +
  'with chance proportional to the weight shown. The app only animates the result and cannot influence it.';
