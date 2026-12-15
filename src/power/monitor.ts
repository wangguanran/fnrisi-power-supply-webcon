import type { DeviceController } from '../device/controller';
import type { DeviceState } from '../protocol/types';
import type { CaptureRate } from './rates';
import type { PowerPoint } from './stats';
import type { initPower } from './dashboard';

interface Page {
  rateHz: CaptureRate; receivedHz: number | null;
  id:string; pendingId?:string; opening:boolean; live:boolean; error:string; state?:DeviceState;
  start:number; lastTime?:number; count:number; points:PowerPoint[]; updatedAt:number; source:string;
}

async function request(path:string, post=false, id='', rateHz: CaptureRate = 0):Promise<Page> {
  const response = await fetch('/api/'+path,{
    method:post?'POST':'GET',headers:{'X-DPS-Monitor':'1','X-DPS-Session':id,
      ...(rateHz ? {'X-DPS-Rate-Hz':String(rateHz)} : {})},
    cache:'no-store',signal:AbortSignal.timeout(8000),redirect:'error',
  });
  if (!response.headers.get('content-type')?.includes('application/json')) throw Error('请使用本机控制台启动采集');
  const data = await response.json();
  if (!response.ok) throw Error(data.error || '采集服务异常');
  return data;
}

export function localMonitor(device:DeviceController, power:ReturnType<typeof initPower>, finish:(error:string)=>void,
  showRate?: (rateHz: CaptureRate, receivedHz: number | null, live: boolean) => void) {
  let epochMs: number | undefined;
  let generation=0;
  let timer:number|undefined;
  let id='', offset=0, initial=true, owner=false, active=false;

  // Backfill the power buffer in batches, without replaying historical samples
  // through the live chart, the meters or a newly started recording.
  async function sync(token:number, closing=false) {
    let more:boolean;
    do {
      const data=await request('read?id='+encodeURIComponent(id)+'&offset='+offset);
      if (token!==generation) return false;
      if (data.opening) {
        if (data.pendingId!==id) throw Error('采集会话已切换');
        showRate?.(data.rateHz, null, true);
        return true;
      }
      if (!id || data.id!==id || data.start!==offset) throw Error(data.error || '采集会话已切换，请重新连接');
      if (initial && offset===0) power.reset(data.source,id);
      const history=initial;
      offset+=data.points.length;
      more=offset<data.count;
      if (more && !data.points.length) throw Error('采样同步未取得进展');
      if (data.state && (data.live || device.readOnly)) {
        const frames = history ? (more ? [] : data.points.slice(-1)) : data.points;
        for (const point of frames) {
          // Keep one time origin across pages. Rounding each batch to wall time can reorder 1 ms samples.
          epochMs ??= data.updatedAt - (data.lastTime ?? data.points.at(-1)!.t) * 1000;
          const ms = epochMs + point.t * 1000;
          device.monitor({...data.state,connected:true,telemetry:{
            ...data.state.telemetry,ts:ms, outputVoltage:point.v, outputCurrent:point.ma/1000,
            outputPower:point.v*point.ma/1000,
          }},true,Boolean(data.rateHz));
        }
        if (!more) device.monitor({...data.state,connected:true},false);
      }
      if (data.points.length) power.append(data.points,data.updatedAt,data.start,data.count);
      if (!more) {
        showRate?.(data.rateHz, data.receivedHz, data.live && !closing);
        initial=false;
        if (!data.live && !closing && active) throw Error(data.error || '本机采集已结束');
        return data.live;
      }
    } while (more);
    return false;
  }

  async function poll(token:number) {
    try {
      if (await sync(token) && token===generation) timer=window.setTimeout(()=>void poll(token),400);
    } catch (e) {
      if (generation!==token) return;
      active=false;
      await device.disconnect('monitor-ended');
      finish(e instanceof Error?e.message:String(e));
    }
  }

  async function stop(endShared=false) {
    const token=++generation;
    clearTimeout(timer);
    if (!active) return;
    active=false;
    if (owner || endShared) {
      const status=await request('disconnect',true,id);
      if (status.id!==id) return; // Cancelled before the first validated snapshot.
    }
    await sync(token,true);
  }

  // Restoring an existing session on page load never opens the serial device.
  async function connect(restoreOnly=false, rateHz: CaptureRate = 0) {
    const token=++generation;
    const status=await request('status');
    if (token!==generation) return false;
    const attached=status.live || status.opening;
    if (restoreOnly && !attached && !status.count) return false;
    const starting=!restoreOnly && !attached;
    const current=starting ? await request('connect',true,'',rateHz) : status;
    const session=current.pendingId || current.id;
    // A script can cancel while the service is still opening the port.
    if (token!==generation) {
      if (starting && session) await request('disconnect',true,session);
      return false;
    }
    owner=starting;
    id=session;
    offset=0;
    epochMs=undefined;
    initial=true;
    active=owner || attached;
    try {
      const running=await sync(token,!active);
      if (token!==generation) return false;
      if (running) timer=window.setTimeout(()=>void poll(token),400);
      active=running;
      return running;
    } catch (err) {
      if (token!==generation) return false;
      if (owner && active) await stop().catch(()=>undefined);
      active=false;
      throw err;
    }
  }
  return {connect,stop,get observer(){return active && !owner;}};
}
