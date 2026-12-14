import 'fake-indexeddb/auto';
import { describe, it, expect } from 'vitest';
import { deleteSession, getSessionMeta, listSessions, loadSessionRows, renameSession, startSession, type SampleRow } from '../storage/sessions';
import { readPowerRecord, saveSelection } from './records';
import { summarize } from './stats';

const points = [
  {t: 4, v: 3.3, ma: 12},
  {t: 7, v: 4, ma: 20},
  {t: 13, v: 5, ma: 40},
  {t: 21, v: 4.4, ma: 33},
];

describe('power recording library', () => {
  it('keeps the raw pair for a window between measurements, including independent power interpolation', async () => {
    await saveSelection(points, [8, 9.5], '实测');
    const [meta] = await listSessions();
    expect(meta.power?.origin).toBe('实测');
    expect(meta.count).toBe(2);
    const rows: SampleRow[] = [];
    await loadSessionRows(meta.id, row => rows.push(row));
    expect(rows[0]).toMatchObject({out:-1, prot:-1, mode:-1, vout:4, iout:0.02});
    const restored = await readPowerRecord(meta);
    expect(restored.range).toEqual([1, 2.5]);
    expect(restored.stats.average_power_mw).toBeCloseTo(summarize(points,8,9.5).average_power_mw, 12);
    await renameSession(meta.id, '波形');
    expect((await getSessionMeta(meta.id))?.name).toBe('波形');
    await deleteSession(meta.id);
    expect(await getSessionMeta(meta.id)).toBeNull();
    expect(await loadSessionRows(meta.id, () => {})).toBe(0);
  });

  it('rejects invalid captures without creating a partial record', async () => {
    await expect(saveSelection(points, [2,5], '错误')).rejects.toThrow();
    expect(await listSessions()).toHaveLength(0);
  });

  it('protects unfinished recordings and replays legacy samples without duplicate timestamps', async () => {
    const rec = await startSession({name:'legacy', samplePeriodMs:0});
    await expect(deleteSession(rec.id)).rejects.toThrow('先结束录制');
    await expect(renameSession(rec.id,'新名')).rejects.toThrow('先结束录制');
    const base = {ts:1000, out:1, prot:0, mode:1};
    await rec.append([base, {...base,vout:4,iout:0.2}, {...base,vout:4,iout:0.1}, {...base,ts:2000,vout:5,iout:0.2}]);
    await rec.finish();
    const meta = (await getSessionMeta(rec.id))!;
    expect((await readPowerRecord(meta)).stats.average_power_mw).toBeCloseTo(700);
    await deleteSession(rec.id);
  });

  it('loads more than ten IndexedDB chunks in numerical order', async () => {
    const rows = Array.from({length:100003}, (_, i) => ({t:i / 100, v:4, ma:i % 100}));
    await saveSelection(rows, null, '长录制');
    const [meta] = await listSessions();
    const loaded = await readPowerRecord(meta);
    expect(loaded.stats.sample_count).toBe(rows.length);
    expect(loaded.points[100000].t).toBe(1000);
    expect(loaded.stats.average_power_mw).toBeCloseTo(summarize(rows).average_power_mw,8);
    await deleteSession(meta.id);
  });
});
