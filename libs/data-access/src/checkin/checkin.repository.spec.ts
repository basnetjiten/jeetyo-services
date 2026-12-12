import { daysBetween } from './checkin.repository';

describe('daysBetween (NPT calendar dates)', () => {
  it('counts whole days, including across month/year ends', () => {
    expect(daysBetween('2026-12-04', '2026-12-04')).toBe(0);
    expect(daysBetween('2026-12-03', '2026-12-04')).toBe(1);
    expect(daysBetween('2026-12-01', '2026-12-04')).toBe(3);
    expect(daysBetween('2026-12-31', '2027-01-02')).toBe(2);
  });
});
