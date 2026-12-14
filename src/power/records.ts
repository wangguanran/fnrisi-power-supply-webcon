import { h, q } from '../ui/dom';
import { fmtClock, fmtScaled } from '../ui/format';
import { confirmDialog } from '../ui/confirm';
import { download, toCsv } from '../storage/export';
import {
  listSessions, onSessionsChanged, savePowerSession, loadSessionRows, renameSession, deleteSession,
  isRecordingHere, recoverSession,
  type SessionMeta,
} from '../storage/sessions';
import type { PowerContext } from './context';
import { parseCsv } from './csv';
import { clipWithPower, summarize, type PowerPoint, type PowerSummary } from './stats';
import './records.css';

type Range = [number, number] | null;
const date = (time: number) => new Date(time).toLocaleString('sv-SE');
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const clean = (name: string) => name.trim().replace(/[\r\n\t]/g, ' ').slice(0, 80);

export function exportPowerCsv(points: readonly PowerPoint[], range: Range, name = 'DPS-150P'): void {
  if (points.length < 2) throw new Error('导出需要至少两个采样点');
  const [start, end] = range ?? [points[0].t, points[points.length - 1].t];
  const rows = clipWithPower(points, start, end).map(p => [p.t, p.v, p.ma, p.mw]);
  const csv = toCsv(['时间(s)', '电压(V)', '电流(mA)', '功率(mW)'], rows);
  download(clean(name).replace(/[^\p{L}\p{N} _-]/gu, '_') + '.csv', csv);
}

async function persist(name: string, origin: string, points: readonly PowerPoint[], range: Range) {
  const stats = summarize(points, range?.[0], range?.[1]);
  // Retain bracketing samples. Interpolated voltage × interpolated current can differ
  // from interpolated power; storing only the synthetic endpoints would change replay.
  let first = 0, last = points.length - 1;
  while (points[first + 1].t <= stats.start_s) first++;
  while (points[last - 1].t >= stats.end_s) last--;
  const start = points[first].t;
  const rows = points.slice(first, last + 1).map(({t, v, ma}) => ({
    ts: (t - start) * 1000, relativeS: t - start, vout: v, iout: ma / 1000, pout: v * ma / 1000,
    out: -1, prot: -1, mode: -1,
  }));
  return savePowerSession(clean(name), {
    origin: clean(origin), duration: stats.duration_s,
    range: range ? [stats.start_s - start, stats.end_s - start] : null,
  }, rows);
}

export async function saveSelection(points: readonly PowerPoint[], range: Range, source: string): Promise<void> {
  await persist((range ? '选区 ' : '采样 ') + date(Date.now()), source, points, range);
}

export async function readPowerRecord(meta: SessionMeta) {
  if (!meta.endedAt) throw new Error('请先结束录制');
  const points: PowerPoint[] = [];
  let epoch: number | undefined;
  await loadSessionRows(meta.id, row => {
    // Older sessions may begin with status-only packets or several updates in the same ms.
    if (row.vout == null || row.iout == null) return;
    epoch ??= row.ts;
    const t = row.relativeS ?? (row.ts - epoch) / 1000;
    const p = { t, v: row.vout, ma: row.iout * 1000 };
    if (points[points.length - 1]?.t === t) points[points.length - 1] = p;
    else points.push(p);
  });
  const range = meta.power?.range ?? null;
  const stats = summarize(points, range?.[0], range?.[1]);
  return { points, range, stats };
}

export async function exportPowerRecord(meta: SessionMeta) {
  const { points, range } = await readPowerRecord(meta);
  exportPowerCsv(points, range, meta.name);
}

function wave(points: readonly PowerPoint[], start: number, end: number, peak: number): string {
  // Limit SVG complexity even for long captures. Retain each pixel's peak.
  const columns = new Map<number, number>();
  for (const p of points) {
    if (p.t < start || p.t > end) continue;
    const x = Math.round((p.t - start) / (end - start) * 350);
    columns.set(x, Math.max(columns.get(x) ?? 0, p.v * p.ma));
  }
  return Array.from(columns, ([x, value]) => x + ',' + (96 - value / (peak || 1) * 92).toFixed(2)).join(' ');
}

function metric(label: string, unit: string, value?: number) {
  const [text, displayUnit] = fmtScaled(value ?? NaN, unit, unit === 'mWh' ? 3 : 2);
  return h('div', { class: 'pr-value', 'data-label': label }, h('b', {}, text), ' ' + displayUnit);
}

