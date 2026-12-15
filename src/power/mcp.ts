import { h, q } from '../ui/dom';
import { fmtScaled } from '../ui/format';
import type { PowerContext } from './context';
import { parseCsv } from './csv';
import { callTool, tools } from './tools';
import './mcp.css';

const localHost = 'http://127.0.0.1:4188';
const example = '时间(s),电压(V),电流(mA)\n0,4.20,10\n1,4.20,20\n4,4.20,40';
const pretty = (v: unknown) => JSON.stringify(v, null, 2);
const fmt = (v: number, digits = 3) =>
  v !== 0 && Math.abs(v) < 10 ** -digits ? v.toPrecision(3) : String(+v.toFixed(digits));

interface Stage { name: string; start_s: number; end_s: number; sample_count: number; gap_before_s: number }
interface Sample { time_s: number; voltage_v: number; current_ma: number; power_mw: number }
interface ServiceStatus { id: string; count: number; opening?: boolean }

// A local MCP client sees the server's session, not a Web Serial stream or an imported file.
// Check again after the asynchronous lookup and bind the eventual call to the same session.
export async function checkedSessionArgs(
  args: object,
  currentId: () => string | undefined,
  status: () => Promise<ServiceStatus | undefined>,
) {
  const id = currentId();
  const service = id ? await status() : undefined;
  if (!id || !service || service.opening || service.id !== id || currentId() !== id || service.count < 2) {
    throw Error('无法确认本机服务与当前数据来自同一次采集，未复制提问。请切换到「本机采样 · 只读」，或在「分析采样数据」中手动粘贴 CSV。');
  }
  return { ...args, session_id: id };
}

function table(labels: string[], rows: (string | HTMLElement)[][]) {
  return h('div', { class: 'mc-scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, ...labels.map(label => h('th', { scope: 'col' }, label)))),
    h('tbody', {}, ...rows.map(row => h('tr', {}, ...row.map(cell => h('td', {}, cell))))),
  ));
}

