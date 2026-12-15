// Device controller: owns the serial transport, runs the session/init sequence,
// parses incoming frames into a DeviceState and exposes safe command methods.

import { GROUP, HEADER_RX, HEADER_TX, REG, SNAPSHOT_LEN, baudCode } from '../protocol/const';
import { decodeRx, decodeSnapshot } from '../protocol/decode';
import { encodeFrame, float32Bytes, hex, parseFrame, type Frame } from '../protocol/frame';
import { FrameParser } from '../protocol/parser';
import { emptyDeviceState, type DeviceState } from '../protocol/types';
import type { SerialTransport } from '../serial/transport';
import { t } from '../i18n';
import { isCaptureRate, type CaptureRate } from '../power/rates';
import { MeasurementPoller } from './polling';

export type LogLevel = 'tx' | 'rx' | 'info' | 'warn' | 'error';
export interface LogEntry {
  t: number;
  level: LogLevel;
  text: string;
  frame?: Uint8Array;
}

export interface DeviceEvents {
  state: (s: DeviceState) => void;
  display: (s: DeviceState) => void; // coalesce fast C3 refreshes without dropping data events
  log: (e: LogEntry) => void;
  error: (err: Error) => void;
  measurement: (s: DeviceState) => void; // exactly one validated C3 voltage/current pair
  telemetry: (s: DeviceState) => void; // emitted on every decoded push
  closed: (reason: string) => void;
}


export class DeviceController {
  private parser = new FrameParser();
  private state: DeviceState = emptyDeviceState();
  private transport: SerialTransport | null = null;
  private listeners: { [K in keyof DeviceEvents]: Set<DeviceEvents[K]> } = {
    state: new Set(),
    display: new Set(),
    log: new Set(),
    error: new Set(),
    measurement: new Set(),
    telemetry: new Set(),
    closed: new Set(),
  };
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly epochMs = Date.now() - performance.now();
  private lastGroupTs = 0;
  private rxSeen = false;
  private snapResolve: (() => void) | null = null;
  private rateHz: CaptureRate = 0;
  private poller?: MeasurementPoller;
  private displayTimer?: ReturnType<typeof setTimeout>;

  get targetRate(): CaptureRate { return this.rateHz; }

  constructor(private readonly baud = 115200) {}

  get baudRate(): number {
    return this.baud;
  }

  /** subscribe to an event; returns an unsubscribe function */
  on<K extends keyof DeviceEvents>(ev: K, fn: DeviceEvents[K]): () => void {
    this.listeners[ev].add(fn);
    return () => this.listeners[ev].delete(fn);
  }

  private emit<K extends keyof DeviceEvents>(ev: K, arg: Parameters<DeviceEvents[K]>[0]): void {
    for (const fn of [...this.listeners[ev]]) {
      (fn as (a: typeof arg) => void)(arg);
    }
  }

  getState(): DeviceState {
    return this.state;
  }

  isOpen(): boolean {
    return this.state.connected;
  }

  // A local monitor only mirrors decoded readings, never a writable transport.
  private monitoring = false;
  private session = 0;
  /** Changes on explicit USB / WS connections only, not automatic transport recovery. */
  get sessionNumber(): number { return this.session; }
  get readOnly(): boolean { return this.monitoring; }

  // Batch readers deliver every measurement quietly, then refresh the UI once per batch.
  monitor(state: DeviceState, measured: boolean, quiet = false): void {
    if (!this.monitoring) {
      if (this.transport && !this.recovering) throw Error('当前已通过其他方式连接');
      this.invalidate();
      if (this.transport) void this.enqueue(() => this.release());
    }
    this.monitoring = state.connected;
    Object.assign(this.state, state);
    if (!quiet) this.emitState();
    if (measured) {
      this.emit('measurement', this.state);
      if (!quiet) this.emit('telemetry', this.state);
    }
  }

  // ---------- lifecycle ----------

  // Invalidate callbacks synchronously, but let any outstanding native open/close
  // finish before another lifecycle operation can claim the same physical port.
  private lifecycle = Promise.resolve();
  private owner = new AbortController();
  private recovering = false;
  private recoveredOnce = false;
  private activeSignal?: AbortSignal;

