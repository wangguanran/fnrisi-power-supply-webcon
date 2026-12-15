import { describe, expect, it } from 'vitest';
import { clipWithPower, summarize } from './stats';
import { validDuration, windowLabel, windowRange, windowSeconds } from './window';
import { MAX_CAPTURE_POINTS } from './rates';

const sample = (t: number) => ({ t, v: 4, ma: t });

describe('power windows', () => {
  it('includes both boundaries of the last ten minutes at 1 kHz', () => {
    const points = Array.from({ length: MAX_CAPTURE_POINTS }, (_, i) => ({ t:i / 1000, v:4, ma:2 }));
    const range = windowRange(points, 600)!;
    expect(range).toEqual([59.999, 659.999]);
    expect(summarize(points, ...range)).toMatchObject({ duration_s:600, sample_count:600001, average_power_mw:8 });
  });

  it('follows new readings with a 10 minute window and clips short series to their actual times', () => {
    const points = [sample(30), sample(90)];
    expect(windowRange(points, 600)).toEqual([30, 90]);
    points.push(sample(700));
    expect(windowRange(points, 600)).toEqual([100, 700]);
    points.push(sample(723));
    expect(windowRange(points, 600)).toEqual([123, 723]);
    expect(windowLabel(600)).toBe('最近 10 分钟');
  });

  it('keeps the custom unit and uses the same interpolated boundaries for statistics and export', () => {
    const points = [sample(0), sample(2), sample(110)];
    const custom = { duration: 1.5, unit: 'min' } as const;
    const range = windowRange(points, custom)!;
    expect(range).toEqual([20, 110]);
    expect(windowRange(points, { duration: 90, unit: 's' })).toEqual(range);
    expect(windowLabel(custom)).toBe('最近 1.5 分钟');
    expect(summarize(points, ...range)).toMatchObject({ duration_s: 90, average_power_mw: 260 });
    expect(clipWithPower(points, ...range).map(p => p.t)).toEqual(range);
  });

  it('leaves whole captures and sessions waiting for the next reading unselected', () => {
    expect(windowRange([], 600)).toBeNull();
    expect(windowRange([sample(0)], 600)).toBeNull();
    expect(windowRange([sample(0), sample(700)], 0)).toBeNull();
  });

  it('allows decimal times and rejects zero, negative, overflowing and unrepresentable durations', () => {
    expect(validDuration(0.001)).toBe(true);
    expect(validDuration(windowSeconds({ duration: 0.125, unit: 'min' }))).toBe(true);
    for (const n of [0, -1, 1e-10, Number.NaN, Infinity, Number.MAX_VALUE]) {
      expect(validDuration(n)).toBe(false);
    }
  });
});
