// chart.ts value rounding: device float32 noise must not cause visible chart jitter.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyDeviceState } from '../protocol/types';
import { chartRound, smoothData, TelemetryChart } from './chart';

describe('chartRound', () => {
  it('rounds voltage/current/power to the same precision as the setpoint', () => {
    // float32-ish noise collapses to stable values
    expect(chartRound(0.05000000074505806, 3)).toBe(0.05);
    expect(chartRound(1.0999999046325684, 2)).toBe(1.1);
    expect(chartRound(19.85999870300293, 2)).toBe(19.86);
    expect(chartRound(5.099999904632568, 3)).toBe(5.1);
  });

  it('leaves non-finite / undefined as-is', () => {
    expect(chartRound(undefined, 2)).toBeUndefined();
    expect(chartRound(Number.NaN, 2)).toBeNaN();
    expect(chartRound(Number.POSITIVE_INFINITY, 2)).toBe(Number.POSITIVE_INFINITY);
  });

  it('keeps temperature to one decimal', () => {
    expect(chartRound(28.833333, 1)).toBe(28.8);
  });
});

describe('smoothData (Gaussian smoothing)', () => {
  it('preserves a flat signal and reduces noise', () => {
    const flat = [1, 1, 1, 1, 1];
    expect(smoothData(flat, 3).every((x) => x === 1)).toBe(true);
    const noisy = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0];
    const s = smoothData(noisy, 2);
    // after smoothing, adjacent-point changes should be far smaller than the original jumps
    for (let i = 1; i < s.length; i++) expect(Math.abs((s[i] as number) - (s[i - 1] as number))).toBeLessThan(0.6);
  });

  it('handles gaps (undefined) by normalizing over available points', () => {
    const v = [1, undefined, 1, undefined, 1];
    const s = smoothData(v, 2);
    expect((s[2] as number)).toBeCloseTo(1, 5);
    expect(s[1]).toBeDefined();
  });

  it('returns input when window < 2', () => {
    expect(smoothData([1, 2, 3], 1)).toEqual([1, 2, 3]);
  });
});

