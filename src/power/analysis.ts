import { q } from '../ui/dom';
import { confirmDialog } from '../ui/confirm';
import { fmtClock, fmtScaled } from '../ui/format';
import type { PowerContext } from './context';
import { boundary, type PowerPoint, type PowerSummary } from './stats';
import { gapThreshold } from './tools';
import { indexAtOrAfter, mountWindowEditor, nearestPoint, windowLabel, windowSeconds, type PowerWindow } from './window';
import { summarizeTrace, visibleTrace } from './trace';
import { TraceViewport, type Interval } from './viewport';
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

function clock(t: number): string {
  const ms = Math.round(1000 * t);
  return fmtClock(Math.floor(ms / 1000)).replace(/^00:/, '') +
    (ms % 1000 ? '.' + String(ms % 1000).padStart(3, '0') : '');
}

function renderPlot(el: HTMLElement, points: readonly PowerPoint[], metric: Metric, view: Interval) {
  const { avg, unit, label } = channels[metric];
  const width = el.clientWidth, height = el.clientHeight;
  const left = 67, top = 24, right = Math.max(left + 1, width - 36), bottom = height - 35;
  const [first, last] = view;
  const x = (t: number) => left + (right - left) * (t - first) / (last - first);
  const fraction = (px: number) => Math.max(0, Math.min(1, (px - left) / (right - left)));
  const time = (px: number) => Math.min(last, first + fraction(px) * (last - first));
  const trace = visibleTrace(points, first, last, metric, right - left);
  let { min, max } = trace;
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
  const curve = trace.samples.map((p, i) =>
    (i ? 'L' : 'M') + x(p.t).toFixed(2) + ' ' + y(p.value).toFixed(2)).join('');
  const tail = trace.samples[trace.samples.length - 1].value;
  el.innerHTML = `<svg width="100%" height="100%" role="img" aria-label="${label}曲线">
    <defs><linearGradient id="pa-fill" x1="0" x2="0" y1="0" y2="1"><stop stop-color="currentColor" stop-opacity=".26"/><stop offset="1" stop-color="currentColor" stop-opacity=".01"/></linearGradient></defs>
    <g class="pa-grid">${grid}<text x="${left - 9}" y="13">${axisUnit}</text></g>
    <path d="${curve}V${bottom}H${left}Z" fill="url(#pa-fill)"/>
    <path class="pa-line" d="${curve}" stroke="currentColor" fill="none" stroke-linejoin="round" stroke-width="2"/>
    <g class="pa-selection" fill="currentColor"></g>
    <circle cx="${right}" cy="${y(tail)}" r="7" fill="currentColor" opacity=".2"/>
    <circle cx="${right}" cy="${y(tail)}" r="3.5" fill="currentColor"/></svg>`;
  const overlay = q('.pa-selection', el);
  function highlight(s: PowerSummary, selected: boolean) {
    // A saved selection can extend beyond the visible span.
    if (s.start_s >= last || s.end_s <= first) { overlay.replaceChildren(); return; }
    const a = x(Math.max(first, s.start_s)), b = x(Math.min(last, s.end_s));
    const handles = !selected || (s.start_s < first && s.end_s > last) ? '' :
      `<rect x="${a}" width="${b - a}" y="${top}" height="${bottom - top}" opacity=".08"/>` +
      [s.start_s, s.end_s].filter(t => t >= first && t <= last).map(x).map(px => `<path d="M${px} ${top}V${bottom}" stroke="currentColor" stroke-width="1.5"/>
        <rect x="${px - 5}" y="${top - 5}" width="10" height="16" rx="3"/><circle cx="${px}" cy="${bottom}" r="4"/>`).join('');
    const mean = s[avg] < min || s[avg] > max ? '' :
      `<path d="M${a} ${y(s[avg])}H${b}" stroke="currentColor" stroke-width="1.6" stroke-dasharray="5 4"/>`;
    overlay.innerHTML = mean + handles;
  }
  return { x, time, fraction, highlight, view, metric, tail, width, height, plotWidth: right - left };
}