export function mountRecords(root: HTMLElement, ctx: PowerContext): void {
  root.innerHTML = `
    <div class="pr-top">
      <section class="pr-card">
        <div class="pr-heading"><h2>当前数据</h2><span class="pr-count"></span></div>
        <div class="pr-source"></div>
        <div class="pr-actions"><button data-action="save" class="primary">保存到记录</button>
          <button data-action="resume">返回采样</button><button data-action="meter">录制设置</button></div>
      </section>
      <section class="pr-card">
        <div class="pr-heading"><h2>功率波形</h2><span class="pr-time"></span></div>
        <div class="pr-wave"><svg viewBox="0 0 350 100" preserveAspectRatio="none" role="img" aria-label="功率波形，单位毫瓦">
          <polyline fill="none" stroke="currentColor" stroke-width="1.6" vector-effect="non-scaling-stroke"/></svg>
          <span>等待采样或导入 CSV</span></div>
        <div class="pr-metrics"></div>
      </section>
    </div>
    <section class="pr-card">
      <div class="pr-heading"><h2>测试记录</h2><span class="pr-total"></span>
        <input type="search" aria-label="搜索记录名称或日期" placeholder="名称或日期 YYYY-MM-DD">
        <button data-action="import">导入 CSV</button><input type="file" hidden accept=".csv,text/csv">
      </div>
      <p class="pr-note">记录保存在此浏览器中。支持原版曲线与记录 CSV，或前三列为时间 (s)、电压 (V)、电流 (mA) 的文件。</p>
      <div class="pr-list"></div>
      <div class="pr-footer"><span role="status"></span><button data-action="prev">上一页</button>
        <span class="pr-page"></span><button data-action="next">下一页</button></div>
    </section>`;
  const get = (sel: string) => q(sel, root);
  const button = (action: string) => get('[data-action=' + action + ']') as HTMLButtonElement;
  const find = get('[type=search]') as HTMLInputElement;
  const file = get('[type=file]') as HTMLInputElement;
  const status = get('[role=status]');
  const list = get('.pr-list');
  const pageSize = 6;
  let page = 0, visible = false, request = 0, saving = false;
  let records: SessionMeta[] = [];
  const summaries = new Map<string, Promise<PowerSummary>>();

  function update() {
    if (root.hidden) { visible = false; return; }
    if (!visible) { visible = true; void refresh(); }
    const points = ctx.points(), range = ctx.range();
    const chart = get('.pr-wave');
    get('.pr-source').textContent = ctx.source();
    button('save').disabled = points.length < 2 || saving;
    const s = points.length >= 2 ? summarize(points, range?.[0], range?.[1]) : null;
    chart.querySelector('polyline')!.setAttribute('points', s ? wave(points, s.start_s, s.end_s, s.peak_power_mw) : '');
    if (s && s.sample_count < 2) {
      const edges = clipWithPower(points, s.start_s, s.end_s);
      chart.querySelector('polyline')!.setAttribute('points', edges.map(p =>
        (p.t - s.start_s) / s.duration_s * 350 + ',' + (96 - p.mw / (s.peak_power_mw || 1) * 92)).join(' '));
    }
    get('.pr-wave span').hidden = !!s;
    get('.pr-count').textContent = (s?.sample_count ?? points.length) + ' 个采样点';
    get('.pr-time').textContent = s ? (range ? '选区' : '全程') + ' · ' + s.duration_s.toFixed(3) + ' 秒' : '';
    get('.pr-metrics').replaceChildren(
      metric('平均功率', 'mW', s?.average_power_mw), metric('平均电流', 'mA', s?.average_current_ma),
      metric('累计能量', 'mWh', s?.energy_mwh));
  }

  function row(meta: SessionMeta) {
    const label = h('div', { class: 'pr-label', title: meta.name }, meta.name);
    const detail = h('small', {}, date(meta.createdAt) + ' · ' + (meta.power?.origin || meta.device?.model || '仪表录制'));
    const desc = h('div', { class: 'pr-desc' }, label, detail);
    const values = h('div', { class: 'pr-values' }, meta.endedAt ? '加载中…' : '录制中或未完成');
    const action = (id: string, title: string) => h('button', { 'data-op': id, disabled: !meta.endedAt }, title);
    const open = action('open', '查看分析'), exp = action('export', '导出');
    const actions = h('div', { class: 'pr-actions' }, open, exp, action('rename', '改名'), action('delete', '删除'));
    const item = h('div', { class: 'pr-item' }, desc, values, actions);
    if (!meta.endedAt && !isRecordingHere(meta.id)) {
      actions.replaceChildren(h('button', { 'data-op': 'recover', title: '仅读取已保存的数据，不影响其他页面的录制' }, '恢复副本'));
    }
    if (meta.endedAt) {
      // Completed sessions are immutable apart from their names. Don't reload full
      // traces on every keypress in the filter or when returning from analysis.
      if (!summaries.has(meta.id)) summaries.set(meta.id, readPowerRecord(meta).then(r => r.stats));
      void summaries.get(meta.id)!.then(s => {
        values.replaceChildren(h('span', { title: s.duration_s + ' s' }, fmtClock(s.duration_s)),
          metric('平均功率', 'mW', s.average_power_mw), metric('平均电流', 'mA', s.average_current_ma),
          metric('累计能量', 'mWh', s.energy_mwh));
      }).catch(err => {
        summaries.delete(meta.id);
        values.textContent = message(err);
        open.disabled = exp.disabled = true;
      });
    }
    actions.onclick = async e => {
      const b = (e.target as HTMLElement).closest('button');
      if (!b || b.disabled) return;
      b.disabled = true;
      try {
        switch (b.dataset.op) {
          case 'recover': {
            const recovered = await recoverSession(meta);
            status.textContent = '已恢复 ' + recovered.count + ' 个采样点，原记录保持不变';
            break;
          }
          case 'open': {
            const { points, range } = await readPowerRecord(meta);
            ctx.load(points, meta.name, range);
            break;
          }
          case 'export': await exportPowerRecord(meta); break;
          case 'rename': {
            const input = h('input', { value: meta.name, 'aria-label': '记录名称', maxlength: 80, required: true });
            const cancel = h('button', { type: 'button' }, '取消');
            const edit = h('form', { class: 'pr-edit' }, input, h('button', { type: 'submit' }, '保存'), cancel);
            cancel.onclick = () => label.replaceChildren(meta.name);
            edit.onkeydown = event => { if (event.key === 'Escape') cancel.click(); };
            edit.onsubmit = async event => {
              event.preventDefault();
              try { await renameSession(meta.id, clean(input.value)); status.textContent = '名称已更新'; }
              catch (err) { status.textContent = message(err); }
            };
            label.replaceChildren(edit);
            input.select();
            break;
          }
          case 'delete':
            if (await confirmDialog({ title: '删除这条记录？', body: '将从此浏览器永久移除「' + meta.name + '」及其采样数据。', okText: '删除', danger: true })) {
              await deleteSession(meta.id);
              summaries.delete(meta.id);
              status.textContent = '已删除记录';
            }
        }
      } catch (err) { status.textContent = message(err); }
      finally { b.disabled = false; }
    };
    return item;
  }

  function render() {
    const query = find.value.trim().toLowerCase();
    const matches = records.filter(m => (m.name + ' ' + date(m.createdAt)).toLowerCase().includes(query));
    const pages = Math.max(1, Math.ceil(matches.length / pageSize));
    page = Math.min(pages - 1, Math.max(0, page));
    get('.pr-total').textContent = matches.length + ' 条';
    get('.pr-page').textContent = (page + 1) + ' / ' + pages;
    button('prev').disabled = page === 0;
    button('next').disabled = page === pages - 1;
    list.replaceChildren(...matches.slice(page * pageSize, (page + 1) * pageSize).map(row));
    if (!matches.length) list.textContent = query ? '没有匹配的记录' : '还没有记录，可保存当前采样或导入 CSV。';
  }

  async function refresh() {
    const seq = ++request;
    try {
      const current = await listSessions();
      if (seq !== request) return;
      records = current;
      render();
    } catch (err) { status.textContent = message(err); }
  }

  find.oninput = () => { page = 0; render(); };
  button('prev').onclick = () => { page--; render(); };
  button('next').onclick = () => { page++; render(); };
  button('resume').onclick = () => ctx.resume();
  button('meter').onclick = () => ctx.open('meter');
  button('save').onclick = async () => {
    try {
      saving = true;
      button('save').disabled = true;
      page = 0; find.value = '';
      await ctx.save();
      status.textContent = '已保存到测试记录';
    } catch (err) { status.textContent = message(err); }
    finally { saving = false; update(); }
  };
  button('import').onclick = () => file.click();
  file.onchange = async () => {
    const selected = file.files?.[0];
    if (!selected) return;
    try {
      button('import').disabled = true;
      const data = parseCsv(await selected.text());
      page = 0; find.value = '';
      await persist(selected.name.replace(/\.csv$/i, '') || 'CSV', 'CSV 导入', data, null);
      status.textContent = '已导入 ' + data.length + ' 个采样点';
    } catch (err) { status.textContent = message(err); }
    finally { file.value = ''; button('import').disabled = false; }
  };
  onSessionsChanged(() => { if (!root.hidden) void refresh(); });
  ctx.subscribe(update);
  update();
}
