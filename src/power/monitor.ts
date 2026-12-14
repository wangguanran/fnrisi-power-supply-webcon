import type { DeviceController } from '../device/controller';
import type { DeviceState } from '../protocol/types';
import type { PowerPoint } from './stats';
import type { initPower } from './dashboard';

interface Page {
  id:string; opening:boolean; live:boolean; error:string; state?:DeviceState;
  start:number; lastTime?:number; count:number; points:PowerPoint[]; updatedAt:number; source:string;
}

async function request(path:string, post=false):Promise<Page> {
  const response = await fetch('/api/'+path,{
    method:post?'POST':'GET',headers:{'X-DPS-Monitor':'1'},
    cache:'no-store',signal:AbortSignal.timeout(8000),redirect:'error',
  });
  if (!response.headers.get('content-type')?.includes('application/json')) throw Error('请使用本机控制台启动采集');
  const data = await response.json();
  if (!response.ok) throw Error(data.error || '采集服务异常');
  return data;
}

export function localMonitor(device:DeviceController, power:ReturnType<typeof initPower>, finish:(error:string)=>void) {
  let generation=0;
  let timer:number|undefined;
  let active=false;
  async function stop() {
    generation++;
    clearTimeout(timer);
    if (!active) return;
    active=false;
    await request('disconnect',true);
  }
  async function connect() {
    const session = ++generation;
    let id='', offset=0;
    const status=await request('status');
    const owns = !status.live && !status.opening;
    if (owns) await request('connect',true);
    active=true;
    async function poll() {
      const data=await request('read?id='+encodeURIComponent(id)+'&offset='+offset);
      if (generation!==session) return;
      if (!data.opening) {
        if (data.state && data.id && (id===data.id || data.live)) {
          if (data.id!==id) {
            id=data.id;
            power.reset(data.source);
          }
          // Use actual sample times, never HTTP response times.
          // On reattach, the dashboard receives the complete history. Only feed the
          // live chart the current page tail, not thousands of old status events.
          const tail = data.start===0 ? 500 : data.points.length;
          for (const point of data.points.slice(-tail)) {
            const ms = data.updatedAt - ((data.lastTime ?? data.points.at(-1)?.t ?? point.t)-point.t)*1000;
            device.monitor({...data.state,connected:true,telemetry:{
              ...data.state.telemetry,ts:ms, outputVoltage:point.v, outputCurrent:point.ma/1000,
              outputPower:point.v*point.ma/1000,
            }},true);
          }
          device.monitor({...data.state,connected:true},false);
          if (data.points.length) power.append(data.points,data.updatedAt);
          offset = data.start+data.points.length;
        }
        if (!data.live) throw Error(data.error || '本机采集已结束');
      }
      timer=window.setTimeout(()=>void poll().catch(fail),!data.opening&&offset<data.count?0:400);
    }
    async function fail(e:unknown) {
      if (generation!==session) return;
      active=false;
      await device.disconnect('monitor-ended');
      finish(e instanceof Error?e.message:String(e));
    }
    try { await poll(); }
    catch (e) {
      if (!owns) active=false;
      throw e;
    }
  }
  return {connect,stop};
}
