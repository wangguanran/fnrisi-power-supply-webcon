import type { PowerPoint } from './stats';

const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const headers = [/^(时间|time)s$/, /^(电压|voltage)v$/, /^(电流|current)ma$/];
// TelemetryChart.exportCsv and record.csvOf use ISO UTC time and amperes.
// Require a known header before scaling current or skipping the input voltage.
const legacyHeaders = [
  'time,vout,iout,pout,vin,temp',
  'time,vin,vout,iout,pout,temp,ah,wh,out,prot,mode',
];

/** Preserve sub-ms samples without changing the original whole-ms UTC format. */
export function csvTimestamp(timestamp: number): string {
  const ms = Math.floor(timestamp);
  const ns = Math.round((timestamp - ms) * 1e6);
  if (ns === 1e6) return new Date(ms + 1).toISOString();
  const iso = new Date(ms).toISOString();
  return ns ? iso.slice(0, -1) + String(ns).padStart(6, '0') + 'Z' : iso;
}

/** Import synchronized voltage and current. Always recompute power from V × mA. */
export function parseCsv(input: string): PowerPoint[] {
  const points: PowerPoint[] = [];
  let first = true;
  let legacyWidth = 0, voltageIndex = 1;
  let origin: { ms: number; ns: number } | undefined;
  for (const [index, line] of input.split(/\r\n|\r|\n/).entries()) {
    if (!line.trim()) continue;
    const cells = line.split(/[,，;\t]/).map(s => s.trim().replace(/^"(.*)"$/, '$1').trim());
    if (first && /^(时间|time)/i.test(cells[0])) {
      const names = cells.map(s => s.toLowerCase());
      if (legacyHeaders.includes(names.join(','))) {
        legacyWidth = names.length;
        voltageIndex = names.indexOf('vout');
      } else if (!headers.every((re, i) => re.test(names[i]?.replace(/[\s_()（）[\]]/g, '')))) {
        throw new Error('请使用原版仪表曲线或记录导出的 CSV，或核对前三列的顺序和单位，应为时间 (s)、电压 (V)、电流 (mA)');
      }
      first = false;
      continue;
    }
    first = false;
    let t = Number(cells[0]);
    if (legacyWidth) {
      if (cells.length !== legacyWidth) throw new Error(`第 ${index + 1} 行的列数与原版导出表头不符`);
      const extra = /^(.+\.\d{3})(\d{3,6})Z$/.exec(cells[0]);
      const iso = extra ? extra[1] + 'Z' : cells[0];
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms) || new Date(ms).toISOString() !== iso) {
        throw new Error(`第 ${index + 1} 行不是有效的 ISO UTC 采样时间`);
      }
      // Subtract epoch milliseconds before scaling, avoiding loss of precision.
      const ns = extra ? Number(extra[2].padEnd(6, '0')) : 0;
      origin ??= { ms, ns };
      t = ((ms - origin.ms) * 1e6 + ns - origin.ns) / 1e9;
    }
    const v = Number(cells[voltageIndex]);
    const ma = Number(cells[voltageIndex + 1]) * (legacyWidth ? 1000 : 1);
    if ((!legacyWidth && !decimal.test(cells[0])) || !decimal.test(cells[voltageIndex])
      || !decimal.test(cells[voltageIndex + 1]) || ![t, v, ma, v * ma].every(n => Number.isFinite(n) && n >= 0)) {
      throw new Error(`第 ${index + 1} 行应为时间、电压、电流三个非负有限数值`);
    }
    const prev = points.at(-1);
    if (legacyWidth && prev?.t === t) {
      // Several device pushes can share a millisecond in legacy sessions.
      points[points.length - 1] = { t, v, ma };
      continue;
    }
    if (prev && t <= prev.t) throw new Error(`第 ${index + 1} 行的时间应晚于上一个采样点`);
    points.push({ t, v, ma });
  }
  if (points.length < 2) throw new Error('请至少提供两个时间不同的采样点');
  return points;
}
