import { describe, expect, it } from 'vitest';
import { csvTimestamp, parseCsv } from './csv';
import { summarize } from './stats';
import { toCsv } from '../storage/export';

describe('measurement CSV', () => {
  it('round trips the console export and ignores supplied power', () => {
    const csv = toCsv(['时间(s)', '电压(V)', '电流(mA)', '功率(mW)'], [[0, 4, 10, 8], [1, 4, 20, 7], [4, 4, 40, 6]]);
    expect(summarize(parseCsv(csv)).average_power_mw).toBe(105);
  });

  it('accepts paste from a spreadsheet and headerless rows', () => {
    const values = [{ t: 0, v: 4.2, ma: 0 }, { t: 0.5, v: 4, ma: 25 }];
    expect(parseCsv('\n"time_s"\tvoltage_v\tcurrent_ma\r\n0\t4.20\t0\r\n0.5\t4\t25')).toEqual(values);
    expect(parseCsv('0,4.2,0\n.5,4,2.5e1')).toEqual(values);
  });

  it.each(['time_ms,voltage_v,current_ma', '时间(s),电压(V),电流(A)', 'time_s,current_ma,voltage_v'])(
    'rejects unsupported units or order: %s', header => {
      expect(() => parseCsv(header + '\n0,4.2,1\n1,4,2')).toThrow(/单位/);
    },
  );

  it.each(['0,4,1', '1,,2', '1,NaN,2', '1,4,-1', '1,4,1e309', '1,4,0x10', '\t1\t4\t2'])(
    'rejects invalid or duplicate samples: %s', line => {
      expect(() => parseCsv('0,4,1\n' + line)).toThrow(/第 2 行/);
    },
  );

  it('does not impose the MCP request size limit on record imports', () => {
    expect(parseCsv(Array.from({ length: 2001 }, (_, i) => i + ',4,10').join('\n'))).toHaveLength(2001);
    expect(() => parseCsv('0,4,10\n')).toThrow(/至少/);
  });
});

describe('upstream chart and record CSV', () => {
  const chart = ['time', 'vout', 'iout', 'pout', 'vin', 'temp'];
  const record = ['time', 'vin', 'vout', 'iout', 'pout', 'temp', 'ah', 'wh', 'out', 'prot', 'mode'];
  const iso = (ms: number) => new Date(Date.UTC(2026, 11, 14, 23, 59, 59, 750 + ms)).toISOString();

  it('round trips every chart and recording measurement spaced 0.001 ms apart', () => {
    const base = Date.parse(iso(0));
    expect(csvTimestamp(base)).toBe(iso(0));
    const times = Array.from({ length: 1001 }, (_, i) => base + i / 1000);
    for (const header of [chart, record]) {
      const rows = parseCsv(toCsv(header, times.map(ms => header === chart
        ? [csvTimestamp(ms), 4, .01, 0, 12, 20]
        : [csvTimestamp(ms), 12, 4, .01, 0, 20, 0, 0, 1, 0, 1])));
      expect(rows.map(p => base + p.t * 1000)).toEqual(times);
    }
  });

  it('subtracts fractional UTC epochs across midnight before converting to seconds', () => {
    const csv = toCsv(chart, [
      ['2026-12-14T23:59:59.999999Z', 4, .01, 0, 12, 20],
      ['2026-12-15T00:00:00.000Z', 4, .01, 0, 12, 20],
      ['2026-12-15T00:00:00.000000001Z', 4, .01, 0, 12, 20],
    ]);
    expect(parseCsv(csv).map(p => p.t)).toEqual([0, .000001, .000001001]);
  });

  it('converts UTC to relative seconds across midnight and A to mA, ignoring reported watts', () => {
    const csv = toCsv(chart, [
      [iso(0), 4, 0.01, 9, 12, 20],
      [iso(500), 4, 0.02, 9, undefined, undefined],
      [iso(2000), 4, 0.04, 9, 12, 20],
    ]);
    const rows = parseCsv(csv);
    expect(rows).toEqual([{ t: 0, v: 4, ma: 10 }, { t: .5, v: 4, ma: 20 }, { t: 2, v: 4, ma: 40 }]);
    expect(summarize(rows).average_power_mw).toBe(105);
  });

  it('reads vout instead of vin and retains the last complete measurement per millisecond', () => {
    const samples = [[0, 5, 1], [0, 4.2, 0], [250, 4, 0.02], [250, 4.1, 0.015]];
    const csv = toCsv(record, samples.map(([ms, v, a]) => [iso(ms), 12, v, a, 0, 27, undefined, undefined, 1, 0, 1]));
    expect(parseCsv(csv)).toEqual([{ t: 0, v: 4.2, ma: 0 }, { t: .25, v: 4.1, ma: 15 }]);
  });

  it.each([
    [iso(100), '', .01, 0, 18, 30],
    [iso(100), 4.2, '', 0, 18, 30],
    [iso(100), 4.2, 'NaN', 0, 18, 30],
    [iso(100), 4.2, .01],
    [0.1, 4.2, .01, 0, 18, 30],
    ['2027-02-30T00:00:00.000Z', 4.2, .01, 0, 18, 30],
    ['2027-02-30T00:00:00.000001Z', 4.2, .01, 0, 18, 30],
    ['2027-01-01T00:00:00.0000000001Z', 4.2, .01, 0, 18, 30],
    [iso(5), 4.2, .01, 0, 18, 30],
  ])('rejects malformed or reversed measurements (%s)', (...row) => {
    const csv = toCsv(chart, [[iso(0), 4, .01, 0, 18, 30], [iso(10), 4, .01, 0, 18, 30], row]);
    expect(() => parseCsv(csv)).toThrow(/第 4 行/);
  });

  it('does not fabricate a duration or infer units from a partial upstream header', () => {
    const sample = [iso(0), 4, .01, 0, 18, 30];
    expect(() => parseCsv(toCsv(chart, [sample, sample]))).toThrow(/至少/);
    expect(() => parseCsv(toCsv(['time', 'vin', 'iout'], [sample, sample]))).toThrow(/单位/);
  });
});
