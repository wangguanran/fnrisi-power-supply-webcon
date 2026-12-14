// Sampler adaptive downsampling: interval rises with recording duration so a
// session can span seconds to a week without unbounded growth.
import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { DeviceController } from '../device/controller';
import { emptyDeviceState } from '../protocol/types';
import { deleteSession, getSessionMeta, loadSessionRows, startSession, recoverSession } from '../storage/sessions';
import { adaptiveInterval, Sampler } from './sampler';

const MIN = 60_000;
describe('adaptiveInterval', () => {
  it('is fastest under 5 minutes', () => {
    expect(adaptiveInterval(4 * MIN)).toBe(0);
  });
  it('steps up across the schedule', () => {
    expect(adaptiveInterval(5 * MIN)).toBe(1000); // 5min
    expect(adaptiveInterval(60 * MIN)).toBe(5000); // 1h
    expect(adaptiveInterval(360 * MIN)).toBe(30_000); // 6h
    expect(adaptiveInterval(24 * 60 * MIN)).toBe(60_000); // 1 day
    expect(adaptiveInterval(7 * 24 * 60 * MIN)).toBe(60_000); // 1 week
  });
});

describe('short recording persistence', () => {
  it('checkpoints the first reading and the next timer batch, then finishes on disconnect', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const device = new DeviceController();
    const state = { ...emptyDeviceState(), connected: true };
    const push = (ts: number) => device.monitor({
      ...state, telemetry: { ts, outputVoltage: 4, outputCurrent: 0.01 },
    }, true);
    device.monitor(state, false);
    const sampler = new Sampler(device, () => ({samplePeriodMs: 0, sessionCapPoints: 500}));
    try {
      await sampler.start();
      const id = sampler.getStatus().sessionId!;
      push(100);
      expect((await getSessionMeta(id))?.count).toBe(1);
      push(600);
      vi.advanceTimersByTime(1000);
      expect((await getSessionMeta(id))?.count).toBe(2);
      push(1100);
      await device.disconnect();
      expect(sampler.getStatus().running).toBe(false);
      const meta = await getSessionMeta(id);
      expect(meta?.count).toBe(3);
      expect(meta?.endedAt).toBeDefined();
      const times: number[] = [];
      await loadSessionRows(id, row => times.push(row.ts));
      expect(times).toEqual([100,600,1100]);
      await deleteSession(id);
    } finally {
      await sampler.stop();
      vi.useRealTimers();
    }
  });

  it('recovers a read-only snapshot in a different tab without claiming or deleting its source', async () => {
    const rec = await startSession({ name: 'capture', samplePeriodMs: 0 });
    const row = {ts:Date.now(), vout:4, iout:0.03, out:1, mode:1, prot:0};
    await rec.append([row, {...row,ts:row.ts + 100}]);
    const meta = (await getSessionMeta(rec.id))!;
    await expect(recoverSession(meta)).rejects.toThrow();
    vi.resetModules();
    const second = await import('../storage/sessions');
    const copy = await second.recoverSession(meta);
    expect(copy.id).not.toBe(rec.id);
    expect(copy.count).toBe(2);
    await expect(second.deleteSession(rec.id)).rejects.toThrow();
    await rec.append([{...row,ts:row.ts + 200}]);
    await rec.finish();
    expect((await getSessionMeta(rec.id))?.count).toBe(3);
    expect((await getSessionMeta(copy.id))?.count).toBe(2);
    await deleteSession(rec.id);
    await deleteSession(copy.id);
  });

  it('does not duplicate a partial block when closing during an outstanding write', async () => {
    const rec = await startSession({ name: 'overlap', samplePeriodMs: 0 });
    const rows = Array.from({length: 139}, (_, ts) => ({ ts, out:1, prot:0, mode:1 }));
    await rec.append(rows.slice(0, 63));
    await Promise.all([rec.append(rows.slice(63, 64)), rec.append(rows.slice(64)), rec.finish(), rec.finish()]);
    const saved: number[] = [];
    await loadSessionRows(rec.id, row => saved.push(row.ts));
    expect(saved).toEqual(rows.map(r => r.ts));
    expect((await getSessionMeta(rec.id))?.count).toBe(rows.length);
    await deleteSession(rec.id);
  });
});
