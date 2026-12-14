import { setTimeout as delay } from 'node:timers/promises';
import { writeFile, mkdir } from 'node:fs/promises';
import { LocalSession } from './session';
import { summarize } from '../../src/power/stats';

const seconds = Number(process.argv[2] ?? 30);
if (!Number.isFinite(seconds) || seconds < 5 || seconds > 3600) throw Error('请指定 5 至 3600 秒');
const capture = new LocalSession();
const abort = new AbortController();
for (const signal of ['SIGTERM','SIGINT'] as const) process.once(signal, () => abort.abort());
try {
  await capture.start();
  const deadline = performance.now() + seconds * 1000;
  while (performance.now() < deadline && !abort.signal.aborted) {
    await delay(200);
    if (!capture.status().live && !capture.status().opening) break;
  }
} catch(e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await capture.stop();
}
const {points,source} = capture.snapshot();
if (points.length >= 2) {
  const {info,settings,status} = capture.read('',0).state!;
  const result = {source,info,settings,status, ...summarize(points)};
  await mkdir('.run',{recursive:true,mode:0o700});
  const stem = '.run/dps-'+Date.now();
  await writeFile(stem+'.json', JSON.stringify(result,null,2),{mode:0o600});
  await writeFile(stem+'.csv', ['time_s,voltage_v,current_ma,power_mw',...points.map(p=>[p.t,p.v,p.ma,p.v*p.ma].join(','))].join('\n'),{mode:0o600});
  console.log(stem, result);
} else {
  console.error('未收到足够的实测帧，不生成报告');
  process.exitCode = 1;
}
if (capture.status().error) process.exitCode = 1;
