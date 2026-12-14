import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir,writeFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { PowerPoint } from '../../src/power/stats';

const origin='http://127.0.0.1:4188';
async function api(route:string,command=false,sessionId="") {
  const result = await fetch(origin+'/api/'+route,{
    method:command?'POST':'GET', headers:{Origin:origin,'X-DPS-Monitor':'1','X-DPS-Session':sessionId},redirect:'error',signal:AbortSignal.timeout(10000),
  });
  const data = await result.json();
  if (!result.ok) throw Error(data.error);
  return data;
}
function content(result:{[k:string]:unknown}) {
  const data=result.structuredContent;
  assert.ok(data && typeof data==='object' && !Array.isArray(data));
  return data as Record<string,unknown>;
}
const hardware = process.argv.includes('--hardware');
const samples = [[0,10],[1,20],[4,40]].map(([time_s,current_ma])=>({time_s,voltage_v:4,current_ma}));
const client = new Client({name:'dps-local-verify',version:'1.0'});
const pipe = new Client({name:'dps-stdio-verify',version:'1.0'});
let owned = '';
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(origin+'/mcp')));
  await pipe.connect(new StdioClientTransport({command:process.execPath,args:['--import','tsx','tools/local/stdio.ts']}));
  for(const c of [client,pipe]) {
    const {tools} = await c.listTools();
    assert.deepEqual(tools.map(t=>t.name),['get_power_summary','list_test_stages','get_waveform','analyze_samples']);
    assert(tools.every(t=>t.annotations?.readOnlyHint));
    const result = await c.callTool({name:'analyze_samples',arguments:{samples}});
    assert.equal(content(result).average_power_mw,105);
    const rejected=await c.callTool({name:'analyze_samples',arguments:{samples:[samples[0],samples[0]]}});
    assert.equal(rejected.isError,true);
  }
  console.log('PASS HTTP + stdio · 4 tools · 105 mW fixture · invalid timestamp rejected');
  const state = await api('status');
  if (!state.live && !state.count) {
    const empty = await client.callTool({name:'get_power_summary',arguments:{}});
    assert.equal(empty.isError,true);
    console.log('PASS empty session does not return simulated samples');
  }
  const rejected = await fetch(origin+'/api/connect',{method:'POST',headers:{Origin:'https://untrusted.invalid','X-DPS-Monitor':'1'}});
  assert.equal(rejected.status,403);
  console.log('PASS cross-origin connection rejected');
  if (hardware) {
    // Never disconnect a session started by the user.
    if (!state.live && !state.opening) { const started=await api('connect',true); owned=started.pendingId || started.id; }
    for(let n=0;n<75;n++) {
      const data=await api('status');
      if (data.error) throw Error(data.error);
      if (data.live && data.count>=20) break;
      await delay(500);
    }
    const status=await api('status');
    assert.ok(status.live && status.count>=20,'没有收到足够的实测点');
    const read=await api('read?id='+status.id+'&offset='+Math.max(0,status.count-40));
    const rows: PowerPoint[]=read.points;
    assert.ok(read.id===status.id && rows.length>=20);
    const args={session_id:status.id,start_s:rows[0].t,end_s:rows[rows.length-1].t};
    const summary=await client.callTool({name:'get_power_summary',arguments:args});
    const wave=await client.callTool({name:'get_waveform',arguments:args});
    const stages=await client.callTool({name:'list_test_stages',arguments:{}});
    assert.ok(!stages.isError&&!wave.isError&&!summary.isError);
    assert.equal(content(wave).sample_count,rows.length);
    assert.equal(content(summary).live,true);
    const measured=content(summary);
    const integral=rows.slice(1).reduce((s,b,i)=>s+(b.t-rows[i].t)*(b.v*b.ma+rows[i].v*rows[i].ma)/2,0);
    assert.ok(Math.abs(Number(measured.average_power_mw)-integral/(args.end_s-args.start_s)) < 1e-6);
    await delay(1100);
    const mirrored=await pipe.callTool({name:'get_power_summary',arguments:args});
    assert.equal(content(mirrored).average_power_mw,measured.average_power_mw);
    const {info,settings,status:output}=read.state;
    const stem='.run/measured-'+Date.now();
    await mkdir('.run',{recursive:true,mode:0o700});
    await writeFile(stem+'.json',JSON.stringify({info,settings,output,measured},null,2),{mode:0o600});
    await writeFile(stem+'.csv',['time_s,voltage_v,current_ma,power_mw',...rows.map(p=>[p.t,p.v,p.ma,p.v*p.ma].join(','))].join('\n'),{mode:0o600});
    console.log('PASS USB readings, raw data, HTTP and stdio MCP agree',stem,{info,settings,output,measured});
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode=1;
} finally {
  if (owned) await api('disconnect',true,owned);
  await Promise.all([client.close(),pipe.close()]);
}