  private invalidate(): AbortSignal {
    this.stopPolling();
    this.owner.abort();
    this.owner = new AbortController();
    this.snapResolve?.();
    this.snapResolve = null;
    return this.owner.signal;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.lifecycle.then(task);
    this.lifecycle = result.then(() => undefined, () => undefined);
    return result;
  }

  async connect(transport: SerialTransport, rateHz: CaptureRate = 0): Promise<DeviceState> {
    if (this.monitoring) throw Error('请先断开本机只读会话');
    if (!isCaptureRate(rateHz) || (rateHz && transport.kind !== 'webserial')) throw Error(t('conn.rateUnsupported'));
    const signal = this.invalidate();
    return this.enqueue(async () => {
      signal.throwIfAborted();
      await this.release();
      signal.throwIfAborted();
      this.recoveredOnce = false;
      this.rateHz = rateHz;
      try {
        await this.openTransport(transport, signal, false);
      } catch (err) {
        if (!signal.aborted) {
          this.state.connected = false;
          this.emitState();
          await this.release();
        }
        throw err;
      }
      return this.state;
    });
  }

  private async openTransport(transport: SerialTransport, signal: AbortSignal, retry: boolean) {
    this.transport = transport;
    this.wireTransport(transport, signal);
    try {
      await transport.open();
    } catch (err) {
      if (!signal.aborted) this.emit('error', err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
    signal.throwIfAborted();
    this.parser = new FrameParser();
    this.lastGroupTs = 0;
    this.rxSeen = false;
    this.writeQueue = Promise.resolve();
    if (!retry) this.session++;
    Object.assign(this.state, emptyDeviceState(), {lastSnapshot: undefined, telemetryPeriodMs: undefined});
    this.state.connected = true;
    this.emitState();
    signal.throwIfAborted();
    this.activeSignal = signal;
    const baud = transport.baudRate || this.baud;
    await this.initSession(baud, signal);
    signal.throwIfAborted();
    await this.ensureTraffic(signal);
    signal.throwIfAborted();
    if (this.rateHz) {
      // First traffic can be E1 alone. Wait for actual model and snapshot replies.
      const until = performance.now() + 1800;
      if (!this.state.lastSnapshot) await this.refreshSnapshot();
      while ((!this.state.info.modelName || !this.state.lastSnapshot) && performance.now() < until) {
        await this.sleep(30, signal);
      }
      signal.throwIfAborted();
      this.startPolling();
    }
  }

  private startPolling(): void {
    if (!this.rateHz || this.poller) return;
    if (this.transport?.kind !== 'webserial' || this.state.info.modelName?.trim() !== 'DPS-150P'
        || !this.state.lastSnapshot) throw Error(t('conn.rateUnsupported'));
    const query = encodeFrame(HEADER_TX, GROUP.READ, REG.MEAS, 0);
    this.poller = new MeasurementPoller(this.rateHz, () => this.sendFrame(query), err => {
      this.log('error', String(err));
      void this.disconnect('poll-failed');
    });
    this.poller.step();
  }

  private stopPolling(): void {
    this.poller?.stop();
    this.poller = undefined;
    clearTimeout(this.displayTimer);
    this.displayTimer = undefined;
  }

  /** attach data handler + diagnostics + auto-recovery to a transport */
  private wireTransport(transport: SerialTransport, signal: AbortSignal): void {
    transport.setDataHandler((data) => {
      if (!signal.aborted && this.transport === transport && this.activeSignal) this.onData(data);
    });
    transport.onError = (err) => {
      if (signal.aborted || this.transport !== transport || !this.activeSignal) return;
      const msg = String(err);
      this.log('error', t('log.serialReadErr').replace('{e}', msg));
      if (/device has been lost|disconnected|failed/i.test(msg)) {
        this.log(
          'warn',
          t('log.readLost'),
        );
        void this.recoverOnce();
      } else {
        this.log('info', t('log.readRetry'));
      }
    };
    transport.onClose = (reason) => {
      if (!signal.aborted && this.transport === transport && this.state.connected && !this.recovering) {
        this.log('warn', t('log.readClosed').replace('{r}', reason));
        if (this.poller) void this.disconnect('read-closed');
      }
    };
  }

  /** A retry keeps the recording identity, but starts with a clean frame parser. */
  private async recoverOnce(): Promise<void> {
    if (this.recovering || !this.transport || !this.state.connected) return;
    if (this.recoveredOnce) {
      await this.disconnect('read-lost');
      return;
    }
    this.recovering = this.recoveredOnce = true;
    const tp = this.transport;
    const signal = this.invalidate();
    await this.enqueue(async () => {
      try {
        signal.throwIfAborted();
        this.log('warn', t('log.autoRecover'));
        this.state.connected = false;
        this.emitState();
        await this.release(false);
        await this.sleep(300, signal);
        await this.openTransport(tp, signal, true);
        if (!this.rxSeen) throw Error(t('log.autoRecoverNoData'));
        this.log('info', t('log.autoRecovered'));
      } catch (err) {
        if (signal.aborted) return;
        this.log('error', t('log.autoRecoverFailed').replace('{e}', String(err)));
        this.state.connected = false;
        this.emitState();
        await this.release();
        if (!signal.aborted) this.emit('closed', 'recovery-failed');
      } finally {
        this.recovering = false;
      }
    });
  }

  /** send session enable + init queries */
  private async initSession(baud: number, signal: AbortSignal): Promise<void> {
    const flow = (this.transport as { flowControlUsed?: string } | null)?.flowControlUsed;
    this.log('info', t('log.transportOpen').replace('{kind}', (this.transport as {kind?:string})?.kind ?? '?').replace('{baud}', String(baud)).replace('{fc}', flow ?? '?'));
    // session enable (CMD_1)
    await this.sendFrame(encodeFrame(HEADER_TX, GROUP.SESSION, 0x00, 1));
    // identity query (E1) - DPS-150P replies 1
    await this.sleep(60, signal);
    await this.sendFrame(encodeFrame(HEADER_TX, GROUP.READ, REG.IDENT, 0));
    // commandInit subset: baud announce + info + snapshot (announce with the ACTUAL port baud)
    await this.sleep(80, signal);
    await this.sendFrame(encodeFrame(HEADER_TX, GROUP.BAUD, 0x00, baudCode(baud)));
    await this.sendFrame(encodeFrame(HEADER_TX, GROUP.READ, REG.MODEL_NAME, 0));
    await this.sendFrame(encodeFrame(HEADER_TX, GROUP.READ, REG.HW_VERSION, 0));
    await this.sendFrame(encodeFrame(HEADER_TX, GROUP.READ, REG.FW_VERSION, 0));
    await this.sendFrame(encodeFrame(HEADER_TX, GROUP.READ, REG.SNAPSHOT, 0));
  }

  /** watchdog: retry session enable once, then report; returns whether traffic was seen */
  private async ensureTraffic(signal: AbortSignal): Promise<boolean> {
    const got = await this.waitTraffic(1800, signal);
    if (!got) {
      this.log('warn', t('log.noTraffic'));
      await this.sendFrame(encodeFrame(HEADER_TX, GROUP.SESSION, 0x00, 1));
      const got2 = await this.waitTraffic(1600, signal);
      if (!got2) {
        this.log(
          'warn',
          t('log.noTrafficTip'),
        );
      }
    } else {
      this.log('info', t('log.trafficOk'));
      void this.ensureInfo(signal).catch((err) => {
        if (!signal.aborted) this.log('warn', String(err));
      });
    }
    return this.rxSeen;
  }

  /** re-query device info strings that did not arrive (device occasionally drops one) */
  private async ensureInfo(signal: AbortSignal): Promise<void> {
    await this.sleep(600, signal);
    const want: [number, () => string | undefined][] = [
      [REG.MODEL_NAME, () => this.state.info.modelName],
      [REG.HW_VERSION, () => this.state.info.hwVersion],
      [REG.FW_VERSION, () => this.state.info.fwVersion],
    ];
    for (const [reg, get] of want) {
      if (!this.state.connected) return;
      if (get() !== undefined) continue;
      await this.sendFrame(encodeFrame(HEADER_TX, GROUP.READ, reg, 0));
      await this.sleep(350, signal);
    }
  }

  async disconnect(reason = 'user'): Promise<void> {
    this.monitoring = false;
    const pending = reason === 'user' && this.poller?.pending && this.transport;
    const signal = this.invalidate();
    // Invalidate queued writes immediately. Keep just the final C3 read alive
    // for a bounded time, even when the device never replies.
    const tail = pending && new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); off(); resolve(); };
      const off = this.on('measurement', done);
      const timer = setTimeout(done, 80);
      pending.setDataHandler(data => {
        if (signal.aborted || this.transport !== pending) return;
        this.parser.push(data, frame => {
          if (frame.reg === REG.MEAS) this.onFrame(frame);
        });
      });
    });
    return this.enqueue(async () => {
      if (tail) await tail;
      await this.release();
      if (signal.aborted) return;
      this.state.connected = false;
      this.emitState();
      this.emit('closed', reason);
    });
  }

  private async release(graceful = true): Promise<void> {
    this.stopPolling();
    const tp = this.transport;
    if (!tp) return;
    this.transport = null;
    const enabled = this.activeSignal;
    this.activeSignal = undefined;
    tp.setDataHandler(null);
    tp.onError = tp.onClose = undefined;
    const stats = tp as { rxBytes?: number; rxChunks?: number; readLoops?: number };
    if (typeof stats.rxBytes === 'number') {
      this.log('info', t('log.sessionStats').replace('{rx}', String(stats.rxBytes)).replace('{chunks}', String(stats.rxChunks ?? 0)).replace('{loops}', String(stats.readLoops ?? 1)));
    }
    try {
      await this.writeQueue.catch(() => undefined);
      if (enabled && graceful) {
        const end = encodeFrame(HEADER_TX, GROUP.SESSION, 0, 0);
        this.log('tx', hex(end), end);
        await tp.write(end);
        await this.sleep(30);
      }
    } catch (err) {
      this.log('warn', 'session close error: ' + String(err));
    }
    try {
      await tp.close();
    } catch (err) {
      this.log('warn', t('log.closeOldFailed').replace('{e}', String(err)));
    }
  }

  // ---------- data path ----------

  private onData(data: Uint8Array): void {
    const previous = this.lastGroupTs;
    this.parser.push(data, (f) => this.onFrame(f));
    if (this.lastGroupTs !== previous) this.poller?.step(true);
  }

  /** resolve true as soon as any RX arrives within ms */
  private async waitTraffic(ms: number, signal: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (!this.rxSeen && Date.now() < deadline) await this.sleep(60, signal);
    signal.throwIfAborted();
    return this.rxSeen;
  }

  private onFrame(f: Frame): void {
    if (f.header !== HEADER_RX) return;
    if ((f.reg === REG.MODEL_NAME || f.reg === REG.SNAPSHOT) && f.group !== GROUP.READ) return;
    this.rxSeen = true;
    const measured = f.group === GROUP.READ && f.reg === REG.MEAS && f.len === 12;
    const decoded = decodeRx(f.reg, f.payload);
    if (f.reg === REG.MEAS) {
      if (!measured) return;
      const { telemetry } = decoded;
      if (!telemetry || Object.values(telemetry).some(v => !Number.isFinite(v) || v < 0)) return;
    }
    if (measured) {
      // One timestamp for chart, recorder and power analysis. Multiple frames can
      // share one USB chunk and one browser clock tick. Keep their wire order.
      const now = Math.max(this.epochMs + performance.now(), this.lastGroupTs + 0.001);
      if (this.lastGroupTs) {
        const since = now - this.lastGroupTs;
        if (since > 0 && since < 3000) {
          this.state.telemetryPeriodMs = this.state.telemetryPeriodMs
            ? Math.round(this.state.telemetryPeriodMs * 0.7 + since * 0.3)
            : Math.round(since);
        }
      }
      this.lastGroupTs = now;
    }
    const regHex = f.reg.toString(16).padStart(2, '0');
    this.log('rx', `RX reg=${regHex} len=${f.len}`, frameBytes(f));
    this.applyFrame(f, decoded);
    if (measured) this.emit('measurement', this.state);
    this.emit('telemetry', this.state);
  }

  private applyFrame(f: Frame, r: ReturnType<typeof decodeRx>): void {
    const s = this.state;
    switch (r.kind) {
      case 'telemetry':
        Object.assign(s.telemetry, r.telemetry, { ts: f.reg === REG.MEAS ? this.lastGroupTs : Date.now() });
        break;
      case 'status':
        Object.assign(s.status, r.status);
        break;
      case 'info':
        Object.assign(s.info, r.info);
        break;
      case 'limit':
        Object.assign(s.limits, r.limits);
        break;
      case 'snapshot':
        if (r.snapshot) {
          const snap = decodeSnapshot(r.snapshot);
          Object.assign(s.telemetry, snap.telemetry);
          Object.assign(s.status, snap.status);
          Object.assign(s.limits, snap.limits);
          Object.assign(s.settings, snap.settings);
          Object.assign(s.protections, snap.protections);
          s.presets = snap.presets;
          s.lastSnapshot = r.snapshot;
        }
        break;
      default:
        break;
    }
    if (f.reg !== 0xff || r.kind === 'snapshot') {
      this.emitState(f.reg === REG.MEAS && !!this.poller);
      if (r.snapshot && this.snapResolve) {
        const r2 = this.snapResolve;
        this.snapResolve = null;
        r2();
      }
    }
  }

  private emitState(batch = false): void {
    this.emit('state', this.state);
    if (batch) {
      this.displayTimer ??= setTimeout(() => {
        this.displayTimer = undefined;
        this.emit('display', this.state);
      }, 100);
    } else {
      clearTimeout(this.displayTimer);
      this.displayTimer = undefined;
      this.emit('display', this.state);
    }
  }

  // ---------- TX commands (safe wrappers) ----------

  /** Serialize all writes (avoid interleaving partial commands). */
  private async sendFrame(bytes: Uint8Array): Promise<void> {
    if (this.monitoring) throw Error('本机采样为只读模式');
    const t = this.transport;
    if (!t || !this.activeSignal) throw new Error('not connected');
    const signal = this.activeSignal;
    signal.throwIfAborted();
    if (bytes[1] === GROUP.WRITE) this.poller?.defer(120);
    this.log('tx', hex(bytes), bytes);
    this.writeQueue = this.writeQueue.then(async () => {
      signal.throwIfAborted();
      if (this.transport !== t || this.monitoring || !this.activeSignal) throw Error('connection changed');
      try {
        await t.write(bytes);
      } catch (err) {
        this.emit('error', err instanceof Error ? err : new Error(String(err)));
        throw err;
      }
    });
    await this.writeQueue;
    signal.throwIfAborted();
  }

  async setVoltage(v: number): Promise<void> {
    const max = this.state.limits.maxVoltage ?? Infinity;
    const clamped = Math.min(v, max);
    if (clamped !== v) this.log('warn', t('log.voltageClamped').replace('{v}', String(v)).replace('{max}', String(max)));
    await this.sendFrame(encodeFrame(HEADER_TX, GROUP.WRITE, REG.SET_VOLTAGE, float32Bytes(clamped)));
    await this.sleep(40);
    await this.readAndWaitSnapshot();
  }

  async setCurrent(a: number): Promise<void> {
    const max = this.state.limits.maxCurrent ?? Infinity;
    const clamped = Math.min(a, max);
    if (clamped !== a) this.log('warn', t('log.currentClamped').replace('{a}', String(a)).replace('{max}', String(max)));
    await this.sendFrame(encodeFrame(HEADER_TX, GROUP.WRITE, REG.SET_CURRENT, float32Bytes(clamped)));
    await this.sleep(40);
    await this.readAndWaitSnapshot();
  }

  async setOutput(run: boolean): Promise<void> {
    await this.sendFrame(encodeFrame(HEADER_TX, GROUP.WRITE, REG.OUTPUT, run ? 1 : 0));
    await this.sleep(80);
    await this.readAndWaitSnapshot();
  }

  async setProtection(reg: number, value: number): Promise<void> {
    await this.sendFrame(encodeFrame(HEADER_TX, GROUP.WRITE, reg, float32Bytes(value)));
    await this.sleep(60);
    await this.readAndWaitSnapshot();
  }

  async setBrightness(v: number): Promise<void> {
    await this.sendFrame(encodeFrame(HEADER_TX, GROUP.WRITE, REG.BRIGHTNESS, Math.round(v)));
    await this.sleep(60);
    await this.readAndWaitSnapshot();
  }

  async setVolume(v: number): Promise<void> {
    await this.sendFrame(encodeFrame(HEADER_TX, GROUP.WRITE, REG.VOLUME, Math.round(v)));
    await this.sleep(60);
    await this.readAndWaitSnapshot();
  }

  async setMetering(on: boolean): Promise<void> {
    await this.sendFrame(encodeFrame(HEADER_TX, GROUP.WRITE, REG.METERING, on ? 1 : 0));
    await this.sleep(60);
  }

  /** Session lock switch: locked=true sends CMD_1 (session enabled, panel may be locked); false sends CMD_2 (session closed, panel operable). */
  async setPanelLock(locked: boolean): Promise<void> {
    const signal = this.activeSignal;
    if (!locked) this.stopPolling();
    await this.sendFrame(encodeFrame(HEADER_TX, GROUP.SESSION, 0x00, locked ? 1 : 0));
    await this.sleep(60, signal);
    if (locked) {
      await this.readAndWaitSnapshot();
      signal?.throwIfAborted();
      this.startPolling();
    }
  }

  /** write a preset slot (M1..M6). Note: does NOT change the main setpoint. */
  async setPreset(n: number, voltage: number, current: number): Promise<void> {
    await this.sendFrame(encodeFrame(HEADER_TX, GROUP.WRITE, REG.presetVoltage(n), float32Bytes(voltage)));
    await this.sendFrame(encodeFrame(HEADER_TX, GROUP.WRITE, REG.presetCurrent(n), float32Bytes(current)));
    await this.sleep(80);
    await this.readAndWaitSnapshot();
  }

  /** official "load preset" behaviour: write slot AND mirror into main setpoint */
  async loadPreset(n: number): Promise<void> {
    const p = this.state.presets[n - 1];
    if (!p) throw new Error(`preset ${n} out of range`);
    await this.setVoltage(p.voltage);
    await this.setCurrent(p.current);
  }

  /** full snapshot refresh (fire-and-forget if caller just wants state pulled) */
  async refreshSnapshot(): Promise<void> {
    await this.sendFrame(encodeFrame(HEADER_TX, GROUP.READ, REG.SNAPSHOT, 0));
  }

  /** Register a waiter for the "next snapshot arrival", so state is the device's latest value when a write returns. */
  private expectSnapshot(timeoutMs = 900): Promise<void> {
    if (this.snapResolve) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.snapResolve = resolve;
      setTimeout(() => {
        if (this.snapResolve === resolve) this.snapResolve = null;
        resolve();
      }, timeoutMs);
    });
  }
  /** Send a snapshot read and wait for it to actually apply (eliminates the flipping caused by reading stale values). */
  private async readAndWaitSnapshot(): Promise<void> {
    const signal = this.activeSignal;
    const poller = this.poller;
    if (poller) poller.paused = true;
    try {
      const p = this.expectSnapshot();
      await this.refreshSnapshot();
      await p;
      signal?.throwIfAborted();
    } finally {
      if (poller) {
        poller.paused = false;
        poller.step();
      }
    }
  }

  // ---------- helpers ----------

  private log(level: LogLevel, text: string, frame?: Uint8Array): void {
    const e: LogEntry = { t: Date.now(), level, text, frame };
    this.emit('log', e);
    if (level === 'error') {
      this.emit('error', new Error(text));
    }
  }

  private sleep(ms: number, signal = this.activeSignal): Promise<void> {
    if (!signal) return new Promise(resolve => setTimeout(resolve, ms));
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', abort);
        resolve();
      }, ms);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

}

function frameBytes(f: Frame): Uint8Array {
  const out = new Uint8Array(f.payload.length + 5);
  out[0] = f.header;
  out[1] = f.group;
  out[2] = f.reg;
  out[3] = f.len;
  out.set(f.payload, 4);
  out[out.length - 1] = f.chk;
  return out;
}

export { SNAPSHOT_LEN, parseFrame };
