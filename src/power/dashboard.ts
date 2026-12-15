import { $, q } from '../ui/dom';
import { fmtScaled } from '../ui/format';
import type { DeviceController } from '../device/controller';
import type { PowerContext } from './context';
import type { PowerSource } from './tools';
import { summarize, type PowerPoint } from './stats';
import { mountWindowEditor, windowLabel, windowRange, type PowerWindow } from './window';
import { MAX_CAPTURE_POINTS } from './rates';
import { mountAnalysis } from './analysis';
import { mountMcp } from './mcp';
import { exportPowerCsv, mountRecords, saveSelection } from './records';
import './dashboard.css';

export function initPower(device: DeviceController) {
  const listeners = new Set<()=>void>();
  let pendingRender: number | undefined;
  function notify() {
    window.clearTimeout(pendingRender);
    pendingRender = undefined;
    listeners.forEach(fn=>fn());
  }
  let points: PowerPoint[] = [];
  let label = '等待采样';
  let origin: number | undefined;
  let sessionId: string | undefined;
  let monitorCount = 0, clearedThrough = 0;
  let last = 0;
  let saved: PowerSource | null = null;
  let liveWindow: PowerWindow = 0, replayWindow: PowerWindow = 0;
  let range: [number,number] | null = null;
  // Snapshot the rendered window for CSV, saved records and MCP. New samples
  // can arrive between the last chart paint and the user's export action.
  // An unset view uses the dashboard preset. Null explicitly requests the full capture.
  let view: [number,number] | null | undefined;
  let mcpRange: [number,number] | null = null;
  const current = (): PowerSource => saved ?? {
    source: label, sessionId, points, live: device.isOpen() && points.length < MAX_CAPTURE_POINTS, updatedAt:last,
  };
  const choice = () => saved ? replayWindow : liveWindow;
  function selectedRange() {
    if (range) return range;
    // MCP edits a fixed pair. Anchor a rolling window once on entry so that
    // later samples cannot reset the active tool or overwrite its arguments.
    const bounds = () => view === undefined ? windowRange(current().points, choice()) : view;
    if (!$('#tab-mcp').hidden) return mcpRange ??= bounds();
    return bounds();
  }

  function open(tab:string) {
    if (location.hash === '#'+tab) show();
    else location.hash = tab;
  }
  function show() {
    const tabs = document.querySelectorAll<HTMLButtonElement>('#tabs button[data-tab]');
    const name = Array.from(tabs).find(b => b.dataset.tab === location.hash.slice(1))?.dataset.tab ?? 'meter';
    if (name !== 'mcp') mcpRange = null;
    for (const b of tabs) {
      const active = b.dataset.tab === name;
      b.classList.toggle('active',active);
      if (active) b.setAttribute('aria-current','page');
      else b.removeAttribute('aria-current');
    }
    for(const sec of document.querySelectorAll<HTMLElement>('section.tabpage')) sec.hidden = sec.id !== 'tab-'+name;
    notify();
  }
  const ctx: PowerContext = {
    current, open, points:()=>current().points, source:()=>current().source,
    isReplay: () => saved !== null,
    clearCapture() {
      if (saved) return ctx.resume();
      // Drop only the analysis buffer. The serial port, recorder and local
      // service keep running. Exclude any remaining pages of known history.
      if (sessionId) reset(label, sessionId, monitorCount);
      else reset(device.isOpen() ? liveLabel() : '等待采样');
    },
    subscribe(fn) { listeners.add(fn); return ()=>listeners.delete(fn); },
    range: selectedRange,
    window: () => range ? null : choice(),
    clearSelection() { range = mcpRange = null; },
    setView(bounds) { view = bounds; },
    setWindow(next) {
      if (saved) replayWindow = next;
      else liveWindow = next;
      view = undefined;
      range = mcpRange = null;
      notify();
    },
    select(next) {
      if (mcpRange) {
        const rows = current().points;
        const [a, b] = next ?? [rows[0]?.t, rows.at(-1)?.t];
        if (a === mcpRange[0] && b === mcpRange[1]) return;
      }
      if (!next) return ctx.setWindow(0);
      range = next;
      notify();
    },
    load(rows,name,selection=null) {
      saved = {points:rows, source:'回放 · '+name, live:false, updatedAt:0};
      replayWindow = 0;
      view = undefined;
      mcpRange = null;
      range = selection;
      open('analysis');
    },
    resume() { saved=null; view=undefined; range=mcpRange=null; open('analysis'); },
    save:()=>saveSelection(current().points,selectedRange(),current().source),
    exportCsv:()=>exportPowerCsv(current().points,selectedRange(),current().source),
  };
  const strip = $('#power-strip');
  strip.innerHTML = `<div class="ps-caption"><strong>功耗统计</strong><span id="ps-status"></span></div>
    <div class="ps-group"><span>平均功率</span><strong id="ps-power"></strong></div>
    <div class="ps-group"><span>平均电流</span><strong id="ps-current"></strong></div>
    <div class="ps-group"><span>累计能量</span><strong id="ps-energy"></strong></div>
    <div class="ps-actions"><select id="ps-window" aria-label="功耗统计窗口"><option value="0">本次全程</option>
      ${[10, 60, 300, 600].map(sec => `<option value="${sec}">${windowLabel(sec)}</option>`).join('')}
      <option value="custom">自定义</option></select><button id="ps-analysis">功耗分析</button><button id="ps-edit" hidden>编辑时长</button></div>
    <form class="pw-editor" hidden></form>`;
  const select = $('#ps-window') as HTMLSelectElement;
  const custom = q('option[value=custom]', select);
  const editor = q('.pw-editor', strip) as HTMLFormElement;
  function applyLive(next: PowerWindow) {
    editor.hidden = true;
    saved = null;
    ctx.setWindow(next);
  }
  const edit = mountWindowEditor(editor, applyLive, render);
  function render() {
    if ($('#tab-meter').hidden) { editor.hidden = true; return; }
    if (editor.hidden) {
      const customActive = typeof liveWindow === 'object';
      const value = customActive ? 'custom' : String(liveWindow);
      const title = customActive ? windowLabel(liveWindow) : '自定义';
      if (custom.textContent !== title) custom.textContent = title;
      if (select.value !== value) select.value = value;
      $('#ps-edit').hidden = !customActive;
    }
    const r = windowRange(points, liveWindow);
    const stats = points.length>1 ? summarize(points,r?.[0],r?.[1]) : undefined;
    const state = points.length >= MAX_CAPTURE_POINTS ? '已达上限' : device.isOpen()?device.readOnly?'本机只读':'采集中':points.length?'采集已停止':'等待连接';
    $('#ps-status').textContent = state + (stats ? ' · '+stats.duration_s.toFixed(stats.duration_s < 1 ? 3 : 1)+' s · '+stats.sample_count+' 点' : '');
    $('#ps-power').textContent = stats ? fmtScaled(stats.average_power_mw,'mW',2).join(' ') : '— mW';
    $('#ps-current').textContent = stats ? fmtScaled(stats.average_current_ma,'mA',2).join(' ') : '— mA';
    $('#ps-energy').textContent = stats ? fmtScaled(stats.energy_mwh,'mWh',4).join(' ') : '— mWh';
    if (stats && stats.peak_current_ma < 0.01) $('#ps-status').textContent += ' · 接近零，可能含底噪';
  }
  select.onchange = () => {
    if (select.value === 'custom') edit(liveWindow);
    else applyLive(Number(select.value));
  };
  $('#ps-edit').onclick = () => edit(liveWindow);
  $('#ps-analysis').onclick = ctx.resume;
  ctx.subscribe(render);

  const replay = document.createElement('div');
  replay.className = 'power-replay';
  replay.innerHTML = '<span></span><button>返回本次采样</button>';
  $('#tabs').after(replay);
  q('button',replay).onclick = ctx.resume;
  ctx.subscribe(()=>{
    replay.hidden = !saved || !['#mcp','#analysis','#records'].includes(location.hash);
    if (saved) q('span',replay).textContent = saved.source;
  });
  mountAnalysis($('#tab-analysis'),ctx);
  mountRecords($('#tab-records'),ctx);
  mountMcp($('#tab-mcp'),ctx);
  $('#tabs').addEventListener('click',e=>{
    const button=(e.target as HTMLElement).closest<HTMLButtonElement>('button[data-tab]');
    if (button && !button.disabled) open(button.dataset.tab!);
  });
  window.addEventListener('hashchange',show);
  show();

  function liveLabel() { return '实时采集 · ' + new Date().toLocaleTimeString(); }
  function reset(source:string, id?:string, skipHistory = 0) {
    sessionId = id;
    monitorCount = clearedThrough = skipHistory;
    origin = undefined;
    label = source;
    points = [];
    last = 0;
    view = undefined;
    range = mcpRange = null;
    saved = null;
    notify();
  }
  let connected = false;
  let directSession = 0;
  device.on('state',s=>{
    const fresh = s.connected && !device.readOnly && directSession !== device.sessionNumber;
    if (connected === s.connected && !fresh) return;
    connected = s.connected;
    if (fresh) {
      directSession = device.sessionNumber;
      reset(liveLabel());
    } else {
      if (!connected) label = label.replace('实时采集','采集已停止');
      else if (!device.readOnly) label = label.replace('采集已停止','实时采集');
      notify();
    }
  });
  device.on('measurement',s=>{
    if (device.readOnly || points.length >= MAX_CAPTURE_POINTS) return;
    const now = s.telemetry.ts;
    origin ??= now;
    const t = (now-origin)/1000;
    points.push({t,v:s.telemetry.outputVoltage!,ma:s.telemetry.outputCurrent!*1000});
    last = now;
    // Store every C3 immediately. Only the expensive views of the full series are batched.
    if (points.length <= 2 || points.length === MAX_CAPTURE_POINTS) notify();
    else pendingRender ??= window.setTimeout(notify, 250);
  });
  return {
    reset,
    append(chunk:PowerPoint[], timestamp:number, start:number, count:number) {
      monitorCount = count;
      // Keep the service time axis so MCP and CSV refer to the same samples.
      const skip = clearedThrough - start;
      if (skip >= chunk.length) return;
      points.push(...(skip > 0 ? chunk.slice(skip) : chunk));
      last = timestamp;
      notify();
    },
  };
}
