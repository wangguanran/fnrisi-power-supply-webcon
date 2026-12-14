import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GROUP, HEADER_RX, HEADER_TX, REG } from '../../src/protocol/const';
import { GOLDEN_FF } from '../../src/protocol/fixtures';
import { encodeFrame, float32Bytes, parseFrame } from '../../src/protocol/frame';
import type { CaptureRate } from '../../src/power/rates';
import { capture } from './device';

class MockSerial extends EventEmitter {
  isOpen = false;
  frames: Uint8Array[] = [];
  open = vi.fn((cb: () => void) => { this.isOpen = true; cb(); });
  write(bytes: Uint8Array, cb: () => void) { this.frames.push(bytes); cb(); }
  drain = vi.fn((cb: () => void) => cb());
  close = vi.fn((cb: () => void) => { this.isOpen = false; this.emit('close'); cb(); });
  receive(reg: number, bytes: Uint8Array) {
    this.emit('data', encodeFrame(HEADER_RX, GROUP.READ, reg, bytes));
  }
}

let serial: MockSerial;
const factory = vi.fn();
vi.mock('serialport', () => ({
  SerialPort: class {
    constructor(opts: unknown) { factory(opts); return serial; }
  },
}));
vi.mock('node:timers/promises', () => ({ setTimeout: (ms: number) => new Promise(resolve => setTimeout(resolve, ms)) }));

const sample = (v: number, a: number) => Buffer.concat([float32Bytes(v), float32Bytes(a), float32Bytes(v * a)]);
const model = () => serial.receive(REG.MODEL_NAME, Buffer.from('DPS-150P\0'));

function start(rateHz?: CaptureRate) {
  const ac = new AbortController();
  const opts = {
    port: 'MOCK', baud: 115200, rateHz, signal: ac.signal, log: vi.fn(), onPoint: vi.fn(), onState: vi.fn(),
  };
  const result = capture(opts);
  return { ac, opts, result };
}

function polls() { return serial.frames.filter(frame => frame[2] === REG.MEAS); }

