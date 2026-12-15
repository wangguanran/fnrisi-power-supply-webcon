import { q } from '../ui/dom';
import { fmtClock, fmtScaled } from '../ui/format';
import type { PowerContext } from './context';
import { summarize, type PowerPoint, type PowerSummary } from './stats';
import { gapThreshold } from './tools';
import { mountWindowEditor, nearestPoint, windowLabel } from './window';
import './analysis.css';

const channels = {
  mw: { label: '功率', unit: 'mW', color: 'mint', digits: 2, read: (p: PowerPoint) => p.v * p.ma,
    avg: 'average_power_mw', peak: 'peak_power_mw', min: 'min_power_mw' },
  ma: { label: '电流', unit: 'mA', color: 'blue', digits: 3, read: (p: PowerPoint) => p.ma,
    avg: 'average_current_ma', peak: 'peak_current_ma', min: 'min_current_ma' },
  v: { label: '电压', unit: 'V', color: 'gold', digits: 4, read: (p: PowerPoint) => p.v,
    avg: 'average_voltage_v', peak: 'peak_voltage_v', min: 'min_voltage_v' },
} as const;
type Metric = keyof typeof channels;
type Range = [number, number];

function clock(t: number): string {
  const ms = Math.round(1000 * t);
  return fmtClock(Math.floor(ms / 1000)).replace(/^00:/, '') +
    (ms % 1000 ? '.' + String(ms % 1000).padStart(3, '0') : '');
}

// Keep peaks and troughs in chronological order even for dense recordings.
// Only the painted curve is reduced. Statistics always use the original points.
function path(points: readonly PowerPoint[], x: (t: number) => number, y: (p: PowerPoint) => number): string {
  let d = '', column = -1, min = 0, max = 0, low = 0, high = 0;
  function add(i: number) {
    d += (d ? 'L' : 'M') + x(points[i].t).toFixed(2) + ' ' + y(points[i]).toFixed(2);
  }
  function flush() {
    add(Math.min(low, high));
    if (low !== high) add(Math.max(low, high));
  }
  points.forEach((p, i) => {
    const px = Math.floor(x(p.t)), py = y(p);
    if (px !== column) {
      if (i) flush();
      column = px;
      low = high = i;
      min = max = py;
    } else if (py < min) { min = py; low = i; }
    else if (py > max) { max = py; high = i; }
  });
  flush();
  if (Math.max(low, high) !== points.length - 1) add(points.length - 1);
  return d;
}

function renderPlot(el: HTMLElement, points: readonly PowerPoint[], metric: Metric, stats: PowerSummary) {
  const { read, avg, unit, label } = channels[metric];
  const width = el.clientWidth, height = el.clientHeight;
  const left = 67, top = 24, right = Math.max(left + 1, width - 36), bottom = height - 35;
  const first = points[0].t, last = points[points.length - 1].t;
  const x = (t: number) => left + (right - left) * (t - first) / (last - first);
  const time = (px: number) => Math.min(last, Math.max(first, first + (px - left) * (last - first) / (right - left)));
  let min = Infinity, max = -Infinity;
  for (const point of points) {
    min = Math.min(min, read(point));
    max = Math.max(max, read(point));
  }
  // One unit for the entire axis, including zero. Keep the raw units for
  // positioning the curve, selection and mean line.
  const axisUnit = fmtScaled(max, unit, 3)[1];
  const scale = axisUnit === unit ? 1 : 1000;
  const basePad = metric === 'v' ? 0.0005 : 0.005;
  const pad = Math.max((max - min) * 0.09, max ? Math.min(basePad, max * 0.03) : basePad);
  min = Math.max(0, min - pad);
  max += pad;
  const y = (n: number) => top + (bottom - top) * (max - n) / (max - min);
  const tick = Math.max(0, 1 + Math.ceil(-Math.log10(scale * (max - min) / 5)));
  // Short high-rate runs show milliseconds. Leave room for the right-aligned final tick.
  const labelWidth = last - first < 20 ? 118 : last >= 3600 ? 104 : 82;
  const steps = Math.max(1, Math.min(10, Math.floor((right - left) / labelWidth)));
  let grid = '';
  for (let i = 0; i <= 5; i++) {
    const val = min + (max - min) * i / 5;
    const value = val * scale;
    const text = tick > 5 && value ? value.toExponential(2) : value.toFixed(Math.min(5, tick));
    grid += `<path d="M${left} ${y(val)}H${right}"/><text x="${left - 9}" y="${y(val) + 4}">${text}</text>`;
  }
  for (let i = 0; i <= steps; i++) {
    const t = first + (last - first) * i / steps;
    const label = last - first >= 20 ? clock(Math.round(t)) : clock(t);
    grid += `<path d="M${x(t)} ${top}V${bottom}"/><text x="${x(t)}" y="${bottom + 22}" style="text-anchor:${i === steps ? 'end' : 'middle'}">${label}</text>`;
  }
  const curve = path(points, x, p => y(read(p)));
  el.innerHTML = `<svg width="100%" height="100%" role="img" aria-label="${label}曲线">
    <defs><linearGradient id="pa-fill" x1="0" x2="0" y1="0" y2="1"><stop stop-color="currentColor" stop-opacity=".26"/><stop offset="1" stop-color="currentColor" stop-opacity=".01"/></linearGradient></defs>
    <g class="pa-grid">${grid}<text x="${left - 9}" y="13">${axisUnit}</text></g>
    <path d="${curve}V${bottom}H${left}Z" fill="url(#pa-fill)"/>
    <path d="${curve}" stroke="currentColor" fill="none" stroke-linejoin="round" stroke-width="1.75"/>
    <g class="pa-selection" fill="currentColor"></g></svg>`;
  const overlay = q('.pa-selection', el);
  function highlight(s: PowerSummary) {
    const a = x(s.start_s), b = x(s.end_s);
    const handles = s.start_s === first && s.end_s === last ? '' :
      `<rect x="${a}" width="${b - a}" y="${top}" height="${bottom - top}" opacity=".08"/>` +
      [a, b].map(px => `<path d="M${px} ${top}V${bottom}" stroke="currentColor" stroke-width="1.5"/>
        <rect x="${px - 5}" y="${top - 5}" width="10" height="16" rx="3"/><circle cx="${px}" cy="${bottom}" r="4"/>`).join('');
    overlay.innerHTML = `<path d="M${a} ${y(s[avg])}H${b}" stroke="currentColor" stroke-width="1.6" stroke-dasharray="5 4"/>` + handles;
  }
  highlight(stats);
  return { x, time, highlight, start: stats.start_s, end: stats.end_s };
}

