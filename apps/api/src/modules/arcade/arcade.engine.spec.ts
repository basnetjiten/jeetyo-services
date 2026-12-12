import {
  buildScratchGrid,
  buildSlotReels,
  DEFAULT_SLOT_SYMBOLS,
  evaluatePayline,
  followPearl,
  generateCupsRounds,
  withProbabilities,
} from './arcade.engine';

const PRIZES = ['none', 'coin', 'clover', 'star', 'gem', 'crown', 'pearl'].map((symbol) => ({
  symbol,
}));

function counts(cells: string[]) {
  return cells.reduce((m, c) => m.set(c, (m.get(c) ?? 0) + 1), new Map<string, number>());
}

describe('arcade engine', () => {
  describe('Three Cups', () => {
    it('follows the pearl through swaps', () => {
      expect(followPearl(0, [])).toBe(0);
      expect(followPearl(0, [[0, 1]])).toBe(1);
      expect(
        followPearl(0, [
          [0, 1],
          [1, 2],
        ]),
      ).toBe(2);
      expect(
        followPearl(0, [
          [0, 1],
          [1, 2],
          [0, 2],
        ]),
      ).toBe(0);
      expect(followPearl(2, [[0, 1]])).toBe(2);
    });

    it('generates the configured rounds with a consistent answer', () => {
      const rounds = generateCupsRounds([
        { swaps: 6, swap_ms: 520 },
        { swaps: 9, swap_ms: 400 },
        { swaps: 13, swap_ms: 300 },
      ]);
      expect(rounds.map((r) => r.swaps.length)).toEqual([6, 9, 13]);
      for (const r of rounds) {
        expect(r.start_cup).toBeGreaterThanOrEqual(0);
        expect(r.start_cup).toBeLessThanOrEqual(2);
        expect(r.pearl_cup).toBe(followPearl(r.start_cup, r.swaps));
        for (const [a, b] of r.swaps) expect(a).not.toBe(b);
      }
    });

    it('clamps silly configs', () => {
      const [r] = generateCupsRounds([{ swaps: 999, swap_ms: 1 }]);
      expect(r.swaps.length).toBe(40);
      expect(r.swap_ms).toBe(150);
    });
  });

  describe('Scratch grid', () => {
    it('a winning card shows the prize symbol exactly 3 times and nothing else 3 times', () => {
      for (let i = 0; i < 300; i++) {
        const grid = buildScratchGrid('gem', PRIZES);
        const c = counts(grid);
        expect(grid).toHaveLength(9);
        expect(c.get('gem')).toBe(3);
        for (const [s, n] of c) if (s !== 'gem') expect(n).toBeLessThanOrEqual(2);
        expect(grid).not.toContain('none');
      }
    });

    it('a losing card never shows 3 of a kind', () => {
      for (let i = 0; i < 300; i++) {
        const grid = buildScratchGrid('none', PRIZES);
        expect(grid).toHaveLength(9);
        for (const n of counts(grid).values()) expect(n).toBeLessThanOrEqual(2);
      }
    });

    it('still terminates with a tiny prize table', () => {
      expect(buildScratchGrid('none', [{ symbol: 'none' }, { symbol: 'coin' }])).toHaveLength(9);
    });
  });

  describe('Slot reels', () => {
    it('pays exactly the drawn outcome on the middle row', () => {
      for (const count of [3, 4, 5]) {
        for (let i = 0; i < 200; i++) {
          const reels = buildSlotReels({ symbol: 'seven', match_count: count });
          expect(reels).toHaveLength(5);
          reels.forEach((r) => expect(r).toHaveLength(3));
          expect(evaluatePayline(reels)).toEqual(['seven', count]);
        }
      }
    });

    it('a no-win spin never shows 3 equal from reel 1', () => {
      for (let i = 0; i < 500; i++) {
        const reels = buildSlotReels({ symbol: null, match_count: null });
        expect(evaluatePayline(reels)).toBeNull();
        reels.flat().forEach((s) => expect(DEFAULT_SLOT_SYMBOLS).toContain(s));
      }
    });
  });

  it('probabilities follow the weights', () => {
    const { total, rows } = withProbabilities([{ weight: 1 }, { weight: 3 }]);
    expect(total).toBe(4);
    expect(rows.map((r) => r.probability)).toEqual([0.25, 0.75]);
    expect(rows.map((r) => r.percent)).toEqual([25, 75]);
  });
});