export function mountAnalysis(root: HTMLElement, ctx: PowerContext): void {
  root.innerHTML = `<div class="pa-head"><h2>功耗分析</h2><span class="pa-source"></span><span class="spacer"></span>
      <button data-do="clear" disabled>清空</button>
      <button data-do="csv" disabled>导出 CSV</button><button data-do="mcp" class="primary" disabled>MCP 分析</button></div>
    <div class="pa-empty pa-card"><p></p><button data-do="reset" hidden>恢复全程</button>
      <button data-do="meter">返回仪表盘</button> <button data-do="records">测试记录</button></div>
    <div class="pa-body" hidden>
      <div class="pa-top">
        <section class="pa-card pa-wave">
          <div class="pa-head"><h2>动态曲线</h2>
            <div class="pa-seg">${Object.entries(channels).map(([id, c]) => `<button data-metric="${id}">${c.label}</button>`).join('')}</div>
            <span class="spacer"></span><span class="pa-tail"></span>
          </div>
          <div class="pa-viewbar">
            <div class="pa-seg pa-ranges" role="group" aria-label="曲线和统计的时间范围">
              <button data-range="0">全程</button><button data-range="600">近 10 分</button><button data-range="300">近 5 分</button>
              <button data-range="60">近 1 分</button><button data-range="10">近 10 秒</button><button data-range="custom">自定义</button></div>
            <div class="pa-zoom" role="group" aria-label="缩放曲线">
              <button data-do="zoom-out" aria-label="缩小曲线" title="缩小曲线">−</button>
              <button data-do="zoom-in" aria-label="放大曲线" title="放大曲线">+</button>
            </div>
            <span class="spacer"></span>
            <button data-do="follow" title="暂停或恢复跟随，后台采集继续"></button>
            <button data-do="clear-selection" title="取消选区，按可见范围统计 (Esc)" aria-keyshortcuts="Escape" hidden>取消选区</button>
          </div>
          <form class="pw-editor" hidden></form>
          <div class="pa-graph" role="group" aria-label="动态曲线"><div class="pa-draw"></div><div class="pa-probe" hidden><span></span></div></div>
          <div class="pa-tools"><span class="pa-hint"></span><span class="spacer"></span>
            <span class="pa-legend"></span><button data-do="exact" title="精确输入统计起止时间"></button></div>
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
  const edit = mountWindowEditor(editor, setWindow);
  const ranges = Array.from(root.querySelectorAll<HTMLButtonElement>('.pa-ranges [data-range]'));
  const follow = get('[data-do=follow]') as HTMLButtonElement;
  const clear = get('[data-do=clear]') as HTMLButtonElement;
  const viewport = new TraceViewport();
  const from = get('[name=from]') as HTMLInputElement, to = get('[name=to]') as HTMLInputElement;
  let metric: Metric = 'ma', plot: ReturnType<typeof renderPlot> | undefined;
  let source: readonly PowerPoint[] | undefined, previousChoice: PowerWindow | null = null;
  let summary: PowerSummary | undefined;
  let drag: { id: number; x: number; view: Interval; anchor?: number; selection?: Interval; moved?: boolean } | null = null;
  let hover: number | null = null;
  let scheduled = false;

  function resetTrace(points: readonly PowerPoint[], seconds: number) {
    source = points;
    viewport.follow(seconds);
    summary = plot = undefined;
    drag = hover = null;
    form.hidden = editor.hidden = true;
    get('.pa-note').textContent = '';
    get('.pa-draw').replaceChildren();
    get('.pa-stats').replaceChildren();
    get('tbody').replaceChildren();
  }

  async function clearAnalysis() {
    const { points, sessionId } = ctx.current();
    const replay = ctx.isReplay();
    const ok = await confirmDialog(replay ? {
      title: '清空当前回放？', body: '将返回本次采样，保留测试记录和后台采集的数据。', okText: '清空回放',
    } : {
      title: '清空功耗分析？',
      body: '将清空本次分析的全部采样、选区和统计，已保存的测试记录不受影响。',
      detail: sessionId ? '仅清空当前页面。本机服务保留原始数据，新采样沿用原时间轴。'
        : '未保存的数据将无法恢复。设备保持连接时，从下一个采样点重新计时。',
      okText: '确认清空', danger: true,
    });
    if (!ok || root.hidden || ctx.points() !== points) return;
    ctx.clearCapture();
    if (!replay) {
      // Resume following from the new first point without losing the chosen time scale.
      resetTrace(ctx.points(), viewport.seconds);
      previousChoice = ctx.window();
    }
  }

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
    const { points, live, source: name } = ctx.current();
    get('.pa-source').textContent = name;
    clear.disabled = !points.length;
    clear.title = ctx.isReplay() ? '清空回放，返回本次采样' : '清空本次功耗分析数据';
    probe.hidden = true;
    const current = ctx.window();
    if (source !== points) {
      resetTrace(points, current === 0 && live ? 60 : windowSeconds(current ?? 0));
    } else if (current !== previousChoice && current !== null) {
      viewport.follow(windowSeconds(current));
    }
    previousChoice = current;
    if (points.length < 2) {
      empty(points.length ? '已收到首个采样点，等待下一次测量。'
        : live ? '等待新的采样数据…' : '暂无采样。收到新数据后会自动更新，也可从测试记录载入。');
      return;
    }
    const view = drag?.anchor !== undefined ? drag.view : viewport.bounds(points);
    const selection = drag?.selection ?? (current === null ? ctx.range() : null);
    const [start, end] = selection ?? view;
    let s: PowerSummary;
    try {
      // The source is append-only. A paused view stays stable as new points arrive.
      if (!summary || summary.start_s !== start || summary.end_s !== end) {
        summary = summarizeTrace(points, start, end);
      }
      s = summary;
    }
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
    const pinned = viewport.fixed !== null;
    const seconds = viewport.seconds;
    const choice = current !== null && windowSeconds(current) === seconds ? current : seconds;
    const key = typeof choice === 'object' ? 'custom' : String(choice);
    const active = selection || pinned ? undefined : ranges.find(btn => btn.dataset.range === key);
    ctx.setView(!pinned && !seconds ? null : view);
    ranges.forEach(btn => btn.setAttribute('aria-pressed', String(btn === active)));
    get('[data-do=exact]').textContent = clock(s.start_s) + ' – ' + clock(s.end_s);
    get('.pa-tag').textContent = selection ? '选定区间' : active ? windowLabel(choice) : '可见范围';
    get('[data-do=clear-selection]').hidden = !selection;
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
    const draw = get('.pa-draw');
    if (!plot || plot.view[0] !== view[0] || plot.view[1] !== view[1] || plot.metric !== metric ||
        plot.width !== draw.clientWidth || plot.height !== draw.clientHeight) {
      plot = renderPlot(draw, points, metric, view);
    }
    plot.highlight(s, !!selection);
    renderControls(live, view, plot.tail);
    if (hover !== null && !drag) showReading(hover);
    get('.pa-warning').hidden = s.max_gap_s <= 2 || s.max_gap_s <= gapThreshold(points);
    const readings: string[] = [];
    for (let i = indexAtOrAfter(points, s.end_s); i >= 0 && readings.length < 6; i--) {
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
  function renderControls(live: boolean, view: Interval, tail: number) {
    const pinned = viewport.fixed !== null;
    graph.dataset.start = String(view[0]);
    graph.dataset.end = String(view[1]);
    graph.dataset.follow = String(!pinned);
    graph.classList.toggle('panning', !!drag && drag.anchor === undefined);
    follow.textContent = pinned ? (live ? '回到最新' : '回到末尾') : '暂停跟随';
    follow.hidden = !live && !pinned;
    follow.classList.toggle('pinned', pinned);
    const channel = channels[metric];
    get('.pa-tail').textContent = (live && !pinned ? '最新 ' : '窗口末值 ') +
      fmtScaled(tail, channel.unit, channel.digits).join(' ');
    get('.pa-hint').textContent = '拖动选区 · Shift 拖动平移 · 滚轮缩放 · ' + (live ? '双击跟随' : '双击复位');
  }
  function setWindow(choice: PowerWindow) {
    viewport.follow(windowSeconds(choice));
    ctx.setWindow(choice);
  }
  function viewChanged() {
    // A chart gesture supersedes the previous manual selection. Keep the new
    // zoom and pan position rather than applying the last preset again.
    if (ctx.window() === null) {
      ctx.clearSelection();
      previousChoice = ctx.window();
    }
    schedule();
  }
  function cancelSelection() {
    drag = null;
    form.hidden = editor.hidden = true;
    get('.pa-note').textContent = '';
    viewChanged();
  }
  function select(range: Interval | null) {
    form.hidden = editor.hidden = true;
    get('.pa-note').textContent = '';
    if (range && plot) {
      if (range[0] < plot.view[0] || range[1] > plot.view[1]) {
        viewport.seconds = range[1] - range[0];
        viewport.fixed = range;
      } else viewport.fixed = plot.view;
    }
    ctx.select(range);
  }
  function zoom(factor: number, anchor = 0.5) {
    if (!plot || drag) return;
    viewport.zoom(ctx.points(), factor, anchor);
    viewChanged();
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
    if (d.do === 'clear') return clearAnalysis();
    if (d.do === 'meter' || d.do === 'mcp' || d.do === 'records') return ctx.open(d.do);
    if (d.do === 'reset') select(null);
    if (d.metric) { metric = d.metric as Metric; schedule(); }
    if (d.do === 'clear-selection') return cancelSelection();
    if (d.do === 'zoom-in') zoom(0.5);
    if (d.do === 'zoom-out') zoom(2);
    if (d.do === 'follow' && plot) {
      viewport.fixed = viewport.fixed ? null : plot.view;
      viewChanged();
    }
    if (d.range !== undefined) {
      form.hidden = editor.hidden = true;
      get('.pa-note').textContent = '';
      if (d.range === 'custom') edit(ctx.window());
      else setWindow(Number(d.range));
    }
    if (d.do === 'cancel') form.hidden = true;
    if (d.do === 'exact' && summary) {
      editor.hidden = true;
      form.hidden = false;
      from.value = String(summary.start_s);
      to.value = String(summary.end_s);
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

  const relativeX = (e: MouseEvent) => e.clientX - graph.getBoundingClientRect().left;
  document.addEventListener('keydown', e => {
    if (root.hidden || e.key !== 'Escape' || e.defaultPrevented || document.querySelector('dialog[open], .backdrop .dialog')) return;
    if (e.target instanceof Element && e.target.closest('input, select, textarea')) return;
    if (drag || ctx.window() === null) cancelSelection();
  });
  function showReading(x: number) {
    if (!plot) return;
    const points = ctx.points(), time = plot.time(x);
    const channel = channels[metric], point = nearestPoint(points, time);
    let t = point.t, value = channel.read(point), prefix = '';
    if (t < plot.view[0] || t > plot.view[1]) {
      // A narrow window may fall entirely between two real measurements.
      const i = indexAtOrAfter(points, time);
      t = time;
      value = boundary(points[i - 1], points[i], t)[metric];
      prefix = '插值 ';
    }
    const px = plot.x(t);
    probe.hidden = false;
    probe.style.left = px + 'px';
    probe.classList.toggle('pa-flip', px > graph.clientWidth / 2);
    get('.pa-probe span').textContent = prefix + clock(t) + ' · ' + fmtScaled(value, channel.unit, channel.digits).join(' ');
  }
  graph.addEventListener('wheel', e => {
    if (!plot || !e.deltaY || e.ctrlKey) return;
    e.preventDefault();
    zoom(e.deltaY > 0 ? 1.16 : 1 / 1.16, plot.fraction(relativeX(e)));
  }, { passive: false });
  graph.onpointerdown = e => {
    if (!plot || drag || e.button !== 0 || !e.isPrimary) return;
    const x = relativeX(e);
    let anchor: number | undefined;
    if (!e.shiftKey) {
      anchor = plot.time(x);
      if (summary && ctx.window() === null) {
        const left = Math.abs(plot.x(summary.start_s) - x), right = Math.abs(plot.x(summary.end_s) - x);
        if (Math.min(left, right) < 9) anchor = left < right ? summary.end_s : summary.start_s;
      }
    }
    drag = { id: e.pointerId, x, anchor, view: plot.view };
    hover = null;
    probe.hidden = true;
    graph.setPointerCapture(e.pointerId);
  };
  graph.onpointermove = e => {
    if (!plot) return;
    const x = relativeX(e);
    if (drag) {
      if (drag.id !== e.pointerId || Math.abs(x - drag.x) < 2) return;
      drag.moved = true;
      if (drag.anchor === undefined) {
        const dt = (drag.x - x) * (drag.view[1] - drag.view[0]) / plot.plotWidth;
        viewport.pan(ctx.points(), drag.view, dt);
        viewChanged();
        return;
      } else {
        const t = plot.time(x);
        if (t === drag.anchor) return;
        drag.selection = [Math.min(drag.anchor, t), Math.max(drag.anchor, t)];
      }
      schedule();
    } else if (e.pointerType !== 'touch') {
      hover = x;
      showReading(x);
    }
  };
  graph.onpointerleave = () => { hover = null; probe.hidden = true; };
  graph.onpointerup = graph.onpointercancel = graph.onlostpointercapture = e => {
    if (e.pointerId !== drag?.id) return;
    const { selection: range, moved } = drag;
    drag = null;
    if (range && e.type === 'pointerup') select(range);
    else if (!moved && e.type === 'pointerup' && ctx.window() === null) cancelSelection();
    else schedule();
  };
  graph.ondblclick = () => {
    if (ctx.current().live) viewport.follow();
    else viewport.follow(0);
    viewChanged();
  };
  ctx.subscribe(() => {
    if (root.hidden) {
      form.hidden = editor.hidden = true;
      hover = drag = null;
    }
    else schedule();
  });
  new ResizeObserver(schedule).observe(graph);
  schedule();
}
