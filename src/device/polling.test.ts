import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceController } from './controller';
import { GROUP, HEADER_RX, HEADER_TX, REG } from '../protocol/const';
import { GOLDEN_FF } from '../protocol/fixtures';
import { encodeFrame } from '../protocol/frame';
import type { SerialTransport } from '../serial/transport';
import type { CaptureRate } from '../power/rates';

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const c3 = encodeFrame(HEADER_RX, GROUP.READ, REG.MEAS, new Uint8Array(12));
const snapshot = encodeFrame(HEADER_RX, GROUP.READ, REG.SNAPSHOT, GOLDEN_FF);

function fixture() {
  let reader: ((data: Uint8Array) => void) | null;
  const push = (data: Uint8Array) => reader?.(data);
  const options = { model: 'DPS-150P', snapshot: true, fail: false };
  const polls: number[] = [];
  const port: SerialTransport = {
    kind: 'webserial', baudRate: 115200,
    open: vi.fn(async () => {}), close: vi.fn(async () => {}),
    setDataHandler(fn) { reader = fn; },
    write: vi.fn(async (bytes: Uint8Array) => {
      if (bytes[1] !== GROUP.READ) return;
      if (bytes[2] === REG.MODEL_NAME) push(encodeFrame(HEADER_RX, GROUP.READ, REG.MODEL_NAME, new TextEncoder().encode(options.model)));
      if (bytes[2] === REG.SNAPSHOT && options.snapshot) push(snapshot);
      if (bytes[2] === REG.MEAS) {
        expect(bytes).toEqual(encodeFrame(HEADER_TX, GROUP.READ, REG.MEAS, 0));
        polls.push(performance.now());
        if (options.fail) throw Error('write failed');
      }
    }),
  };
  const device = new DeviceController();
  const connect = async (rate: CaptureRate = 100) => {
    const open = device.connect(port, rate);
    await advance(140);
    await open;
  };
  return { device, port, polls, options, connect, push };
}

describe('WebSerial active sampling', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['performance','Date','setTimeout','clearTimeout'] }); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it.each([20, 100, 500, 1000] as const)('paces %i Hz and skips missed intervals without replay', async hz => {
    const { connect, push, polls, device } = fixture();
    await connect(hz);
    expect(polls).toHaveLength(1);
    push(c3);
    await advance(1000/hz - 1);
    expect(polls).toHaveLength(1);
    await advance(1);
    expect(polls[1] - polls[0]).toBe(1000/hz);
    push(encodeFrame(HEADER_RX, GROUP.READ, REG.MEAS, new Uint8Array(8)));
    const corrupt = c3.slice();
    corrupt[corrupt.length - 1] ^= 1;
    push(corrupt);
    push(snapshot);
    await advance(500);
    expect(polls).toHaveLength(2);
    push(Uint8Array.of(...c3, ...c3));
    await advance(100);
    expect(polls).toHaveLength(3);
    const closed = device.disconnect();
    await advance(200);
    await closed;
    expect(polls).toHaveLength(3);
  });

  it('keeps every point in a chunk, batches display updates, and drains the final reply', async () => {
    const { device, port, polls, push, connect } = fixture();
    await connect(1000);
    const stamps: number[] = [];
    const display = vi.fn();
    device.on('display', display);
    device.on('measurement', s => stamps.push(s.telemetry.ts));
    push(Uint8Array.of(...c3,...c3,...c3));
    expect(stamps).toHaveLength(3);
    expect(stamps[1]).toBeGreaterThan(stamps[0]);
    expect(stamps[2]).toBeGreaterThan(stamps[1]);
    expect(display).not.toHaveBeenCalled();
    await advance(100);
    expect(display).toHaveBeenCalledOnce();
    const closing = device.disconnect();
    await advance(10);
    expect(port.close).not.toHaveBeenCalled();
    push(c3);
    await advance(32);
    await closing;
    expect(stamps).toHaveLength(4);
    expect(port.close).toHaveBeenCalledOnce();
    expect(polls).toHaveLength(2);
  });

  it('does not treat C3 as the acknowledgement of a settings snapshot', async () => {
    const { device, polls, push, connect, options } = fixture();
    await connect();
    options.snapshot = false;
    const done = vi.fn();
    const write = device.setVoltage(4).then(done);
    await advance(50);
    push(c3);
    await advance(200);
    expect(done).not.toHaveBeenCalled();
    expect(polls).toHaveLength(1);
    push(snapshot);
    await write;
    await advance(20);
    expect(polls).toHaveLength(2);
  });

  it('suspends sampling on panel unlock and restarts after lock and recovery', async () => {
    const { device, port, polls, push, connect } = fixture();
    await connect();
    const unlock = device.setPanelLock(false);
    push(c3);
    await advance(100);
    await unlock;
    expect(polls).toHaveLength(1);
    const lock = device.setPanelLock(true);
    await advance(70);
    await lock;
    expect(polls).toHaveLength(2);
    push(c3);
    port.onError!(Error('device has been lost'));
    await advance(450);
    expect(device.targetRate).toBe(100);
    expect(polls).toHaveLength(3);
    expect(port.open).toHaveBeenCalledTimes(2);
  });

  it('never queries C3 for push mode or an unverified device', async () => {
    const { device, port, options, polls, connect } = fixture();
    options.model = 'DPS-150';
    await connect(0);
    await advance(1000);
    expect(polls).toHaveLength(0);
    const rejected = expect(device.connect(port, 100)).rejects.toThrow('DPS-150P');
    await advance(2500);
    await rejected;
    options.model = 'DPS-150P';
    options.snapshot = false;
    const missing = expect(device.connect(port, 1000)).rejects.toThrow('DPS-150P');
    await advance(2500);
    await missing;
    expect(polls).toHaveLength(0);
    expect(device.isOpen()).toBe(false);
  });

  it('stops after a failed read request and never leaks a timer into a new session', async () => {
    const { device, options, polls, connect, push } = fixture();
    await connect();
    options.fail = true;
    push(c3);
    await advance(200);
    expect(device.isOpen()).toBe(false);
    await connect(0);
    push(c3);
    await advance(500);
    expect(polls).toHaveLength(2);
    expect(device.isOpen()).toBe(true);
  });
});
