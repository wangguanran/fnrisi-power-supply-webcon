import { describe, expect, it } from 'vitest';
import { summarizeTrace, visibleTrace } from './trace';
import { summarize } from './stats';
import type { PowerPoint } from './stats';

describe('visible power trace', () => {
  it('uses original time-weighted readings including fractional edges after panning', () => {
    const points = Array.from({ length: 100 }, (_, i) =>
      ({ t: i * i / 100, v: i % 5 + 1, ma: i === 50 ? 140 : i / 10 }));
    for (const [start, end] of [[0, 0.003], [24.3, 25.7], [25.3, 25.5], [89.8, 98.01], [1, 90]]) {
      expect(summarizeTrace(points, start, end)).toEqual(summarize(points, start, end));
    }
  });

  it('keeps only visible readings and interpolates both edges of the plot', () => {
    const points = [150, 2, 3, 4, 95].map((ma, t) => ({ t, v: 4, ma }));
    expect(visibleTrace(points, 1.5, 2.25, 'ma', 800)).toEqual({
      samples: [{ t: 1.5, value: 2.5 }, { t: 2, value: 3 }, { t: 2.25, value: 3.25 }],
      min: 2.5, max: 3.25,
    });
  });

  it('interpolates instantaneous power independently for sub-sample windows', () => {
    const points = [{ t: 1, v: 2, ma: 10 }, { t: 5, v: 6, ma: 30 }];
    expect(visibleTrace(points, 2, 4, 'mw', 1)).toEqual({
      samples: [{ t: 2, value: 60 }, { t: 4, value: 140 }], min: 60, max: 140,
    });
    expect(visibleTrace(points, 2, 4, 'v', 1).samples).toEqual([{ t: 2, value: 3 }, { t: 4, value: 5 }]);
    expect(visibleTrace(points, 2, 4, 'ma', 1).samples).toEqual([{ t: 2, value: 15 }, { t: 4, value: 25 }]);
  });

  it('retains spikes and troughs in order, even if the edges are neither', () => {
    const points = [4, 140, 3, 2, 6, 5, 1, 89, 4].map((ma, t) => ({ t, v: 4, ma }));
    const trace = visibleTrace(points, 0, 8, 'ma', 2);
    expect(trace.samples.map(p => p.t)).toEqual([0, 1, 3, 6, 7, 8]);
    expect(trace.samples.map(p => p.value)).toEqual([4, 140, 2, 1, 89, 4]);
    expect([trace.min, trace.max]).toEqual([1, 140]);
  });

  it('keeps endpoints once on a flat trace at a single pixel', () => {
    const points = [0, 1, 2, 3].map(t => ({ t, v: 4, ma: 0 }));
    expect(visibleTrace(points, 0, 3, 'ma', 1)).toEqual({
      samples: [{ t: 0, value: 0 }, { t: 3, value: 0 }], min: 0, max: 0,
    });
  });

  it('seeks directly to a short window of a large capture', () => {
    let reads = 0;
    const points = new Proxy(new Array<PowerPoint>(660_000), {
      get(target, key) {
        if (key === 'length') return target.length;
        reads++;
        const i = Number(key);
        return { t: i / 1000, v: 5, ma: i === 659_950 ? 150 : 3 };
      },
    });
    const trace = visibleTrace(points, 659.9, 659.999, 'ma', 8);
    expect(reads).toBeLessThan(500);
    expect(trace.samples.length).toBeLessThanOrEqual(18);
    expect(trace.max).toEqual(150);
    expect(trace.samples[0].t).toBe(659.9);
    expect(trace.samples.at(-1)?.t).toBe(659.999);
  });
});
