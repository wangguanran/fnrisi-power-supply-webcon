import { createServer } from 'node:http';
import { stat, readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAPTURE_RATES } from '../../src/power/rates';
import { LocalSession } from './session';
import { serveMcp } from './mcp';

const port = 4188;
const host = '127.0.0.1';
const base = `http://${host}:${port}`;
const root = fileURLToPath(new URL('../../dist/', import.meta.url));
const types: Record<string,string> = {
  '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.svg':'image/svg+xml',
  '.png':'image/png', '.woff2':'font/woff2', '.ico':'image/x-icon', '.json':'application/json'
};
const session = new LocalSession();
let seen = 0;
const app = createServer(async(req,res) => {
  const reply = (code:number, data:unknown) => {
    if (!res.headersSent) res.writeHead(code, {'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(data));
  };
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Cross-Origin-Resource-Policy','same-origin');
  const origin = req.headers.origin;
  if (req.headers.host !== host+':'+port || (origin && origin !== base) || req.headers['sec-fetch-site'] === 'cross-site') {
    reply(403,{error:'仅允许本机同源请求'}); return;
  }
  try {
    const url = new URL(req.url ?? '/', base);
    const {pathname} = url;
    if (pathname === '/mcp') {
      await serveMcp(req,res,()=>session.snapshot()); return;
    }
    if (pathname === '/api/connect' || pathname === '/api/disconnect') {
      if (req.method !== 'POST' || origin !== base || req.headers['x-dps-monitor'] !== '1') {
        reply(403,{error:'请通过本机控制台操作'});return;
      }
      if (pathname === '/api/connect') {
        const value = req.headers['x-dps-rate-hz'] ?? '0';
        const rate = CAPTURE_RATES.find(hz => String(hz) === value);
        if (rate === undefined) { reply(400, { error: '不支持的采样频率' }); return; }
        await session.start(rate);
        seen = Date.now();
      } else await session.stop(String(req.headers['x-dps-session'] ?? ''));
      reply(200, session.status()); return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { reply(405,{error:'方法不支持'});return; }
    if (pathname === '/api/status') { reply(200,session.status());return; }
    if (pathname === '/api/read') {
      const offset = Number(url.searchParams.get('offset') ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) { reply(400,{error:'无效的采样偏移'});return; }
      if (req.headers['x-dps-monitor'] === '1') seen = Date.now();
      reply(200,session.read(url.searchParams.get('id') ?? '',offset));return;
    }
    const file = resolve(root,pathname==='/'?'index.html':'.'+decodeURIComponent(pathname));
    const type = types[extname(file)];
    if (!type || !file.startsWith(resolve(root)+sep) || !(await stat(file).catch(()=>null))?.isFile()) {
      reply(404,{error:'未找到资源'}); return;
    }
    res.writeHead(200,{'Content-Type':type}).end(req.method === 'HEAD'?undefined:await readFile(file));
  } catch (e) {
    reply(409,{error:e instanceof Error ? e.message : '请求失败'});
  }
});

const lease = setInterval(()=>{
  // Closing the dashboard must not leave the power supply's front panel locked.
  if (session.status().live && Date.now()-seen>90000) void session.stop();
},5000);
async function shutdown() {
  clearInterval(lease);
  app.close();
  await session.stop();
  app.closeAllConnections();
}
process.once('SIGINT',shutdown);
process.once('SIGTERM',shutdown);
app.listen(port,host,()=>console.log('DPS-150P  '+base+'  ·  MCP  '+base+'/mcp'));
