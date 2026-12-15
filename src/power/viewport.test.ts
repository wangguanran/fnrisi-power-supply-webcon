import { describe, expect, it } from 'vitest';
import { TraceViewport } from './viewport';

const trace = (end: number) => [10, 15, 45, end].map(t => ({ t, ma: 1, v: 2 }));
describe('dynamic chart viewport', () => {
  it('follows the latest measurement, freezes on pause and resumes at the same width', () => {
    const view = new TraceViewport();
    view.follow(60);
    expect(view.bounds(trace(60))).toEqual([10,60]);
    expect(view.bounds(trace(110))).toEqual([50,110]);
    view.fixed = view.bounds(trace(110));
    expect(view.bounds(trace(160))).toEqual([50,110]);
    view.follow();
    expect(view.bounds(trace(160))).toEqual([100,160]);
    view.follow(0);
    expect(view.bounds(trace(170))).toEqual([10,170]);
  });

  it('pans within the capture and zooms around a pinned cursor or the following tail', () => {
    const view = new TraceViewport(), points = trace(110);
    view.zoom(points, 0.5, 0.25);
    expect(view.bounds(points)).toEqual([60,110]);
    view.pan(points, [60,110], -90);
    expect(view.bounds(points)).toEqual([10,60]);
    view.zoom(points, 0.6, 0.25);
    expect(view.bounds(points)).toEqual([15,45]);
    view.pan(points, [15,45], 90);
    expect(view.bounds(points)).toEqual([80,110]);
    view.zoom(points, 10, 1);
    expect(view.bounds(points)).toEqual([10,110]);
  });
});
