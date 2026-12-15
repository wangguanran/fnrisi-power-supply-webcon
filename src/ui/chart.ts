// Telemetry chart v3:
// - series visibility & primary (Y-axis) selection, smoothing toggle
// - crisp DPR rendering, X/Y tick labels, drag-to-pan, wheel-to-zoom, follow-tail mode
import type { DeviceState } from '../protocol/types';
import { csvTimestamp } from '../power/csv';
import { t } from '../i18n';
import { fmtCurrSplit, fmtPowerSplit } from './format';

export interface ChartSeriesDef {
  id: string;
  label: string;
  unit: string;
  color: string;
  pick: (s: DeviceState) => number | undefined;
}

// Display only. Series pickers and CSV export retain the source readings.
export function chartRound(v: number | undefined, d: number): number | undefined {
  return v === undefined || !Number.isFinite(v) ? v : Math.round(v * 10 ** d) / 10 ** d;
}

const SERIES_DEFS: Record<string, ChartSeriesDef> = {
  vout: { id: 'vout', label: t('chart.vout'), unit: 'V', color: '#46f08a', pick: s => s.telemetry.outputVoltage },
  iout: { id: 'iout', label: t('chart.iout'), unit: 'A', color: '#35b6ff', pick: s => s.telemetry.outputCurrent },
  pout: { id: 'pout', label: t('chart.pout'), unit: 'W', color: '#ffb000', pick: s => s.telemetry.outputPower },
  vin: { id: 'vin', label: t('chart.vin'), unit: 'V', color: '#b7b7b7', pick: s => s.telemetry.inputVoltage },
  temp: { id: 'temp', label: t('chart.temp'), unit: '°C', color: '#ff8b8b', pick: s => s.telemetry.temperature },
};

export const CHART_SERIES_ORDER = ['vout', 'iout', 'pout', 'vin', 'temp'] as const;

interface Pt {
  t: number;
  values: (number | undefined)[];
}

function interpolate(a: Pt | undefined, b: Pt | undefined, t: number): Pt | undefined {
  if (!a || !b || a.t >= t || b.t <= t) return;
  const fraction = (t - a.t) / (b.t - a.t);
  const values = a.values.map((v, i) => {
    const next = b.values[i];
    if (v !== undefined && next !== undefined) return v + (next - v) * fraction;
  });
  return { t, values };
}

const MAX_POINTS = 200000;
const MAX_DRAW = 1200;
const MIN_WINDOW = 2000;
const MAX_WINDOW = 60 * 60 * 1000;
const PAD_L = 66;
const PAD_R = 18;

function cssVar(name: string, fallback: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}
const timeStr = (t: number) => new Date(t).toTimeString().slice(0, 8);

// Choose a single scale per trace for the entire visible window, including zero crossings.
function traceScale(def: ChartSeriesDef, peak: number) {
  if ((def.unit === 'A' || def.unit === 'W') && peak > 0 && peak < 0.01) {
    return peak < 1e-5 ? { unit: 'µ' + def.unit, factor: 1e6 } : { unit: 'm' + def.unit, factor: 1e3 };
  }
  return { unit: def.unit, factor: 1 };
}

function fmtVal(def: ChartSeriesDef, v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return '--';
  if (def.id === 'iout') return fmtCurrSplit(v).join('');
  if (def.unit === 'V') return `${v.toFixed(2)}${def.unit}`;
  if (def.unit === 'W') return fmtPowerSplit(v).join('');
  if (def.unit === '°C') return `${v.toFixed(1)}${def.unit}`;
  return `${v.toFixed(3)}${def.unit}`;
}

// Gaussian-weighted smoothing (common practice): a normalized Gaussian-kernel weighted average centered on each point.
// Smoother than a simple moving average without the "blocky" feel, while preserving the trend; when the window is short of data, normalize by the available weights.
export function smoothData(vals: (number | undefined)[], win: number): (number | undefined)[] {
  if (win < 2) return vals;
  const sigma = Math.max(1, win / 3);
  const out: (number | undefined)[] = new Array(vals.length);
  for (let i = 0; i < vals.length; i++) {
    let sum = 0;
    let wsum = 0;
    const lo = Math.max(0, i - win);
    const hi = Math.min(vals.length - 1, i + win);
    for (let j = lo; j <= hi; j++) {
      const v = vals[j];
      if (v === undefined) continue;
      const w = Math.exp(-((j - i) * (j - i)) / (2 * sigma * sigma));
      sum += v * w;
      wsum += w;
    }
    out[i] = wsum ? sum / wsum : vals[i];
  }
  return out;
}
const smooth1d = smoothData;