export function mountMcp(root: HTMLElement, ctx: PowerContext): void {
  const el = (selector: string) => q(selector, root);
  const button = (action: string) => el(`[data-mc="${action}"]`) as HTMLButtonElement;
  const input = (id: string) => el('#mc-' + id) as HTMLInputElement;
  const local = location.origin === localHost;
  let tool = tools[0], offset = 0, raw = false;
  let result: Record<string, unknown> | undefined;
  let previousSource = '', previousSelection = '', visible = false, ready = false;
  let follow: 'all' | 'recent' | 'fixed' = 'all';
  let revision = 0;

  root.innerHTML = `
    <div class="mc-row mc-top">
      <h2>MCP 工具</h2><span class="mc-sub">浏览器本地计算 · 数据不上传</span>
      <span class="spacer"></span><button data-mc="back">功耗分析</button><button data-mc="records">测试记录</button>
    </div>
    <div class="mc-page">
      <aside class="mc-stack">
        <div class="panel"><div class="mc-head"><h2>只读工具</h2><span class="mc-tag">${tools.length} 项</span></div>
          <div class="mc-catalog">${tools.map(t => `<button data-tool="${t.name}"><b>${t.title}</b><code>${t.name}</code></button>`).join('')}</div>
        </div>
        <div class="panel mc-guide">
          <div class="mc-head"><h2>本机 MCP 服务</h2><button class="mc-small" data-mc="refresh">检测服务</button></div>
          <div class="mc-pad mc-stack">
            <p id="mc-status" role="status"></p>
            <div id="mc-endpoint" hidden><code>${localHost}/mcp</code> <button class="mc-small" data-mc="endpoint">复制地址</button></div>
            <p>独立 MCP 客户端读取本机采集服务最近一次记录。浏览器直连、历史回放和粘贴的数据不会自动同步。</p>
            <button data-mc="prompt">复制当前提问</button>
            <p id="mc-prompt-note" role="status"></p>
          </div>
        </div>
      </aside>
      <div class="mc-stack">
        <div class="panel">
          <div class="mc-head"><h2 id="mc-name"></h2><span class="mc-sub" id="mc-origin"></span></div>
          <div class="mc-stack mc-pad">
            <p id="mc-about" class="mc-sub"></p>
            <div id="mc-range">
              <div class="mc-fields">
                <label>开始时间 (s)<input id="mc-from" type="number" min="0" step="any"></label>
                <label>结束时间 (s)<input id="mc-to" type="number" min="0" step="any"></label>
                <label id="mc-per-page">每页采样点<input id="mc-limit" type="number" min="1" max="200" value="20"></label>
              </div>
              <div class="mc-row mc-chips">
                <button class="mc-small" data-mc="all">跟随全程</button>
                <button class="mc-small" data-mc="selection">分析页选区</button>
                <button class="mc-small" data-mc="recent">最近 60 秒</button>
                <span class="mc-sub" id="mc-span"></span>
              </div>
            </div>
            <div id="mc-paste" class="mc-stack" hidden>
              <label for="mc-data">粘贴 CSV 或表格的前三列，依次为时间 (s)、电压 (V)、电流 (mA)</label>
              <textarea id="mc-data" rows="5" spellcheck="false" placeholder="时间(s),电压(V),电流(mA)"></textarea>
              <div class="mc-row"><button class="mc-small" data-mc="example">填入示例</button><span class="mc-sub">复制提问或参数会包含粘贴的数据。</span></div>
            </div>
            <div class="mc-row"><button class="primary" data-mc="run">运行工具</button><button data-mc="args">复制参数</button><span role="status" id="mc-message"></span></div>
            <textarea id="mc-fallback" aria-label="手动复制内容" readonly hidden></textarea>
          </div>
        </div>
        <div class="panel">
          <div class="mc-head"><h2>调用结果</h2><span class="spacer"></span>
            <div class="mc-seg"><button data-mc="summary">摘要</button><button data-mc="json">JSON</button></div>
            <button class="mc-small" data-mc="copy">复制结果</button>
          </div>
          <div id="mc-result" aria-live="polite"></div>
        </div>
      </div>
    </div>`;

  const data = el('#mc-data') as HTMLTextAreaElement;
  const output = el('#mc-result');
  const from = input('from'), to = input('to'), limit = input('limit');
  const pasted = () => tool.name === 'analyze_samples';
  const waveform = () => tool.name === 'get_waveform';
  const stages = () => tool.name === 'list_test_stages';
  const fill = (a: number, b: number) => { from.value = String(a); to.value = String(b); };

  async function checkService(): Promise<ServiceStatus | undefined> {
    const status = el('#mc-status');
    const refresh = button('refresh');
    el('#mc-endpoint').hidden = true;
    refresh.hidden = !local;
    if (!local) {
      status.textContent = '当前页面独立运行。请在本机采集服务页面查看 MCP 地址。';
      return;
    }
    refresh.disabled = true;
    status.textContent = '正在检查本机采集服务…';
    try {
      const res = await fetch('/api/status', { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(3500) });
      const s = await res.json();
      if (!res.ok || typeof s.live !== 'boolean' || !Number.isInteger(s.count) || typeof s.source !== 'string') throw Error();
      const state = s.opening ? '正在连接' : s.live ? '采集中' : s.count ? '采集已停止' : '未采集';
      status.textContent = `${new Date().toLocaleTimeString()} · ${state} · ${s.count} 点 · ${s.source}`;
      if (s.error) status.append(h('div', { class: 'mc-warning' }, String(s.error)));
      el('#mc-endpoint').hidden = false;
      return s;
    } catch {
      status.textContent = '本机采集服务不可用。仍可在本页分析已有数据。';
    } finally {
      refresh.disabled = false;
    }
  }

  async function copy(text: string) {
    const field = el('#mc-fallback') as HTMLTextAreaElement;
    field.hidden = true;
    try {
      await navigator.clipboard.writeText(text);
      el('#mc-message').textContent = '已复制';
    } catch {
      field.value = text;
      field.hidden = false;
      field.select();
      el('#mc-message').textContent = '请手动复制已选中的内容';
    }
  }

  function render(message = '运行工具后在这里查看结果', error = false) {
    button('summary').setAttribute('aria-pressed', String(!raw));
    button('json').setAttribute('aria-pressed', String(raw));
    button('copy').disabled = button('json').disabled = button('summary').disabled = !result;
    const r = result;
    if (!r) {
      output.replaceChildren(h('p', { class: error ? 'mc-error' : 'mc-empty' }, message));
      return;
    }
    if (raw) {
      output.replaceChildren(h('pre', {}, pretty(r)));
      return;
    }
    if (Array.isArray(r.stages)) {
      output.replaceChildren(table(['连续段', '起止 (s)', '采样点', '前段间隔 (s)', '操作'],
        r.stages.map((s: Stage, i) => [s.name, fmt(s.start_s) + ' – ' + fmt(s.end_s), String(s.sample_count),
          fmt(s.gap_before_s), h('button', { class: 'mc-small', 'data-stage-index': i, disabled: s.sample_count < 2 }, '计算功耗')])));
    } else if (Array.isArray(r.samples)) {
      const count = r.samples.length;
      output.replaceChildren(table(['时间 (s)', '电压 (V)', '电流', '功率'],
        r.samples.map((p: Sample) => [fmt(p.time_s, 6), fmt(p.voltage_v, 5),
          fmtScaled(p.current_ma, 'mA', 3).join(' '), fmtScaled(p.power_mw, 'mW', 3).join(' ')])),
        h('div', { class: 'mc-tail mc-row' }, `${count ? offset + 1 : 0} – ${offset + count} / ${r.sample_count} 点`,
          h('span', { class: 'spacer' }),
          h('button', { class: 'mc-small', 'data-mc': 'prev', disabled: offset === 0 }, '上一页'),
          h('button', { class: 'mc-small', 'data-mc': 'next', disabled: r.next_offset === null }, '下一页')));
    } else {
      const metrics = [
        ['平均功率', 'average_power_mw', 'mW'], ['平均电流', 'average_current_ma', 'mA'],
        ['峰值功率', 'peak_power_mw', 'mW'], ['平均电压', 'average_voltage_v', 'V'],
        ['累计能量', 'energy_mwh', 'mWh'], ['累计电量', 'charge_mah', 'mAh'],
      ];
      output.replaceChildren(h('div', { class: 'mc-results mc-pad' }, ...metrics.map(([label, key, unit]) => {
        const [number, scale] = fmtScaled(Number(r[key]), unit, unit === 'mA' || unit === 'mW' ? 2 : 5);
        return h('div', {}, label, h('strong', {}, number, h('small', {}, ' ' + scale)));
      })),
        h('div', { class: 'mc-tail' }, `${fmt(Number(r.duration_s))} 秒 · ${r.sample_count} 个采样点 · 时间加权平均 · 最大间隔 ${fmt(Number(r.max_gap_s))} 秒`));
    }
    if (r.warning) output.append(h('p', { class: 'mc-warning' }, String(r.warning)));
  }

  function parameters() {
    if (pasted()) return { samples: parseCsv(data.value).map(p => ({ time_s: p.t, voltage_v: p.v, current_ma: p.ma })) };
    if (stages()) return {};
    if (!from.value || !to.value) throw Error('请填写开始时间和结束时间');
    const range = { start_s: Number(from.value), end_s: Number(to.value) };
    return waveform() ? { ...range, offset, limit: Number(limit.value) } : range;
  }

  async function copyPrompt(args: object) {
    const note = el('#mc-prompt-note');
    const version = revision;
    button('prompt').disabled = true;
    el('#mc-message').textContent = '';
    el('#mc-fallback').hidden = true;
    note.textContent = '';
    try {
      const params = pasted() ? args : await checkedSessionArgs(args, () => ctx.current().sessionId, checkService);
      if (version !== revision || root.hidden) return;
      // list_test_stages reads the complete service session, including samples
      // cleared only in the browser. Scope the requested report to this page.
      const first = ctx.points()[0]?.t;
      const afterClear = stages() && first > 0 ? `。仅报告从 ${first} 秒开始的部分，忽略此前的采样` : '';
      const source = pasted() ? '以下采样数据' : '指定采集会话。若会话不匹配请停止，不要切换到其他记录' + afterClear;
      await copy(`请用本机 DPS-150P MCP 工具 ${tool.name} 分析${source}。报告结果、单位及采样缺口。\n` + pretty(params));
    } catch (e) {
      if (version === revision) note.textContent = e instanceof Error ? e.message : String(e);
    } finally {
      button('prompt').disabled = false;
    }
  }

  function run(action = 'run') {
    try {
      const args = parameters();
      const value = callTool(tool.name, args, ctx.current());
      if (action === 'args') void copy(pretty(args));
      else if (action === 'prompt') void copyPrompt(args);
      else {
        result = value;
        render();
      }
    } catch (err) {
      result = undefined;
      render(err instanceof Error ? err.message : String(err), true);
    }
  }

  function reset() {
    revision++;
    offset = 0;
    result = undefined;
    el('#mc-message').textContent = '';
    el('#mc-prompt-note').textContent = '';
    el('#mc-fallback').hidden = true;
    render();
  }

  function choose(next: typeof tool) {
    tool = next;
    raw = false;
    reset();
    for (const b of root.querySelectorAll<HTMLElement>('[data-tool]')) {
      b.setAttribute('aria-pressed', String(b.dataset.tool === tool.name));
    }
    el('#mc-name').textContent = tool.title;
    el('#mc-about').textContent = tool.description;
    el('#mc-origin').textContent = pasted() ? '粘贴数据' : ctx.source();
    el('#mc-paste').hidden = !pasted();
    el('#mc-range').hidden = pasted() || stages();
    el('#mc-per-page').hidden = !waveform();
    if (pasted()) return;
    if (ready) run();
    else render('请连接电源或从测试记录载入波形，也可选择「分析采样数据」粘贴 CSV。');
  }

  function update() {
    if (root.hidden) { visible = false; return; }
    const { points, source, sessionId } = ctx.current(), range = ctx.range();
    const first = points[0]?.t, last = points[points.length - 1]?.t;
    const hasData = points.length >= 2;
    const selection = range?.join(',') ?? '';
    const sourceKey = sessionId || source;
    const changed = previousSource !== sourceKey || previousSelection !== selection || ready !== hasData;
    const entering = !visible;
    if (entering && !button('refresh').disabled) void checkService();
    visible = true;
    ready = hasData;
    previousSource = sourceKey;
    previousSelection = selection;
    el('#mc-span').textContent = ready ? `可用 ${fmt(first)} – ${fmt(last)} 秒 · ${points.length} 点` : '等待采样';
    button('selection').disabled = !ready || !range;
    button('all').disabled = button('recent').disabled = !ready;
    if (!entering && !changed) {
      if (ready && follow !== 'fixed' && Number(to.value) !== last) {
        fill(follow === 'recent' ? Math.max(first, last - 60) : first, last);
        if (!pasted()) run();
      }
      return;
    }
    follow = range ? 'fixed' : 'all';
    if (range) fill(...range);
    else if (ready) fill(first, last);
    else from.value = to.value = '';
    // Keep pasted data/results on screen even if live sampling starts in the background.
    if (entering || !pasted()) choose(entering || selection ? tools[0] : tool);
  }

  root.addEventListener('input', e => {
    if (e.target === from || e.target === to || e.target === limit) follow = 'fixed';
    reset();
  });
  root.addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest('button');
    if (!b || b.disabled) return;
    const { tool: name, mc, stageIndex } = b.dataset;
    const entry = tools.find(t => t.name === name);
    if (entry) { choose(entry); return; }
    if (stageIndex !== undefined) {
      const s = (result?.stages as Stage[])[Number(stageIndex)];
      follow = 'fixed';
      fill(s.start_s, s.end_s);
      choose(tools[0]);
      return;
    }
    switch (mc) {
      case 'back': {
        const a = Number(from.value), z = Number(to.value), points = ctx.points();
        if (!pasted() && !stages() && ready && from.value && to.value && z > a) {
          const first = points[0].t, last = points[points.length - 1].t;
          if (a >= first && z <= last) ctx.select(a === first && z === last ? null : [a, z]);
        }
        ctx.open('analysis');
        break;
      }
      case 'records': ctx.open('records'); break;
      case 'run': case 'prompt': case 'args': run(mc); break;
      case 'copy': if (result) void copy(pretty(result)); break;
      case 'refresh': void checkService(); break;
      case 'endpoint': void copy(localHost + '/mcp'); break;
      case 'json': case 'summary': raw = mc === 'json'; render(); break;
      case 'example': data.value = example; reset(); break;
      case 'prev': case 'next':
        follow = 'fixed';
        offset = mc === 'next' ? Number(result?.next_offset) : Math.max(0, offset - Number(limit.value));
        run();
        break;
      case 'selection': case 'all': case 'recent': {
        const points = ctx.points(), first = points[0].t, last = points[points.length - 1].t;
        follow = mc === 'selection' ? 'fixed' : mc;
        if (mc === 'selection') fill(...ctx.range()!);
        else fill(mc === 'recent' ? Math.max(first, last - 60) : first, last);
        reset();
        run();
        break;
      }
    }
  });

  ctx.subscribe(update);
  update();
}