describe('TelemetryChart time window', () => {
  const baseTime = Date.UTC(2026, 0, 1);

  afterEach(() => vi.unstubAllGlobals());

  function mountChart(series = ['vout']) {
    const labels: { left: number; right: number }[] = [];
    const ctx = {
      textAlign: 'left',
      setTransform: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(),
      fillText: vi.fn((text: string, x: number) => {
        if (!/^\d\d:\d\d:\d\d$/.test(text)) return;
        const width = ctx.measureText().width;
        const left = ctx.textAlign === 'left' ? x : ctx.textAlign === 'center' ? x - width / 2 : x - width;
        labels.push({ left, right: left + width });
      }),
      beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(),
      save: vi.fn(), restore: vi.fn(), translate: vi.fn(), rotate: vi.fn(),
      measureText: () => ({ width: 50 }), setLineDash: vi.fn(), strokeRect: vi.fn(),
    };
    const canvas = Object.assign(new EventTarget(), {
      getContext: () => ctx,
      getBoundingClientRect: () => ({ width: 484, height: 250, left: 0 }),
    });
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', { documentElement: {} });
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const chart = new TelemetryChart(canvas as unknown as HTMLCanvasElement, series, { windowMs: 10_000 });
    const push = (offset: number, value = offset / 1000) => chart.push({
      ...emptyDeviceState(), connected: true, telemetry: { ts: baseTime + offset, outputVoltage: value },
    });
    const pointer = (type: string, x: number) => canvas.dispatchEvent(Object.assign(new Event(type), {
      clientX: x, pointerId: 1, button: 0, isPrimary: true,
    }));
    return { chart, ctx, pointer, push, labels };
  }

  it('plots the sample at its position in the selected time window', () => {
    const { chart, ctx, push } = mountChart();
    push(0);
    push(2000);
    chart.setWindow(10_000);
    expect(ctx.moveTo).toHaveBeenCalledWith(386, expect.any(Number));
    expect(ctx.lineTo).toHaveBeenCalledWith(466, expect.any(Number));
  });

  it('stores small readings unchanged in SI units and scales only the plot, legend and hover', () => {
    const { chart, ctx, pointer } = mountChart(['vout', 'iout', 'pout']);
    for (const [offset, current] of [[0, 9.13863e-8], [575, 1.345e-7]]) {
      chart.push({
        ...emptyDeviceState(), connected: true,
        telemetry: { ts: baseTime + offset, outputVoltage: 4, outputCurrent: current, outputPower: current * 4 },
      });
    }
    chart.setPrimary('iout');
    expect(ctx.fillText).toHaveBeenCalledWith(expect.stringMatching(/\(µA\)$/), 0, 0);
    chart.setPrimary('pout');
    expect(ctx.fillText).toHaveBeenCalledWith(expect.stringMatching(/\(µW\)$/), 0, 0);
    expect(ctx.lineTo).toHaveBeenLastCalledWith(466, expect.closeTo(222 - 202 * 0.538 / 4.4));
    pointer('pointermove', 443);
    expect(ctx.fillText).toHaveBeenCalledWith('iout: 0.0914µA', expect.any(Number), expect.any(Number));
    expect(ctx.fillText).toHaveBeenLastCalledWith('pout: 0.366µW', expect.any(Number), expect.any(Number));
    const first = chart.exportCsv().split('\r\n')[1].split(',').slice(1).map(Number);
    expect(first).toEqual([4, 9.13863e-8, 9.13863e-8 * 4]);
  });

  it('keeps distinct tick labels for a tiny window and switches units with the visible peak', () => {
    const { chart, ctx } = mountChart(['iout']);
    const sample = (offset: number, current: number) => chart.push({
      ...emptyDeviceState(), connected: true, telemetry: { ts: baseTime + offset, outputCurrent: current },
    });
    sample(0, 0);
    sample(500, 1e-10);
    ctx.fillText.mockClear();
    chart.setPrimary('iout');
    const ticks = ctx.fillText.mock.calls.filter(([, x]) => x === 62).map(([s]) => s);
    expect(new Set(ticks).size).toBe(5);
    expect(ctx.fillText).toHaveBeenCalledWith(expect.stringMatching(/\(µA\)$/), 0, 0);
    sample(1000, 0.002);
    chart.setWindow(2000);
    expect(ctx.fillText).toHaveBeenCalledWith(expect.stringMatching(/\(mA\)$/), 0, 0);
    sample(1500, 1);
    chart.setWindow(2000);
    expect(ctx.fillText).toHaveBeenCalledWith(expect.stringMatching(/\(A\)$/), 0, 0);
  });

  it('interpolates the left edge without adding a reading to hover or CSV', () => {
    const { chart, ctx, push, pointer } = mountChart();
    for (const offset of [0, 600, 1200, 1800, 2400, 3000]) push(offset);
    chart.setWindow(2000);
    // The window starts at 1000 ms, where the ramp crosses 1 V.
    expect(ctx.moveTo).toHaveBeenLastCalledWith(66, expect.closeTo(222 - 202 / 3.3));
    pointer('pointermove', 66);
    expect(ctx.fillText).toHaveBeenLastCalledWith('vout: 1.20V', expect.any(Number), expect.any(Number));
    expect(chart.exportCsv().trim().split('\r\n')).toHaveLength(5);
  });

  it('draws both edges when panned but shows the last measured value in the legend', () => {
    const { chart, ctx, push, pointer } = mountChart();
    for (const offset of [0, 1000, 2000, 3000]) push(offset);
    chart.setWindow(2000);
    pointer('pointerdown', 100);
    pointer('pointermove', 200);
    pointer('pointerleave', 200);
    // Panned window spans 500 to 2500 ms.
    expect(ctx.moveTo).toHaveBeenLastCalledWith(66, expect.closeTo(222 - 202 * 0.5 / 2.75));
    expect(ctx.lineTo).toHaveBeenLastCalledWith(466, expect.closeTo(222 - 202 * 2.5 / 2.75));
    expect(ctx.fillText).toHaveBeenCalledWith('vout: 2.00V', expect.any(Number), expect.any(Number));
  });

  it('does not smooth a missing series into the left boundary', () => {
    const { chart, ctx, push } = mountChart(['vout', 'iout']);
    chart.setVisible('iout', false);
    chart.push({ ...emptyDeviceState(), connected: true, telemetry: { ts: baseTime + 600, outputCurrent: 1 } });
    for (const offset of [1200, 1800, 2400, 3000]) push(offset);
    chart.setWindow(2000);
    chart.setSmooth(true);
    expect(ctx.moveTo).toHaveBeenLastCalledWith(106, expect.any(Number));
  });

  it('does not draw a line across a whole window with no samples', () => {
    const { chart, ctx, push, pointer } = mountChart();
    ctx.lineTo.mockClear();
    chart.setWindow(2000);
    const emptyGrid = ctx.lineTo.mock.calls.slice();
    push(0);
    push(10000);
    pointer('pointerdown', 100);
    ctx.lineTo.mockClear();
    pointer('pointermove', 700);
    expect(chart.exportCsv().trim()).toBe('time,vout');
    expect(ctx.lineTo.mock.calls).toEqual(emptyGrid);
  });

  it('keeps the time labels inside the canvas', () => {
    const { chart, labels, push } = mountChart();
    push(0);
    push(2000);
    chart.setWindow(2000);
    expect(labels).toHaveLength(3);
    for (const { left, right } of labels) {
      expect(left).toBeGreaterThanOrEqual(0);
      expect(right).toBeLessThanOrEqual(484);
    }
  });

  it('keeps the visible time window when dragging a shorter history', () => {
    const { chart, ctx, pointer, push } = mountChart();
    push(0);
    push(2000);
    chart.setWindow(10_000);
    ctx.moveTo.mockClear();
    pointer('pointerdown', 200);
    pointer('pointermove', 240);
    expect(ctx.moveTo).toHaveBeenCalledWith(386, expect.any(Number));
    expect(chart.exportCsv()).toContain(new Date(baseTime).toISOString());
  });

  it('pans history by the pointer displacement and stops when the pointer is cancelled', () => {
    const { chart, pointer, push } = mountChart();
    for (const offset of [0, 4000, 8000, 12000, 16000]) push(offset);
    const earliest = () => chart.exportCsv().split('\r\n')[1];
    const follow = vi.fn();
    chart.onFollowChange(follow);
    pointer('pointerdown', 200);
    pointer('pointermove', 280);
    expect(earliest()).toBe(`${new Date(baseTime + 4000).toISOString()},4`);
    pointer('pointermove', 200);
    expect(earliest()).toBe(`${new Date(baseTime + 8000).toISOString()},8`);
    pointer('pointercancel', 200);
    pointer('pointermove', 280);
    expect(earliest()).toBe(`${new Date(baseTime + 8000).toISOString()},8`);
    expect(follow.mock.calls).toEqual([[false]]);
  });

  it('exports every point in a dense window, including the newest point', () => {
    const { chart, push } = mountChart();
    for (let i = 0; i < 2402; i++) push(i, i);
    const rows = chart.exportCsv().trim().split('\r\n');
    expect(rows).toHaveLength(2403);
    expect(rows.at(-1)).toBe(`${new Date(baseTime + 2401).toISOString()},2401`);
  });

  it('exports every 1 ms measurement even when all readings are identical', () => {
    const { chart } = mountChart(['vout', 'iout', 'pout']);
    const expected = Array.from({length: 1201}, (_, i) => {
      const ts = baseTime + i;
      chart.push({
        ...emptyDeviceState(), connected: true,
        telemetry: { ts, outputVoltage: 4, outputCurrent: 0.125, outputPower: 0.5 },
      }, 'measurement');
      return `${new Date(ts).toISOString()},4,0.125,0.5`;
    });
    expect(chart.exportCsv().trim().split('\r\n').slice(1)).toEqual(expected);
  });

  it('continues to coalesce redundant status updates in the scan view', () => {
    const { chart, push } = mountChart();
    for (const offset of [0, 1, 59, 60]) push(offset, 4);
    expect(chart.exportCsv().trim().split('\r\n').slice(1)).toEqual([
      `${new Date(baseTime).toISOString()},4`, `${new Date(baseTime + 60).toISOString()},4`,
    ]);
  });

  it('ignores state changes without readings and resumes follow after clearing history', () => {
    const { chart, push } = mountChart();
    chart.push({ ...emptyDeviceState(), connected: true });
    expect(chart.exportCsv().trim()).toBe('time,vout');
    push(0);
    chart.setFollow(false);
    chart.clear();
    push(20000);
    expect(chart.isFollowing()).toBe(true);
    expect(chart.exportCsv()).toContain(`${new Date(baseTime + 20000).toISOString()},20`);
  });
});