async function initialize() {
  await vi.advanceTimersByTimeAsync(410);
  serial.receive(REG.IDENT, Uint8Array.of(1));
  model();
  serial.receive(REG.HW_VERSION, Buffer.from('V1.0'));
  serial.receive(REG.FW_VERSION, Buffer.from('V1.6'));
  serial.receive(REG.SNAPSHOT, GOLDEN_FF);
  expect(polls()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(440);
}

beforeEach(() => {
  serial = new MockSerial();
  factory.mockClear();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => vi.useRealTimers());

describe('read-only local device capture', () => {
  it.each([20, 100, 500, 1000] as const)('schedules one GET C3 per requested period at %i Hz', async rate => {
    const { ac, result, opts } = start(rate);
    await initialize();
    expect(polls()).toHaveLength(1);
    expect(Array.from(polls()[0])).toEqual([0xf1, 0xa1, 0xc3, 1, 0, 0xc4]);
    for (let i = 1; i <= 4; i++) {
      serial.receive(REG.MEAS, sample(4, 0.125));
      await vi.advanceTimersByTimeAsync(1000 / rate - 1);
      expect(polls()).toHaveLength(i);
      await vi.advanceTimersByTimeAsync(1);
      expect(polls()).toHaveLength(i + 1);
    }
    expect(opts.onPoint).toHaveBeenCalledTimes(4);
    ac.abort();
    await result;
    await vi.advanceTimersByTimeAsync(500);
    expect(polls()).toHaveLength(5);
    expect(serial.frames.at(-1)).toEqual(encodeFrame(HEADER_TX, GROUP.SESSION, 0, 0));
    expect(serial.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never queues catch-up requests, and only a valid synchronized C3 frees the next slot', async () => {
    const { ac, result, opts } = start(1000);
    await initialize();
    await vi.advanceTimersByTimeAsync(200);
    serial.receive(REG.MEAS, sample(4, NaN));
    serial.receive(REG.MEAS, sample(4, 0.125).subarray(0, 8));
    serial.receive(REG.TEMP, float32Bytes(33));
    serial.receive(REG.SNAPSHOT, GOLDEN_FF);
    const bad = encodeFrame(HEADER_RX, GROUP.READ, REG.MEAS, sample(4, 0.125));
    bad[bad.length - 1] ^= 1;
    serial.emit('data', bad);
    await vi.advanceTimersByTimeAsync(100);
    expect(polls()).toHaveLength(1);
    expect(opts.onPoint).not.toHaveBeenCalled();
    const ok = encodeFrame(HEADER_RX, GROUP.READ, REG.MEAS, sample(4, 0.125));
    serial.emit('data', Buffer.concat([ok, ok]));
    await vi.advanceTimersByTimeAsync(100);
    expect(opts.onPoint).toHaveBeenCalledTimes(2);
    expect(polls()).toHaveLength(2);
    ac.abort();
    await result;
  });

  it('waits for the write callback even if a push arrives first', async () => {
    const { ac, result } = start(100);
    let release!: () => void;
    const write = serial.write.bind(serial);
    serial.write = (frame, cb) => {
      if (frame[2] === REG.MEAS && !release) {
        release = cb;
        serial.frames.push(frame);
      } else write(frame, cb);
    };
    await initialize();
    serial.receive(REG.MEAS, sample(4, 0));
    await vi.advanceTimersByTimeAsync(50);
    expect(polls()).toHaveLength(1);
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(polls()).toHaveLength(2);
    ac.abort();
    await result;
  });

  it('times out a stalled request and closes cleanly without retrying', async () => {
    const { result } = start(500);
    const timeout = expect(result).rejects.toThrow('C3');
    await initialize();
    await vi.advanceTimersByTimeAsync(5000);
    await timeout;
    expect(polls()).toHaveLength(1);
    expect(serial.drain).toHaveBeenCalledOnce();
    expect(serial.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects non-preset rates before opening and rejects the non-P model before polling', async () => {
    await expect(start(999 as CaptureRate).result).rejects.toThrow('频率');
    expect(factory).not.toHaveBeenCalled();
    const { result } = start(20);
    await vi.advanceTimersByTimeAsync(1);
    serial.receive(REG.MODEL_NAME, Buffer.from('DPS-150'));
    await expect(result).rejects.toThrow('DPS-150P');
    expect(polls()).toHaveLength(0);
    expect(serial.close).toHaveBeenCalledOnce();
  });

  it('defaults to unsolicited telemetry without active polling', async () => {
    const { result, ac } = start();
    await initialize();
    serial.receive(REG.MEAS, sample(4, 0));
    await vi.advanceTimersByTimeAsync(1600);
    expect(polls()).toHaveLength(0);
    ac.abort();
    await result;
  });

  it('locks the port, queries only approved registers, and releases the session on abort', async () => {
    const { ac, opts, result } = start();
    await vi.advanceTimersByTimeAsync(410);
    expect(factory).toHaveBeenCalledWith({ path: 'MOCK', baudRate: 115200, lock: true, autoOpen: false });
    serial.receive(REG.MEAS, sample(2, 0.5));
    model();
    serial.receive(REG.MEAS, sample(3, 0.5));
    expect(opts.onPoint).not.toHaveBeenCalled();
    expect(opts.onState).not.toHaveBeenCalled();
    serial.receive(REG.SNAPSHOT, GOLDEN_FF);
    const frame = encodeFrame(HEADER_RX, GROUP.READ, REG.MEAS, sample(4, 0.125));
    serial.emit('data', frame.subarray(0, 7));
    expect(opts.onPoint).not.toHaveBeenCalled();
    serial.emit('data', frame.subarray(7));
    serial.receive(REG.TEMP, float32Bytes(35));
    serial.receive(REG.OUT_STATE, Uint8Array.of(1));
    serial.receive(REG.MEAS, sample(5, 0.25));
    expect(opts.onPoint).toHaveBeenCalledTimes(2);
    expect(opts.onPoint).toHaveBeenNthCalledWith(1, { t: 0, v: 4, ma: 125 });
    expect(opts.onPoint.mock.calls[1][0]).toMatchObject({ v: 5, ma: 250 });
    expect(opts.onPoint.mock.calls[1][0].t).toBeGreaterThan(0);
    expect(opts.onState.mock.calls[0][0]).toMatchObject({
      connected: true, info: { modelName: 'DPS-150P' }, settings: { voltageSet: 0.5 }, status: { output: 'STOP' },
    });
    ac.abort();
    await result;
    expect(opts.onState.mock.lastCall![0]).toMatchObject({ connected: false, status: { output: 'RUN' } });
    const tx = serial.frames.map(parseFrame);
    expect(tx.every(f => f.header === HEADER_TX && f.checksumOk && f.len === 1)).toBe(true);
    expect(tx.map(f => [f.group, f.reg, f.payload[0]])).toEqual([
      [GROUP.SESSION, 0, 1],
      ...[REG.IDENT, REG.MODEL_NAME, REG.HW_VERSION, REG.FW_VERSION, REG.SNAPSHOT].map(reg => [GROUP.READ, reg, 0]),
      [GROUP.SESSION, 0, 0],
    ]);
    expect(serial.drain).toHaveBeenCalledOnce();
    expect(serial.close).toHaveBeenCalledOnce();
  });

  it('ignores bad checksums, echoes, truncated or invalid measurements, and times out despite other traffic', async () => {
    const { opts, result } = start();
    const timeout = expect(result).rejects.toThrow('C3');
    await vi.advanceTimersByTimeAsync(0);
    model();
    serial.receive(REG.SNAPSHOT, GOLDEN_FF);
    const frame = encodeFrame(HEADER_RX, GROUP.READ, REG.MEAS, sample(4, 1));
    frame[frame.length - 1] ^= 1;
    serial.emit('data', frame);
    serial.emit('data', encodeFrame(HEADER_TX, GROUP.READ, REG.MEAS, sample(4, 1)));
    serial.receive(REG.MEAS, sample(4, 1).subarray(0, 8));
    serial.receive(REG.MEAS, sample(4, Number.NaN));
    serial.receive(REG.MEAS, sample(-1, 1));
    await vi.advanceTimersByTimeAsync(4000);
    serial.receive(REG.TEMP, float32Bytes(35));
    await vi.advanceTimersByTimeAsync(1001);
    await timeout;
    expect(opts.onPoint).not.toHaveBeenCalled();
    expect(serial.close).toHaveBeenCalledOnce();
    expect(factory).toHaveBeenCalledOnce();
  });

  it('requires the correct model even if the snapshot and measurement look valid', async () => {
    const { opts, result } = start();
    await vi.advanceTimersByTimeAsync(0);
    serial.receive(REG.SNAPSHOT, GOLDEN_FF);
    serial.receive(REG.MODEL_NAME, Buffer.from('DPS-150P-OTHER'));
    serial.receive(REG.MEAS, sample(5, 0.2));
    await expect(result).rejects.toThrow('型号不匹配');
    expect(opts.onPoint).not.toHaveBeenCalled();
    expect(opts.onState).not.toHaveBeenCalled();
    expect(serial.close).toHaveBeenCalledOnce();
  });

  it('exits on device loss without retrying or writing to the lost port', async () => {
    const { result } = start();
    await vi.advanceTimersByTimeAsync(0);
    serial.isOpen = false;
    serial.emit('close');
    await expect(result).rejects.toThrow('意外断开');
    expect(serial.frames).toHaveLength(1);
    expect(serial.open).toHaveBeenCalledOnce();
  });

  it('does not open a pre-cancelled session', async () => {
    await capture({ port: 'MOCK', baud: 9600, signal: AbortSignal.abort(), log: vi.fn(), onState: vi.fn(), onPoint: vi.fn() });
    expect(factory).not.toHaveBeenCalled();
  });
});
