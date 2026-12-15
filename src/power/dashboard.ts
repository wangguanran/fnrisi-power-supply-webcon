import { $, q } from '../ui/dom';
import { fmtScaled } from '../ui/format';
import type { DeviceController } from '../device/controller';
import type { PowerContext } from './context';
import type { PowerSource } from './tools';
import { summarize, type PowerPoint } from './stats';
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
  let last = 0;
  let saved: PowerSource | null = null;
  let range: [number,number] | null = null;
  const current = (): PowerSource => saved ?? {
    source: label, sessionId, points, live: device.isOpen() && points.length<200000, updatedAt:last,
  };

  function open(tab:string) {
    if (location.hash === '#'+tab) show();
    else location.hash = tab;
  }
  function show() {
    const tabs = document.querySelectorAll<HTMLButtonElement>('#tabs button[data-tab]');
    const name = Array.from(tabs).find(b => b.dataset.tab === location.hash.slice(1))?.dataset.tab ?? 'meter';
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
    subscribe(fn) { listeners.add(fn); return ()=>listeners.delete(fn); },
    range:()=>range,
    select(next) { range = next; notify(); },
    load(rows,name,selection=null) {
      saved = {points:rows, source:'回放 · '+name, live:false, updatedAt:0};
      range = selection;
      open('analysis');
    },
    resume() { saved=null; range=null; open('analysis'); },
    save:()=>saveSelection(current().points,range,current().source),
    exportCsv:()=>exportPowerCsv(current().points,range,current().source),
  };
  const strip = $('#power-strip');
  strip.innerHTML = `<div class="ps-caption"><strong>功耗统计</strong><span id="ps-status"></span></div>
    <div class="ps-group"><span>平均功率</span><strong id="ps-power"></strong></div>
    <div class="ps-group"><span>平均电流</span><strong id="ps-current"></strong></div>
    <div class="ps-group"><span>累计能量</span><strong id="ps-energy"></strong></div>
    <div class="ps-actions"><select aria-label="功耗统计窗口"><option value="0">本次全程</option><option value="10">最近 10 秒</option><option value="60">最近 1 分钟</option><option value="300">最近 5 分钟</option></select><button>功耗分析</button></div>`;
  const select = q('select',strip) as HTMLSelectElement;
  function windowRange():[number,number]|null {
    if (!Number(select.value) || points.length < 2) return null;
    const end = points[points.length-1].t;
    return [Math.max(points[0].t,end-Number(select.value)),end];
  }
  function render() {
    if ($('#tab-meter').hidden) return;
    const r = windowRange();
    const stats = points.length>1 ? summarize(points,r?.[0],r?.[1]) : undefined;
    const state = points.length>=200000?'已达上限':device.isOpen()?device.readOnly?'本机只读':'采集中':points.length?'采集已停止':'等待连接';
    $('#ps-status').textContent = state + (stats ? ' · '+stats.duration_s.toFixed(1)+' s · '+stats.sample_count+' 点' : '');
    $('#ps-power').textContent = stats ? fmtScaled(stats.average_power_mw,'mW',2).join(' ') : '— mW';
    $('#ps-current').textContent = stats ? fmtScaled(stats.average_current_ma,'mA',2).join(' ') : '— mA';
    $('#ps-energy').textContent = stats ? fmtScaled(stats.energy_mwh,'mWh',4).join(' ') : '— mWh';
    if (stats && stats.peak_current_ma < 0.01) $('#ps-status').textContent += ' · 接近零，可能含底噪';
  }
  select.onchange = render;
  q('button',strip).onclick = () => {
    saved = null;
    range = windowRange();
    open('analysis');
  };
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

  function reset(source:string, id?:string) {
    sessionId = id;
    origin = undefined;
    label = source;
    points = [];
    last = 0;
    range = null;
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
      reset('实时采集 · '+new Date().toLocaleTimeString());
    } else {
      if (!connected) label = label.replace('实时采集','采集已停止');
      else if (!device.readOnly) label = label.replace('采集已停止','实时采集');
      notify();
    }
  });
  device.on('measurement',s=>{
    if (device.readOnly || points.length>=200000) return;
    const now = s.telemetry.ts;
    origin ??= now;
    const t = (now-origin)/1000;
    points.push({t,v:s.telemetry.outputVoltage!,ma:s.telemetry.outputCurrent!*1000});
    last = now;
    // Store every C3 immediately. Only the expensive views of the full series are batched.
    if (points.length <= 2 || points.length === 200000) notify();
    else pendingRender ??= window.setTimeout(notify, 250);
  });
  return {
    reset,
    append(chunk:PowerPoint[],timestamp:number) {
      points.push(...chunk);
      last = timestamp;
      notify();
    },
  };
}
