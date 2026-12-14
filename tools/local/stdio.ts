import { stdioMcp } from './mcp';
import type { PowerSource } from '../../src/power/tools';
import type { PowerPoint } from '../../src/power/stats';

// Mirror the shared local session. A second client must never open the serial port.
let id = '';
let points: PowerPoint[] = [];
let source:PowerSource | undefined;
async function update() {
  try {
    const url = new URL('http://127.0.0.1:4188/api/read');
    url.searchParams.set('id',id);
    url.searchParams.set('offset',String(points.length));
    const res = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(2500)});
    if (!res.ok) throw Error('服务不可用');
    const page = await res.json();
    if (id !== page.id || page.start===0) { points = []; id=page.id; }
    points.push(...page.points);
    if (points.length<page.count) {source=undefined;return 0;}
    source={sessionId:id,source:page.source,live:page.live,points,updatedAt:page.updatedAt};
  } catch { source=undefined; }
  return 500;
}
async function poll() {
  const delay = await update();
  setTimeout(poll,delay).unref();
}
await poll();
await stdioMcp(()=>{
  if (!source) throw Error('请启动 npm run console 并等待同步完成');
  return source;
});