export class TelemetryChart {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private wrap: HTMLElement;
  private ro: ResizeObserver | null = null;
  private ring: Pt[] = [];
  private defs: ChartSeriesDef[]; // ordered as CHART_SERIES_ORDER
  private windowMs: number;
  private paused = false;
  private smooth = false;
  private visible = new Set<string>();
  private primary = 'vout';
  private viewEnd: number | null = null;
  private cssW = 0;
  private cssH = 0;
  private raf = 0;
  private lastDraw = 0;
  private destroyed = false;
  private hoverX: number | null = null;
  private drag: { pointerId: number; x: number; end: number } | null = null;
  private events = new AbortController();

  constructor(canvas: HTMLCanvasElement, seriesIds: string[], opts?: { windowMs?: number }) {
    this.canvas = canvas;
    this.wrap = canvas.parentElement ?? canvas;
    this.defs = seriesIds.map((id) => SERIES_DEFS[id]).filter(Boolean);
    for (const d of this.defs) this.visible.add(d.id);
    this.windowMs = Math.min(MAX_WINDOW, Math.max(MIN_WINDOW, opts?.windowMs ?? 60_000));
    this.ctx = canvas.getContext('2d')!;
    this.size();
    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(() => this.size());
      this.ro.observe(this.wrap);
    }
    const { signal } = this.events;
    canvas.addEventListener('pointerdown', (e) => this.onDown(e), { signal });
    canvas.addEventListener('pointermove', (e) => this.onMove(e), { signal });
    canvas.addEventListener('pointerleave', () => {
      this.hoverX = null;
      this.draw();
    }, { signal });
    const endDrag = (e: PointerEvent): void => {
      if (this.drag?.pointerId === e.pointerId) this.drag = null;
    };
    canvas.addEventListener('pointerup', endDrag, { signal });
    canvas.addEventListener('pointercancel', endDrag, { signal });
    canvas.addEventListener('lostpointercapture', endDrag, { signal });
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      this.zoom(e.deltaY, e.clientX - rect.left);
    }, { passive: false, signal });
    canvas.addEventListener('dblclick', () => this.setFollow(true), { signal });
    this.loop();
  }

  destroy(): void {
    this.destroyed = true;
    this.events.abort();
    cancelAnimationFrame(this.raf);
    this.ro?.disconnect();
  }

  // ---- public controls (used by the legend UI) ----
  setVisible(id: string, on: boolean): void {
    if (on) this.visible.add(id);
    else this.visible.delete(id);
    this.draw();
  }
  isVisible(id: string): boolean {
    return this.visible.has(id);
  }
  setPrimary(id: string): void {
    if (SERIES_DEFS[id]) this.primary = id;
    this.draw();
  }
  setSmooth(on: boolean): void {
    this.smooth = on;
    this.draw();
  }
  isSmoothing(): boolean {
    return this.smooth;
  }
  private followCb: ((f: boolean) => void) | null = null;
  onFollowChange(cb: (f: boolean) => void): void {
    this.followCb = cb;
  }
  setFollow(follow: boolean): void {
    const changed = follow !== this.isFollowing();
    this.viewEnd = follow ? null : this.viewEnd ?? this.tailTime();
    this.draw();
    if (changed) this.followCb?.(follow);
  }
  isFollowing(): boolean {
    return this.viewEnd === null;
  }
  get defsList(): ChartSeriesDef[] {
    return this.defs;
  }
  get primaryId(): string {
    return this.primary;
  }

  push(s: DeviceState, source: 'telemetry' | 'measurement' = 'telemetry'): void {
    const now = s.telemetry.ts;
    if (this.paused || this.destroyed || !s.connected || !now || !Number.isFinite(now)) return;
    const values = this.defs.map((d) => {
      const v = d.pick(s);
      return v === undefined || !Number.isFinite(v) ? undefined : v;
    });
    if (values.every((v) => v === undefined)) return;
    const last = this.ring[this.ring.length - 1];
    // The scan view also receives status updates. Each measurement frame is a distinct sample.
    if (source === 'telemetry' && last && now - last.t < 60 && values.every((v, i) => v === last.values[i])) return;
    this.ring.push({ t: now, values });
    if (this.ring.length > MAX_POINTS) this.ring.splice(0, this.ring.length - MAX_POINTS);
  }

  clear(): void {
    this.ring = [];
    this.hoverX = null;
    this.drag = null;
    this.setFollow(true);
  }
  setPaused(p: boolean): void {
    this.paused = p;
    if (!p) this.draw();
  }
  get windowMsValue(): number { return this.windowMs; }
  setWindow(ms: number): void {
    this.windowMs = Math.min(MAX_WINDOW, Math.max(MIN_WINDOW, ms));
    if (this.viewEnd !== null) this.viewEnd = this.clampViewEnd(this.viewEnd);
    this.draw();
  }
  private zoom(deltaY: number, xPx: number): void {
    if (!deltaY) return;
    const factor = deltaY > 0 ? 1.16 : 1 / 1.16;
    const newMs = Math.round(this.windowMs * factor);
    const width = this.cssW - PAD_L - PAD_R;
    if (this.viewEnd !== null && width > 0) {
      const fraction = Math.min(Math.max((xPx - PAD_L) / width, 0), 1);
      const boundedMs = Math.min(MAX_WINDOW, Math.max(MIN_WINDOW, newMs));
      this.viewEnd += (1 - fraction) * (boundedMs - this.windowMs);
    }
    this.setWindow(newMs);
  }

  private onDown(e: PointerEvent): void {
    if (e.button !== 0 || !e.isPrimary || !this.ring.length || this.cssW <= PAD_L + PAD_R) return;
    e.preventDefault();
    const rect = this.canvas.getBoundingClientRect();
    this.drag = { pointerId: e.pointerId, x: e.clientX - rect.left, end: this.viewEnd ?? this.tailTime() };
    try {
      this.canvas.setPointerCapture?.(e.pointerId);
    } catch {
      /* ignore */
    }
  }
  private onMove(e: PointerEvent): void {
    const plotW = this.cssW - PAD_L - PAD_R;
    if (plotW <= 0 || (this.drag && this.drag.pointerId !== e.pointerId)) return;
    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    this.hoverX = x >= PAD_L && x <= this.cssW - PAD_R ? x : null;
    if (this.drag && (x !== this.drag.x || !this.isFollowing())) {
      const wasFollowing = this.isFollowing();
      const dt = ((this.drag.x - x) / plotW) * this.windowMs;
      this.viewEnd = this.clampViewEnd(this.drag.end + dt);
      if (wasFollowing) this.followCb?.(false);
    }
    this.draw();
  }

  private loop = (): void => {
    if (!this.destroyed) {
      if (Date.now() - this.lastDraw > 200) this.draw();
      this.raf = requestAnimationFrame(this.loop);
    }
  };

  private size(): void {
    // Use the canvas's own content-box size (excluding the outer container's padding) to avoid scaling misalignment from gap padding.
    const rect = this.canvas.getBoundingClientRect();
    const w = rect.width || 780;
    const h = rect.height || 260;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    this.cssW = w;
    this.cssH = h;
    this.canvas.width = Math.max(10, Math.round(w * dpr));
    this.canvas.height = Math.max(10, Math.round(h * dpr));
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  }

  private tailTime(): number {
    return this.ring.at(-1)?.t ?? Date.now();
  }

  private clampViewEnd(end: number): number {
    const tail = this.tailTime();
    const first = this.ring[0]?.t ?? tail;
    return Math.min(tail, Math.max(end, first + this.windowMs));
  }

  private windowed() {
    const t1 = this.viewEnd ?? this.tailTime();
    const t0 = t1 - this.windowMs;
    const pts: Pt[] = [];
    let before: Pt | undefined;
    let after: Pt | undefined;
    for (const p of this.ring) {
      if (p.t < t0) before = p;
      else if (p.t > t1) after ??= p;
      else pts.push(p);
    }
    return { pts, before, after, t0, t1 };
  }

  private draw(): void {
    this.lastDraw = Date.now();
    const { ctx, cssW: w, cssH: h } = this;
    if (!w || !h || this.destroyed) return;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = cssVar('--panel-2', '#0d0d0d');
    ctx.fillRect(0, 0, w, h);

    const padL = PAD_L;
    const padR = PAD_R;
    const padT = 20;
    const padB = 28; // x-axis labels
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    if (plotW <= 0 || plotH <= 0) return;
    const { pts: visiblePoints, before, after, t0, t1 } = this.windowed();
    const left = interpolate(before, visiblePoints[0], t0);
    const right = interpolate(visiblePoints.at(-1), after, t1);
    const pts = visiblePoints.length <= MAX_DRAW ? visiblePoints.slice() : Array.from({ length: MAX_DRAW }, (_, i) =>
      visiblePoints[Math.round(i * (visiblePoints.length - 1) / (MAX_DRAW - 1))]);

    if (left) pts.unshift(left);
    if (right) pts.push(right);

    // The y range is shared across traces in their displayed units. Scale only for plotting.
    type S = { def: ChartSeriesDef; vals: (number | undefined)[]; unit: string; factor: number };
    const drawn: S[] = [];
    let gHi = -Infinity;
    for (let si = 0; si < this.defs.length; si++) {
      const def = this.defs[si];
      if (!this.visible.has(def.id)) continue;
      const vals = this.smooth ? smooth1d(pts.map((p) => p.values[si]), 3) : pts.map((p) => p.values[si]);
      // Smoothing must not invent a boundary value where a series has no bracketing readings.
      if (left && left.values[si] === undefined) vals[0] = undefined;
      if (right && right.values[si] === undefined) vals[vals.length - 1] = undefined;
      let shi = -Infinity;
      for (const v of vals) if (v !== undefined && v > shi) shi = v;
      if (!Number.isFinite(shi)) continue;
      const scale = traceScale(def, shi);
      drawn.push({ def, vals, ...scale });
      gHi = Math.max(gHi, shi * scale.factor);
    }
    const hi = gHi > 0 ? gHi * 1.1 : 1;
    const fmtTick = (v: number): string => {
      if (hi < 0.01) return String(Number(v.toPrecision(3)));
      const digits = hi >= 100 ? 0 : hi >= 10 ? 1 : hi >= 1 ? 2 : 3;
      return chartRound(v, digits)!.toFixed(digits);
    };
    ctx.strokeStyle = cssVar('--chart-grid', '#123f12');
    ctx.lineWidth = 1;
    ctx.font = '10px ui-monospace, monospace';
    ctx.fillStyle = cssVar('--label', '#0c6');
    for (let i = 0; i <= 4; i++) {
      const y = padT + (plotH / 4) * i;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(w - padR, y);
      ctx.stroke();
      const v = hi * (1 - i / 4);
      ctx.textAlign = 'right';
      ctx.fillText(fmtTick(v), padL - 4, y + 3);
    }
    ctx.textAlign = 'left';
    // y axis caption (emphasis series)
    const primary = drawn.find(s => s.def.id === this.primary) ?? drawn[0];
    const primDef = primary?.def ?? this.defs.find(d => d.id === this.primary);
    if (primDef) {
      ctx.fillStyle = primDef.color;
      ctx.font = '10px sans-serif';
      ctx.save();
      ctx.translate(8, padT + plotH / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText(`${primDef.label} (${primary?.unit ?? primDef.unit})`, 0, 0);
      ctx.restore();
    }
    ctx.font = '10px ui-monospace, monospace';

    if (pts.length < 2) {
      ctx.fillStyle = cssVar('--label', '#0c6');
      ctx.font = '12px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(t('chart.waiting'), padL + plotW / 2, padT + plotH / 2);
      return;
    }
    const spanT = t1 - t0;
    const X = (t: number) => padL + ((t - t0) / spanT) * plotW;

    // The primary series carries the y-axis caption.
    for (const s of drawn) {
      const def = s.def;
      const isPrim = s === primary;
      ctx.strokeStyle = def.color;
      ctx.lineWidth = isPrim ? 3.5 : 1.2;
      ctx.globalAlpha = isPrim ? 1 : 0.8;
      ctx.lineJoin = 'round';
      if (isPrim) { ctx.shadowColor = def.color; ctx.shadowBlur = 8; } else { ctx.shadowBlur = 0; }
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < pts.length; i++) {
        const v = s.vals[i];
        if (v === undefined) {
          started = false;
          continue;
        }
        const x = X(pts[i].t);
        const y = padT + (1 - v * s.factor / hi) * plotH;
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.shadowBlur = 0;
    }

    // last-value legend top-right
    ctx.font = '10px ui-monospace, monospace';
    const last = visiblePoints.at(-1);
    let ly = padT + 9;
    for (let si = 0; si < this.defs.length; si++) {
      const def = this.defs[si];
      if (!this.visible.has(def.id)) continue;
      const lastV = last?.values[si];
      const txt = `${def.id}: ${fmtVal(def, lastV)}`;
      ctx.fillStyle = def.color;
      ctx.fillText(txt, w - padR - ctx.measureText(txt).width, ly);
      ly += 11;
    }

    // x axis labels (start/end/mid) + caption
    ctx.fillStyle = cssVar('--label', '#0c6');
    ctx.textAlign = 'left';
    ctx.fillText(timeStr(t0), padL, h - 7);
    ctx.textAlign = 'center';
    ctx.fillText(timeStr(t0 + spanT / 2), padL + plotW / 2, h - 7);
    ctx.textAlign = 'right';
    ctx.fillText(timeStr(t1), w - padR, h - 7);
    ctx.textAlign = 'left';
    ctx.font = '10px sans-serif';
    const status = this.isFollowing() ? t('chart.statusFollow') : t('chart.statusManual');
    const hint = t('chart.hint') + ' · ' + status;
    ctx.fillText(ctx.measureText(hint).width <= plotW ? hint : status, padL, padT - 4);

    // hover crosshair + tooltip
    if (this.hoverX !== null && visiblePoints.length) {
      const hx = Math.min(Math.max(this.hoverX, padL), padL + plotW);
      const frac = (hx - padL) / plotW;
      const tt = t0 + frac * spanT;
      let best = 0;
      let bd = Infinity;
      for (let i = 0; i < visiblePoints.length; i++) {
        const d = Math.abs(visiblePoints[i].t - tt);
        if (d < bd) {
          bd = d;
          best = i;
        }
      }
      const p = visiblePoints[best];
      ctx.strokeStyle = cssVar('--focus', '#0f8');
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(hx, padT);
      ctx.lineTo(hx, padT + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
      const lines: string[] = [timeStr(p.t)];
      for (let si = 0; si < this.defs.length; si++) {
        const v = p.values[si];
        if (v === undefined || !this.visible.has(this.defs[si].id)) continue;
        lines.push(`${this.defs[si].id}: ${fmtVal(this.defs[si], v)}`);
      }
      const bw = 138;
      const bh = 14 * lines.length + 6;
      const bx = hx + 12 > w - bw ? hx - bw - 12 : hx + 12;
      const by = Math.max(4, Math.min(24, padT + plotH - bh));
      ctx.fillStyle = 'rgba(6,10,6,0.92)';
      ctx.strokeStyle = cssVar('--border', '#0a3');
      ctx.lineWidth = 1;
      ctx.fillRect(bx, by, bw, bh);
      ctx.strokeRect(bx, by, bw, bh);
      ctx.font = '11px ui-monospace, monospace';
      lines.forEach((ln, i) => {
        ctx.fillStyle = i === 0 ? cssVar('--label', '#0c6') : this.defs.find((d) => ln.startsWith(d.id + ':'))?.color ?? '#fff';
        ctx.fillText(ln, bx + 5, by + 13 + i * 14);
      });
    }
  }

  exportPng(filename = `dps150-chart-${Date.now()}.png`): void {
    const a = document.createElement('a');
    a.href = this.canvas.toDataURL('image/png');
    a.download = filename;
    a.click();
  }

  exportCsv(): string {
    const head = ['time', ...this.defs.map((d) => d.id)];
    const { pts } = this.windowed();
    const esc = (v: string | number | undefined) => {
      if (v === undefined) return '';
      const s = String(v);
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const rows = pts.map((p) => [csvTimestamp(p.t), ...p.values.map((v) => esc(v))].join(','));
    return '\ufeff' + [head.join(','), ...rows].join('\r\n') + '\r\n';
  }
}
