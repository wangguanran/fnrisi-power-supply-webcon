import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceController } from './controller';
import { GROUP, HEADER_RX, REG } from '../protocol/const';
import { encodeFrame, float32Bytes } from '../protocol/frame';
import { emptyDeviceState } from '../protocol/types';
import type { SerialTransport } from '../serial/transport';

class MemoryPort implements SerialTransport {
  readonly kind = 'test';
  readonly baudRate = 115200;
  onError?: (err: unknown) => void;
  onClose?: (reason: string) => void;
  receive: ((bytes: Uint8Array) => void) | null = null;
  setDataHandler(fn: typeof this.receive) { this.receive = fn; }
  open = vi.fn(async () => {});
  close = vi.fn(async () => {});
  write = vi.fn(async (frame: Uint8Array) => {
    if (frame[1] === GROUP.READ && frame[2] === REG.IDENT) {
      this.receive?.(encodeFrame(HEADER_RX, GROUP.READ, REG.IDENT, 1));
    }
  });
  lost() { this.onError?.(Error('device has been lost')); }
}

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
async function start() {
  const device = new DeviceController();
  const port = new MemoryPort();
  const pending = device.connect(port);
  await advance(160);
  await pending;
  return { device, port };
}

describe('Web Serial recovery lifecycle', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it('delivers each quiet sample to measurement listeners and refreshes the UI once per batch', async () => {
    const device = new DeviceController();
    const state = vi.fn(), telemetry = vi.fn();
    const samples: number[] = [];
    device.on('state', state);
    device.on('telemetry', telemetry);
    device.on('measurement', s => samples.push(s.telemetry.ts));
    const incoming = { ...emptyDeviceState(), connected: true };
    for (let i = 1; i <= 1000; i++) {
      incoming.telemetry = { ts: i, outputVoltage: 4, outputCurrent: i / 1000 };
      device.monitor(incoming, true, true);
      if (i === 1) {
        expect(device.isOpen()).toBe(true);
        expect(device.readOnly).toBe(true);
      }
    }
    expect(samples).toEqual(Array.from({length: 1000}, (_, i) => i + 1));
    expect(device.getState().telemetry.outputCurrent).toBe(1);
    expect(state).not.toHaveBeenCalled();
    expect(telemetry).not.toHaveBeenCalled();
    await expect(device.connect(new MemoryPort())).rejects.toThrow('只读');
    await expect(device.setVoltage(5)).rejects.toThrow('只读');
    device.monitor(incoming, false);
    expect(state).toHaveBeenCalledOnce();
    expect(samples).toHaveLength(1000);
    expect(telemetry).not.toHaveBeenCalled();
    device.monitor(incoming, true);
    expect(state).toHaveBeenCalledTimes(2);
    expect(samples).toHaveLength(1001);
    expect(telemetry).toHaveBeenCalledOnce();
  });

  it('does not let quiet samples replace an active writable transport', async () => {
    const { device } = await start();
    expect(() => device.monitor({...emptyDeviceState(), connected:true}, true, true)).toThrow('其他方式连接');
    expect(device.readOnly).toBe(false);
    expect(device.isOpen()).toBe(true);
  });

  it('keeps the session across recovery but discards partial frames and stale callbacks', async () => {
    const { device, port } = await start();
    const measured = vi.fn();
    device.on('measurement', measured);
    const formerReader = port.receive!;
    const formerError = port.onError!;
    const sample = encodeFrame(HEADER_RX, GROUP.READ, REG.MEAS, Uint8Array.of(
      ...float32Bytes(4), ...float32Bytes(0.1), ...float32Bytes(0.4),
    ));
    formerReader(sample);
    formerReader(Uint8Array.of(HEADER_RX, GROUP.READ, REG.SNAPSHOT, 139, 0));
    port.lost();
    await advance(460);
    expect(device.sessionNumber).toBe(1);
    expect(device.isOpen()).toBe(true);
    expect(device.getState().telemetry.outputVoltage).toBeUndefined();
    formerReader(sample);
    formerError(Error('device has been lost'));
    port.receive?.(sample);
    expect(measured).toHaveBeenCalledTimes(2);
    expect(port.open).toHaveBeenCalledTimes(2);
    expect(device.getState().telemetry.outputVoltage).toBe(4);
  });

  it.each([0, 100, 325, 600])('cancels pending recovery on disconnect after %i ms', async ms => {
    const { device, port } = await start();
    port.lost();
    if (ms) await advance(ms);
    const opens = port.open.mock.calls.length;
    const done = device.disconnect();
    await advance(35);
    await done;
    const writes = port.write.mock.calls.length;
    await advance(4000);
    expect(device.isOpen()).toBe(false);
    expect(port.open).toHaveBeenCalledTimes(opens);
    expect(port.close).toHaveBeenCalledTimes(opens);
    expect(port.write).toHaveBeenCalledTimes(writes);
  });

  it('waits for native reopen to settle and closes it before opening another port', async () => {
    const { device, port } = await start();
    let finish!: () => void;
    port.open.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const writes = port.write.mock.calls.length;
    port.lost();
    await advance(310);
    const next = new MemoryPort();
    const pending = device.connect(next);
    await advance(300);
    expect(next.open).not.toHaveBeenCalled();
    finish();
    await advance(200);
    await pending;
    expect(port.close).toHaveBeenCalledTimes(2);
    expect(port.write).toHaveBeenCalledTimes(writes);
    expect(next.open).toHaveBeenCalledOnce();
    expect(device.sessionNumber).toBe(2);
    expect(device.isOpen()).toBe(true);
  });

  it('does not leave a silent reopened port live or attempt additional retries', async () => {
    const { device, port } = await start();
    const closed = vi.fn();
    device.on('closed', closed);
    port.write.mockImplementation(async () => {});
    port.lost();
    await advance(4100);
    expect(port.open).toHaveBeenCalledTimes(2);
    expect(port.close).toHaveBeenCalledTimes(2);
    expect(device.isOpen()).toBe(false);
    expect(closed).toHaveBeenCalledWith('recovery-failed');
  });

  it('does not run an old queued command on the replacement port', async () => {
    const { device, port } = await start();
    const writes = port.write.mock.calls.length;
    const oldWrite = expect(device.setOutput(true)).rejects.toMatchObject({ name:'AbortError' });
    const next = new MemoryPort();
    const pending = device.connect(next);
    await advance(200);
    await Promise.all([oldWrite, pending]);
    expect(port.write).toHaveBeenCalledTimes(writes + 1); // graceful end only
    expect([...port.write.mock.calls, ...next.write.mock.calls].some(([bytes]) => bytes[1] === GROUP.WRITE)).toBe(false);
    expect(device.sessionNumber).toBe(2);
  });

  it.each([0, 100, 325])('protects a read-only monitor replacing recovery after %i ms', async ms => {
    const { device, port } = await start();
    port.lost();
    if (ms) await advance(ms);
    const opens = port.open.mock.calls.length;
    const incoming = {...emptyDeviceState(), connected:true, info:{modelName:'local'}};
    device.monitor(incoming, false);
    await advance(4000);
    expect(port.open).toHaveBeenCalledTimes(opens);
    expect(port.close).toHaveBeenCalledTimes(opens);
    expect(device.sessionNumber).toBe(1);
    expect(device.getState().info.modelName).toBe('local');
    expect(device.readOnly).toBe(true);
    await expect(device.setOutput(true)).rejects.toThrow('只读');
  });
});
