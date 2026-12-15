import { describe, expect, it } from 'vitest';
import { clip, clipWithPower, summarize, type PowerPoint } from './stats';

const points: PowerPoint[] = [
  { t: 0, v: 4, ma: 10 },
  { t: 1, v: 4, ma: 20 },
  { t: 4, v: 4, ma: 40 },
];

describe('time-weighted power analysis', () => {
  it('matches the MCP reference for irregularly spaced samples', () => {
    expect(summarize(points)).toEqual({
      start_s: 0, end_s: 4, duration_s: 4, sample_count: 3, max_gap_s: 3,
      average_power_mw: 105, average_current_ma: 26.25, average_voltage_v: 4,
      peak_power_mw: 160, min_power_mw: 40, peak_current_ma: 40, min_current_ma: 10,
      peak_voltage_v: 4, min_voltage_v: 4,
      energy_mwh: 420 / 3600, charge_mah: 105 / 3600,
      method: 'time_weighted_trapezoid',
    });
  });

  it('integrates the instantaneous power when voltage and current vary together', () => {
    const ramp = [{ t: 1, v: 2, ma: 10 }, { t: 5, v: 6, ma: 30 }];
    expect(summarize(ramp).average_power_mw).toBe(100);
    // Interpolate the 20 -> 180 mW power segment, not the product of two means.
    expect(summarize(ramp, 2, 4)).toMatchObject({
      sample_count: 0, max_gap_s: 4, average_power_mw: 100,
      average_voltage_v: 4, peak_voltage_v: 5, min_voltage_v: 3,
      average_current_ma: 20, peak_current_ma: 25, min_current_ma: 15,
      min_power_mw: 60, peak_power_mw: 140, energy_mwh: 200 / 3600,
    });
    expect(clip(ramp, 2, 4)).toEqual([{ t: 2, v: 3, ma: 15 }, { t: 4, v: 5, ma: 25 }]);
  });

  it('finds current and voltage extrema independently inside the selection', () => {
    const trace = [
      { t: 0, v: 10, ma: 1 }, { t: 1, v: 2, ma: 8 },
      { t: 2, v: 6, ma: 2 }, { t: 3, v: 4, ma: 12 },
    ];
    expect(summarize(trace, 0.75, 2.5)).toMatchObject({
      min_current_ma: 2, peak_current_ma: 8, min_voltage_v: 2, peak_voltage_v: 6,
      min_power_mw: 12, peak_power_mw: 30,
    });
  });

  it('exports independent power values for the two boundary points and the original interior point', () => {
    const source = [{ t: 0, v: 2, ma: 10 }, { t: 2, v: 6, ma: 30 }, { t: 6, v: 4, ma: 20 }];
    const rows = clipWithPower(source, 1, 4);
    expect(rows).toEqual([
      { t: 1, v: 4, ma: 20, mw: 100 },
      { t: 2, v: 6, ma: 30, mw: 180 },
      { t: 4, v: 5, ma: 25, mw: 130 },
    ]);
    const area = (rows[0].mw + rows[1].mw) / 2 + (rows[1].mw + rows[2].mw);
    expect(summarize(source, 1, 4).energy_mwh).toBe(area / 3600);
  });

  it('counts the original endpoints exactly once and ignores gaps outside the range', () => {
    expect(summarize(points, undefined, 1)).toMatchObject({ sample_count: 2, max_gap_s: 1, average_power_mw: 60 });
    expect(summarize(points, 1)).toMatchObject({ sample_count: 2, max_gap_s: 3, average_power_mw: 120 });
    expect(clip(points, 1, 4)).toEqual(points.slice(1));
  });

  it('takes independent copies and includes the partial areas on both sides', () => {
    const selected = clip(points, 0.5, 2.5);
    expect(selected).toEqual([{ t: 0.5, v: 4, ma: 15 }, points[1], { t: 2.5, v: 4, ma: 30 }]);
    expect(selected[1]).not.toBe(points[1]);
    expect(summarize(points, 0.5, 2.5)).toMatchObject({
      duration_s: 2, sample_count: 1, max_gap_s: 3, average_power_mw: 92.5,
    });
  });

  it('handles fractional milliseconds, inactive loads and hour conversion', () => {
    const off = [{ t: 0, v: 0, ma: 0 }, { t: 0.00005, v: 0, ma: 0 }];
    expect(summarize(off)).toMatchObject({ average_power_mw: 0, min_power_mw: 0, energy_mwh: 0 });
    const steady = [1.5, 1.51, 900.1, 3601.5].map(t => ({ t, v: 4.2, ma: 0.001 }));
    const s = summarize(steady);
    expect(s.charge_mah).toBeCloseTo(0.001, 14);
    expect(s.energy_mwh).toBeCloseTo(0.0042, 14);
    expect(s.average_power_mw).toBeCloseTo(0.0042, 14);
  });

  it('does not spread a long session onto the argument stack', () => {
    const session = Array.from({ length: 200_000 }, (_, t) => ({ t, v: 5, ma: 20 }));
    expect(summarize(session)).toMatchObject({ sample_count: 200_000, peak_power_mw: 100, average_power_mw: 100 });
  });

  it.each([[-1, 1], [0, 5], [3, 2], [1, 1], [NaN, 1], [1, Infinity]])(
    'rejects an invalid selection [%s, %s]', (start, end) => {
      expect(() => summarize(points, start, end)).toThrow(RangeError);
      expect(() => clip(points, start, end)).toThrow(RangeError);
      expect(() => clipWithPower(points, start, end)).toThrow(RangeError);
    },
  );

  it('rejects missing, invalid, non-increasing and overflowing measurements', () => {
    for (const invalid of [
      [], [points[0]], [points[0], points[0]], [points[0], points[2], points[1]],
      [{ ...points[0], t: -1 }, points[1]], [points[0], { ...points[1], t: NaN }],
      [points[0], { ...points[1], ma: -1 }], [points[0], { ...points[1], v: Infinity }],
      [points[0], { ...points[1], v: Number.MAX_VALUE }],
      [points[0], { ...points[1], t: Number.MAX_VALUE }],
    ]) {
      expect(() => summarize(invalid)).toThrow(RangeError);
    }
  });
});
