import type { PowerPoint } from './stats';
import { windowRange } from './window';

export type Interval = [number, number];

function fit(points: readonly PowerPoint[], start: number, width: number): Interval {
  const first = points[0].t, last = points[points.length - 1].t;
  if (width >= last - first) return [first, last];
  if (start <= first) return [first, first + width];
  if (start + width >= last) return [last - width, last];
  return [start, start + width];
}

/** The plotted time bounds also drive the statistics unless a subrange is selected. */
export class TraceViewport {
  seconds = 0;
  fixed: Interval | null = null;

  follow(seconds = this.seconds) {
    this.seconds = seconds;
    this.fixed = null;
  }

  bounds(points: readonly PowerPoint[]): Interval {
    return this.fixed ?? windowRange(points, this.seconds) ?? [points[0].t, points[points.length - 1].t];
  }

  pan(points: readonly PowerPoint[], initial: Interval, offset: number) {
    this.fixed = fit(points, initial[0] + offset, initial[1] - initial[0]);
  }

  zoom(points: readonly PowerPoint[], factor: number, anchor: number) {
    const [a, b] = this.bounds(points);
    const total = points[points.length - 1].t - points[0].t;
    const span = Math.min(total, Math.max(0.001, (b - a) * factor));
    this.seconds = span >= total ? 0 : span;
    if (this.fixed) this.fixed = fit(points, a + (b - a - span) * anchor, span);
  }
}
