import { spinOdds } from './spin.service';

const seg = (label: string, reward_coins: number, weight: number, sort_order = 0) => ({
  id: label,
  label,
  reward_coins,
  weight,
  color_hex: '#000000',
  sort_order,
});

describe('spinOdds (published odds = draw weights)', () => {
  it('probabilities are weight / total and sum to 1', () => {
    const odds = spinOdds([seg('5', 5, 50), seg('10', 10, 30), seg('50', 50, 15), seg('200', 200, 5)]);
    expect(odds.total_weight).toBe(100);
    expect(odds.segments.map((s) => s.percent)).toEqual([50, 30, 15, 5]);
    expect(odds.segments.reduce((a, s) => a + s.probability, 0)).toBeCloseTo(1, 10);
    // 5*.5 + 10*.3 + 50*.15 + 200*.05 = 2.5 + 3 + 7.5 + 10
    expect(odds.expected_coins).toBe(23);
    expect(odds.coins_per_npr).toBe(100);
    expect(odds.method).toMatch(/random/i);
  });

  it('rounds display percent but keeps exact probability', () => {
    const odds = spinOdds([seg('a', 1, 1), seg('b', 2, 2)]);
    expect(odds.segments[0].percent).toBe(33.33);
    expect(odds.segments[0].probability).toBeCloseTo(1 / 3, 12);
  });

  it('empty or zero-weight config never divides by zero', () => {
    expect(spinOdds([]).segments).toEqual([]);
    expect(spinOdds([seg('x', 5, 0)]).segments[0].probability).toBe(0);
  });
});
