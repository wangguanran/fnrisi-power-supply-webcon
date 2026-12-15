/** Relative seconds, volts and milliamps from a single measurement frame. */
export interface PowerPoint {
  t: number;
  v: number;
  ma: number;
}

export interface PowerSummary {
  start_s: number;
  end_s: number;
  duration_s: number;
  sample_count: number;
  average_power_mw: number;
  average_current_ma: number;
  average_voltage_v: number;
  peak_power_mw: number;
  min_power_mw: number;
  peak_current_ma: number;
  min_current_ma: number;
  peak_voltage_v: number;
  min_voltage_v: number;
  energy_mwh: number;
  charge_mah: number;
  max_gap_s: number;
  method: 'time_weighted_trapezoid';
}

// V, I and instantaneous P are three separate piecewise-linear traces.
// In particular, interpolating V and I then multiplying would bend the power trace.
export function boundary(a: PowerPoint, b: PowerPoint, t: number) {
  const frac = (t - a.t) / (b.t - a.t);
  const lerp = (x: number, y: number) => x + (y - x) * frac;
  return { t, v: lerp(a.v, b.v), ma: lerp(a.ma, b.ma), mw: lerp(a.v * a.ma, b.v * b.ma) };
}

/** Visit the closed interval with interpolated endpoints. Never extrapolate. */
function visitRange(
  points: readonly PowerPoint[],
  start: number | undefined,
  end: number | undefined,
  visit: (t: number, v: number, ma: number, mw: number) => void,
) {
  if (!Array.isArray(points) || points.length < 2) throw new RangeError('需要至少两个采样点');
  const lo = start === undefined ? points[0]?.t : start;
  const hi = end === undefined ? points[points.length - 1]?.t : end;
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo >= hi) {
    throw new RangeError('开始和结束时间必须为有限数值，且结束时间须晚于开始时间');
  }
  if (lo < points[0]?.t || hi > points[points.length - 1]?.t) throw new RangeError('选区超出采样范围');
  let count = 0;
  let maxGap = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!p || !Number.isFinite(p.t) || !Number.isFinite(p.v) || !Number.isFinite(p.ma)
      || p.t < 0 || p.v < 0 || p.ma < 0 || !Number.isFinite(p.v * p.ma)) {
      throw new RangeError(`第 ${i + 1} 个采样点的时间、电压、电流和功率须为非负有限数值`);
    }
    const prev = points[i - 1];
    if (prev) {
      if (p.t <= prev.t) throw new RangeError(`第 ${i + 1} 个采样点的时间应晚于上一个点`);
      if (p.t > lo && prev.t < hi) {
        // Report the full source gap even when only part of it was selected.
        maxGap = Math.max(maxGap, p.t - prev.t);
        if (prev.t < lo) {
          const edge = boundary(prev, p, lo);
          visit(lo, edge.v, edge.ma, edge.mw);
        }
        if (p.t > hi) {
          const edge = boundary(prev, p, hi);
          visit(hi, edge.v, edge.ma, edge.mw);
        }
      }
    }
    if (p.t >= lo && p.t <= hi) {
      visit(p.t, p.v, p.ma, p.v * p.ma);
      count++;
    }
  }
  return { start_s: lo, end_s: hi, duration_s: hi - lo, sample_count: count, max_gap_s: maxGap };
}

/** Independent copy of the selected voltage/current samples for display or export. */
export function clip(points: readonly PowerPoint[], start: number, end: number): PowerPoint[] {
  const rows: PowerPoint[] = [];
  visitRange(points, start, end, (t, v, ma) => rows.push({ t, v, ma }));
  return rows;
}

/** Export the same independent power trace that summarize integrates, including both boundaries. */
export function clipWithPower(
  points: readonly PowerPoint[],
  start: number,
  end: number,
): (PowerPoint & { mw: number })[] {
  const rows: (PowerPoint & { mw: number })[] = [];
  visitRange(points, start, end, (t, v, ma, mw) => rows.push({ t, v, ma, mw }));
  return rows;
}

/**
 * Integrate the original measurements over [start, end], in seconds.
 * Includes the elapsed time across gaps. sample_count excludes synthetic endpoints.
 */
export function summarize(points: readonly PowerPoint[], start?: number, end?: number): PowerSummary {
  let prevT: number | undefined;
  let prevV = 0, prevMa = 0, prevMw = 0;
  let vs = 0, mas = 0, mws = 0;
  let peakMa = 0, peakMw = 0, peakV = 0;
  let minMa = Infinity, minMw = Infinity, minV = Infinity;
  const range = visitRange(points, start, end, (t, v, ma, mw) => {
    if (prevT !== undefined) {
      const dt = t - prevT;
      vs += (prevV / 2 + v / 2) * dt;
      mas += (prevMa / 2 + ma / 2) * dt;
      mws += (prevMw / 2 + mw / 2) * dt;
    }
    minMw = Math.min(minMw, mw);
    peakMw = Math.max(peakMw, mw);
    minMa = Math.min(minMa, ma);
    peakMa = Math.max(peakMa, ma);
    minV = Math.min(minV, v);
    peakV = Math.max(peakV, v);
    prevT = t;
    prevV = v;
    prevMa = ma;
    prevMw = mw;
  });
  if (!Number.isFinite(vs) || !Number.isFinite(mas) || !Number.isFinite(mws)) {
    throw new RangeError('采样积分超出数值范围');
  }
  return {
    ...range,
    average_power_mw: mws / range.duration_s,
    average_current_ma: mas / range.duration_s,
    average_voltage_v: vs / range.duration_s,
    peak_power_mw: peakMw,
    min_power_mw: minMw,
    peak_current_ma: peakMa,
    min_current_ma: minMa,
    peak_voltage_v: peakV,
    min_voltage_v: minV,
    energy_mwh: mws / 3600,
    charge_mah: mas / 3600,
    method: 'time_weighted_trapezoid',
  };
}
