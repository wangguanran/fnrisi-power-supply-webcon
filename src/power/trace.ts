import { boundary, summarize, type PowerPoint } from './stats';
import { indexAtOrAfter } from './window';

/** Use the original ordered measurements, including the neighbours needed
 * to interpolate both endpoints. Never average the downsampled drawing. */
export function summarizeTrace(points: readonly PowerPoint[], start: number, end: number) {
  const lo = Math.max(0, indexAtOrAfter(points, start) - 1);
  const hi = indexAtOrAfter(points, end) + 1;
  // Avoid copying large ranges when a single pass over the capture is cheaper.
  const rows = hi - lo < points.length / 2 ? points.slice(lo, hi) : points;
  return summarize(rows, start, end);
}

/** Render a bounded interval of an ordered capture. Preserve both edges and
 * each pixel's extrema in time order, without copying the whole capture. */
export function visibleTrace(
  points: readonly PowerPoint[], start: number, end: number, metric: 'ma' | 'mw' | 'v', columns: number,
) {
  const width = Math.max(1, Math.floor(columns));
  const read = (p: PowerPoint) => metric === 'mw' ? p.v * p.ma : p[metric];
  const samples: { t: number; value: number }[] = [];
  let min = Infinity, max = -Infinity;
  let column = -1, low = 0, high = 0, lowT = 0, highT = 0;

  function add(t: number, value: number) {
    if (samples.at(-1)?.t === t) return;
    samples.push({ t, value });
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  function flush() {
    if (lowT < highT) add(lowT, low);
    add(highT, high);
    if (lowT > highT) add(lowT, low);
  }
  function visit(t: number, value: number) {
    const pixel = Math.min(width - 1, Math.floor((t - start) / (end - start) * width));
    if (pixel !== column) {
      if (column !== -1) flush();
      column = pixel;
      low = high = value;
      lowT = highT = t;
    } else if (value < low) {
      low = value;
      lowT = t;
    } else if (value > high) {
      high = value;
      highT = t;
    }
  }

  // The viewport lies within the capture. Its edges may fall between readings.
  let i = indexAtOrAfter(points, start);
  const edge = (t: number) => points[i].t === t
    ? read(points[i]) : boundary(points[i - 1], points[i], t)[metric];
  const first = edge(start);
  add(start, first);
  visit(start, first);
  if (points[i].t === start) i++;
  for (; points[i].t < end; i++) visit(points[i].t, read(points[i]));
  const last = edge(end);
  visit(end, last);
  flush();
  add(end, last);
  return { samples, min, max };
}