export function mountAnalysis(root: HTMLElement, ctx: PowerContext): void {
  root.innerHTML = `<div class="pa-head"><h2>功耗分析</h2><span class="pa-source"></span><span class="spacer"></span>
      <button data-do="csv" disabled>导出 CSV</button><button data-do="mcp" class="primary" disabled>MCP 分析</button></div>
    <div class="pa-empty pa-card"><p></p><button data-do="reset" hidden>恢复全程</button>
      <button data-do="meter">返回仪表盘</button> <button data-do="records">测试记录</button></div>
    <div class="pa-body" hidden>
      <div class="pa-top">
        <section class="pa-card pa-wave">
          <div class="pa-head"><h2>输出波形</h2>
            <div class="pa-seg">${Object.entries(channels).map(([id, c]) => `<button data-metric="${id}">${c.label}</button>`).join('')}</div>
            <span class="spacer"></span>
            <div class="pa-seg pa-ranges" role="group" aria-label="功耗分析窗口">
              <button data-range="0">全程</button><button data-range="600">近 10 分</button><button data-range="300">近 5 分</button>
              <button data-range="60">近 1 分</button><button data-range="10">近 10 秒</button><button data-range="custom">自定义</button></div>
          </div>
          <form class="pw-editor" hidden></form>
          <div class="pa-graph" role="group" aria-label="拖动选择区间"><div class="pa-draw"></div><div class="pa-probe" hidden><span></span></div></div>
          <div class="pa-tools"><span class="pa-hint">拖动选择区间，双击恢复全程</span><span class="spacer"></span>
            <span class="pa-legend"></span><button data-do="exact" title="精确输入起止时间"></button><button data-range="0">恢复全程</button></div>
          <form class="pa-exact" hidden>
            <label>开始 (s) <input name="from" type="number" min="0" step="any" required></label>
            <label>结束 (s) <input name="to" type="number" min="0" step="any" required></label>
            <button class="primary">应用</button><button type="button" data-do="cancel">取消</button>
            <span role="alert"></span>
          </form>
        </section>
        <aside class="pa-card">
          <div class="pa-head"><h2>区间统计</h2><span class="spacer"></span><span class="pa-tag"></span></div>
          <div class="pa-stats"></div>
          <div class="pa-noise" hidden>电流接近零，读数可能包含底噪。</div>
          <div class="pa-warning" hidden>选区内有较长采样间隔。统计包含间隙内的插值估计，可在 MCP 中按采样段查看。</div>
          <details><summary>时间加权平均的计算方法</summary>将所选曲线上相邻两点的平均值乘以时间差，求和后除以选区时长。功率曲线使用每个采样点的电压与电流乘积。边界按线性插值计算，较长的采样间隔可能遗漏变化。</details>
        </aside>
      </div>
      <section class="pa-card">
        <div class="pa-head"><h2>采样明细</h2><span class="pa-count"></span><span class="spacer"></span>
          <button data-do="save">保存选区到记录</button></div>
        <div class="pa-scroll"><table><thead><tr><th>时间 (s)</th><th>电压 (V)</th><th>电流</th><th>功率</th></tr></thead><tbody></tbody></table></div>
      </section>
    </div><div class="pa-note" role="status"></div>`;

  const get = (sel: string) => q(sel, root);
  const graph = get('.pa-graph'), probe = get('.pa-probe'), body = get('.pa-body');
  const form = get('.pa-exact') as HTMLFormElement;
  const editor = get('.pw-editor') as HTMLFormElement;
  const edit = mountWindowEditor(editor, next => ctx.setWindow(next));
  const from = get('[name=from]') as HTMLInputElement, to = get('[name=to]') as HTMLInputElement;
  let metric: Metric = 'ma', plot: ReturnType<typeof renderPlot> | undefined;
  let drag: { id: number; x: number; anchor: number; selection?: Range } | null = null;
  let scheduled = false;

  function empty(text: string) {
    get('.pa-empty p').textContent = text;
    body.hidden = true;
    get('.pa-empty').hidden = false;
    get('[data-do=reset]').hidden = !ctx.range();
    get('.pa-note').textContent = '';
    (get('[data-do=mcp]') as HTMLButtonElement).disabled = true;
    (get('[data-do=csv]') as HTMLButtonElement).disabled = true;
    form.hidden = true;
    editor.hidden = true;
    plot = undefined;
    drag = null;
  }

  function render() {
    scheduled = false;
    if (root.closest('[hidden]') || !root.clientWidth) return;
    const points = ctx.points();
    get('.pa-source').textContent = ctx.source();
    probe.hidden = true;
    if (points.length < 2) {
      empty(points.length ? '已收到首个采样点，等待下一次测量。' : '暂无采样。请连接电源或从测试记录中选择一条记录。');
      return;
    }
    const range = drag?.selection ?? ctx.range();
    let s: PowerSummary;
    try { s = summarize(points, range?.[0], range?.[1]); }
    catch (e) {
      empty(e instanceof Error ? e.message : String(e));
      return;
    }
    get('.pa-empty').hidden = true;
    body.hidden = false;
    (get('[data-do=mcp]') as HTMLButtonElement).disabled = false;
    (get('[data-do=csv]') as HTMLButtonElement).disabled = false;
    const channel = channels[metric];
    get('.pa-top').style.setProperty('--signal', `var(--${channel.color})`);
    root.querySelectorAll<HTMLButtonElement>('[data-metric]').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.metric === metric));
    });
    const choice = drag?.selection ? null : ctx.window();
    const active = choice && typeof choice === 'object' ? 'custom' : String(choice);
    root.querySelectorAll<HTMLButtonElement>('.pa-ranges [data-range]').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.range === active));
    });
    get('[data-do=exact]').textContent = clock(s.start_s) + ' – ' + clock(s.end_s);
    get('.pa-tag').textContent = choice === null ? '选定区间' : windowLabel(choice);
    const [average, unit] = fmtScaled(s[channel.avg], channel.unit, channel.digits);
    get('.pa-legend').textContent = `均值 ${average} ${unit}`;
    const rows = [
      ...Object.values(channels).filter(c => c !== channel).map(c =>
        ['平均' + c.label, ...fmtScaled(s[c.avg], c.unit, c.digits), c.color]),
      ['峰值' + channel.label, ...fmtScaled(s[channel.peak], channel.unit, channel.digits)],
      ['最低' + channel.label, ...fmtScaled(s[channel.min], channel.unit, channel.digits)],
      ['累计能量', ...fmtScaled(s.energy_mwh, 'mWh', 4)], ['累计电量', ...fmtScaled(s.charge_mah, 'mAh', 4)]];
    get('.pa-noise').hidden = !(s.average_current_ma > 0 && s.average_current_ma < 0.01);
    get('.pa-stats').innerHTML = `<div>平均${channel.label}<div class="pa-avg">${average}<small>${unit}</small></div>
      时长 ${clock(s.duration_s)} · 时间加权</div>
      <dl>${rows.map(([key, value, u, color]) =>
        `<dt>${key}</dt><dd style="color:var(--${color ?? 'text'})">${value}</dd><dd>${u}</dd>`).join('')}</dl>`;
    // Freeze the time axis while moving the handles on a live recording.
    if (plot && drag) plot.highlight(s);
    else plot = renderPlot(get('.pa-draw'), points, metric, s);
    get('.pa-warning').hidden = s.max_gap_s <= 2 || s.max_gap_s <= gapThreshold(points);
    const readings: string[] = [];
    for (let i = points.length - 1; i >= 0 && readings.length < 6; i--) {
      const p = points[i];
      if (p.t < s.start_s) break;
      if (p.t > s.end_s) continue;
      readings.push(`<tr><td>${p.t.toFixed(3)}</td><td>${p.v.toFixed(4)}</td><td>${fmtScaled(p.ma, 'mA', 3).join(' ')}</td><td>${fmtScaled(p.v * p.ma, 'mW', 3).join(' ')}</td></tr>`);
    }
    get('.pa-count').textContent = `${s.sample_count} 个原始点${s.sample_count > 6 ? ' · 仅列最后 6 个' : ''} · 最大采样间隔 ${s.max_gap_s.toFixed(3)} s`;
    get('tbody').innerHTML = readings.reverse().join('') || '<tr><td colspan="4">选区位于两个采样点之间，统计使用插值。</td></tr>';
  }

  function schedule() {
    if (scheduled || root.closest('[hidden]')) return;
    scheduled = true;
    requestAnimationFrame(render);
  }
  function select(range: Range | null) {
    form.hidden = editor.hidden = true;
    get('.pa-note').textContent = '';
    ctx.select(range);
  }
  form.onsubmit = e => {
    e.preventDefault();
    const points = ctx.points(), a = from.valueAsNumber, b = to.valueAsNumber;
    if (points.length < 2 || !(a >= points[0].t && b <= points[points.length - 1].t && b > a)) {
      get('.pa-exact [role=alert]').textContent = '请在采样范围内选择时间，结束时间须晚于开始时间。';
      return;
    }
    select([a, b]);
  };
  root.addEventListener('click', async e => {
    const button = (e.target as Element).closest('button');
    if (!button || button.disabled) return;
    const d = button.dataset;
    if (d.do === 'meter' || d.do === 'mcp' || d.do === 'records') return ctx.open(d.do);
    if (d.do === 'reset') select(null);
    if (d.metric) { metric = d.metric as Metric; schedule(); }
    if (d.range !== undefined) {
      form.hidden = editor.hidden = true;
      get('.pa-note').textContent = '';
      if (d.range === 'custom') edit(ctx.window());
      else ctx.setWindow(Number(d.range));
    }
    if (d.do === 'cancel') form.hidden = true;
    if (d.do === 'exact' && plot) {
      editor.hidden = true;
      form.hidden = false;
      from.value = String(plot.start);
      to.value = String(plot.end);
      get('.pa-exact [role=alert]').textContent = '';
      from.focus();
    }
    try {
      if (d.do === 'csv') ctx.exportCsv();
      if (d.do === 'save') {
        button.disabled = true;
        await ctx.save();
        get('.pa-note').textContent = '选区已保存到测试记录';
      }
    } catch (err) {
      get('.pa-note').textContent = err instanceof Error ? err.message : String(err);
    } finally { if (d.do === 'save') button.disabled = false; }
  });

  const relativeX = (e: PointerEvent) => e.clientX - graph.getBoundingClientRect().left;
  graph.onpointerdown = e => {
    if (!plot || drag || e.button !== 0) return;
    const x = relativeX(e);
    const left = Math.abs(plot.x(plot.start) - x), right = Math.abs(plot.x(plot.end) - x);
    const anchor = ctx.range() && Math.min(left, right) < 9 ? (left < right ? plot.end : plot.start) : plot.time(x);
    drag = { id: e.pointerId, x, anchor };
    probe.hidden = true;
    graph.setPointerCapture(e.pointerId);
  };
  graph.onpointermove = e => {
    if (!plot) return;
    const x = relativeX(e), time = plot.time(x);
    if (drag) {
      if (drag.id !== e.pointerId || Math.abs(x - drag.x) < 2 || drag.anchor === time) return;
      drag.selection = [Math.min(drag.anchor, time), Math.max(drag.anchor, time)];
      schedule();
      return;
    }
    if (e.pointerType === 'touch') return;
    const list = ctx.points();
    if (!list.length) return;
    const point = nearestPoint(list, time);
    const px = plot.x(point.t), channel = channels[metric];
    probe.hidden = false;
    probe.style.left = px + 'px';
    probe.classList.toggle('pa-flip', px > graph.clientWidth / 2);
    get('.pa-probe span').textContent = `${clock(point.t)} · ${fmtScaled(channel.read(point), channel.unit, channel.digits).join(' ')}`;
  };
  graph.onpointerleave = () => { probe.hidden = true; };
  graph.onpointerup = graph.onpointercancel = graph.onlostpointercapture = e => {
    if (e.pointerId !== drag?.id) return;
    const range = drag.selection;
    drag = null;
    if (range && e.type === 'pointerup') select(range);
    else schedule();
  };
  graph.ondblclick = () => select(null);
  ctx.subscribe(() => {
    if (root.hidden) form.hidden = editor.hidden = true;
    else schedule();
  });
  new ResizeObserver(schedule).observe(graph);
  schedule();
}
