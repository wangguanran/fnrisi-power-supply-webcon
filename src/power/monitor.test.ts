import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceController } from '../device/controller';
import { emptyDeviceState } from '../protocol/types';
import { localMonitor } from './monitor';
import type { PowerPoint } from './stats';
import { callTool } from './tools';

const points = [0, 1, 4, 6].map((t, i) => ({ t, v: 4, ma: (i + 1) * 10 }));
const session = { id: 'A', source: 'USB', live: true, opening: false, count: points.length };
const idle = { ...session, id: '', live: false, count: 0 };
function page(start: number, end: number, count = points.length, live = true) {
  const lastTime = points[count - 1].t;
  return {
    ...session, start, live, count, points: points.slice(start, end), lastTime,
    updatedAt: 10000 + lastTime * 1000, state: { ...emptyDeviceState(), connected: live },
  };
}

function setup(...replies: unknown[]) {
  vi.useFakeTimers();
  vi.stubGlobal('window', globalThis);
  const requests: string[] = [];
  const rates: (string | null)[] = [];
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    rates.push(headers.get('X-DPS-Rate-Hz'));
    const id = headers.get('X-DPS-Session');
    requests.push(`${init.method} ${path}${id ? ' ' + id : ''}`);
    if (!replies.length) throw Error('Unexpected request ' + path);
    return Response.json(await replies.shift());
  });
  const device = new DeviceController();
  const frames: number[] = [];
  device.on('measurement', state => frames.push(state.telemetry.ts));
  const rows: PowerPoint[] = [];
  const power = { reset: vi.fn(), append: (batch: PowerPoint[]) => { rows.push(...batch); } };
  const finish = vi.fn();
  const showRate = vi.fn();
  const monitor = localMonitor(device, power, finish, showRate);
  return { monitor, requests, rates, showRate, rows, frames, finish, device, reset: power.reset };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('local console monitoring', () => {
  it('sends the target only on connect and keeps sub-ms points ordered across batches', async () => {
    const data = (start: number) => ({
      ...page(start, start + 2), count: start + 2, rateHz: 1000, receivedHz: 800,
      updatedAt: 10000 + start, lastTime: start ? .0032 : .0019,
      points: [0, 1].map(i => ({ ...points[i], t: [0, .0019, .0021, .0032][start + i] })),
    });
    const { monitor, rates, frames, rows, showRate } = setup(idle, session, data(0), data(2));
    await monitor.connect(false, 1000);
    await vi.advanceTimersByTimeAsync(400);
    expect(rates).toEqual([null, '1000', null, null]);
    expect(rows.map(p => p.t)).toEqual([0, .0019, .0021, .0032]);
    expect(frames[1] - frames[0]).toBeCloseTo(.2, 6);
    expect(showRate).toHaveBeenLastCalledWith(1000, 800, true);
  });

  it('attaches to the running rate without sending the observer preference', async () => {
    const { monitor, rates, showRate } = setup(session, { ...page(0, 4), rateHz: 20, receivedHz: 19.8 });
    await monitor.connect(true, 500);
    expect(monitor.observer).toBe(true);
    expect(rates).toEqual([null, null]);
    expect(showRate).toHaveBeenCalledWith(20, 19.8, true);
  });

  it('stops only its own session, drains all trailing pages and matches the final MCP summary', async () => {
    const { monitor, requests, rows, frames, finish } = setup(
      idle, session, page(0, 2, 2), { ...session, live: false }, page(2, 3, 4, false), page(3, 4, 4, false),
    );
    expect(await monitor.connect()).toBe(true);
    expect(monitor.observer).toBe(false);
    await monitor.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests).toEqual([
      'GET /api/status', 'POST /api/connect', 'GET /api/read?id=A&offset=0',
      'POST /api/disconnect A', 'GET /api/read?id=A&offset=2', 'GET /api/read?id=A&offset=3',
    ]);
    expect(rows).toEqual(points);
    expect(frames).toEqual([11000, 14000, 16000]);
    const summary = (data: PowerPoint[]) => callTool('get_power_summary', {}, {
      points: data, live: false, source: session.source, updatedAt: 16000,
    });
    expect(summary(rows)).toEqual(summary(points));
    expect(finish).not.toHaveBeenCalled();
  });

  it('restores a shared history without replaying it into the recorder or stopping the owner', async () => {
    const { monitor, requests, frames, rows, reset } = setup(
      session, page(0, 2), page(2, 4), page(4, 4),
    );
    expect(await monitor.connect(true)).toBe(true);
    expect(monitor.observer).toBe(true);
    expect(reset.mock.calls).toEqual([['USB', 'A']]);
    expect(rows).toEqual(points);
    expect(frames).toEqual([16000]);
    await monitor.stop();
    expect(monitor.observer).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests).toEqual([
      'GET /api/status', 'GET /api/read?id=A&offset=0', 'GET /api/read?id=A&offset=2', 'GET /api/read?id=A&offset=4',
    ]);
  });

  it('restores a stopped capture on reload without connecting the device or starting a poll', async () => {
    const { monitor, requests, rows, device, frames } = setup({ ...session, live: false }, page(0, 4, 4, false));
    expect(await monitor.connect(true)).toBe(false);
    expect(rows).toEqual(points);
    expect(frames).toEqual([]);
    expect(device.isOpen()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests).toEqual(['GET /api/status', 'GET /api/read?id=A&offset=0']);
  });

  it.each([{ id: 'B' }, { start: 0 }])('rejects a changed session or offset on poll (%j)', async mismatch => {
    const { monitor, finish, rows, device, requests } = setup(session, page(0, 2, 2), { ...page(2, 4), ...mismatch });
    await monitor.connect(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(finish).toHaveBeenCalledWith(expect.stringContaining('会话已切换'));
    expect(rows).toEqual(points.slice(0, 2));
    expect(device.isOpen()).toBe(false);
    expect(requests).toHaveLength(3);
  });

  it('cancels a pending start by its pending ID and leaves the previous capture intact', async () => {
    const previous = { ...session, live: false };
    const opening = { ...previous, pendingId: 'B', opening: true };
    const { monitor, requests, reset } = setup(previous, opening, opening, previous);
    await monitor.connect();
    await monitor.stop();
    expect(requests).toEqual([
      'GET /api/status', 'POST /api/connect', 'GET /api/read?id=B&offset=0', 'POST /api/disconnect B',
    ]);
    expect(reset).not.toHaveBeenCalled();
  });

  it('releases its port if cancelled before the start response arrives', async () => {
    let release!: (value: unknown) => void;
    const delayed = new Promise(resolve => { release = resolve; });
    const { monitor, requests, reset } = setup(idle, delayed, idle);
    const connecting = monitor.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.at(-1)).toBe('POST /api/connect');
    await monitor.stop();
    release({ ...idle, pendingId: 'B', opening: true });
    expect(await connecting).toBe(false);
    expect(requests).toEqual(['GET /api/status', 'POST /api/connect', 'POST /api/disconnect B']);
    expect(reset).not.toHaveBeenCalled();
  });

  it('ignores a late poll response after an observer explicitly stops the shared capture', async () => {
    let release!: (value: unknown) => void;
    const delayed = new Promise(resolve => { release = resolve; });
    const { monitor, requests, rows, finish } = setup(
      session, page(0, 2, 2), delayed, { ...session, live: false }, page(2, 4, 4, false),
    );
    await monitor.connect(true);
    await vi.advanceTimersByTimeAsync(400);
    expect(requests.at(-1)).toBe('GET /api/read?id=A&offset=2');
    await monitor.stop(true);
    release(page(2, 3, 3));
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests.slice(3)).toEqual(['POST /api/disconnect A', 'GET /api/read?id=A&offset=2']);
    expect(rows).toEqual(points);
    expect(finish).not.toHaveBeenCalled();
  });
});
