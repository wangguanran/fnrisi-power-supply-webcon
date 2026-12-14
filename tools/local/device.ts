import { setTimeout as delay } from 'node:timers/promises';
import { SerialPort } from 'serialport';
import { BAUDS, GROUP, HEADER_RX, HEADER_TX, REG } from '../../src/protocol/const';
import { decodeRx, decodeSnapshot } from '../../src/protocol/decode';
import { encodeFrame, type Frame } from '../../src/protocol/frame';
import { FrameParser } from '../../src/protocol/parser';
import { emptyDeviceState, type DeviceState } from '../../src/protocol/types';
import type { PowerPoint } from '../../src/power/stats';
import { isCaptureRate, type CaptureRate } from '../../src/power/rates';

export interface CaptureOptions {
  port: string;
  baud: number;
  rateHz?: CaptureRate;
  signal: AbortSignal;
  onState: (s: DeviceState) => void;
  onPoint: (p: PowerPoint) => void;
  log: (message: string) => void;
}

const queries = [REG.IDENT, REG.MODEL_NAME, REG.HW_VERSION, REG.FW_VERSION, REG.SNAPSHOT] as const;
type Command = 'begin' | 'end' | (typeof queries)[number] | typeof REG.MEAS;

// No register writes, baud announce, or caller-provided command bytes.
function commandFrame(command: Command): Uint8Array {
  if (command === 'begin' || command === 'end')
    return encodeFrame(HEADER_TX, GROUP.SESSION, 0, Number(command === 'begin'));
  if (command !== REG.MEAS && !queries.includes(command)) throw new Error('拒绝发送非查询指令');
  return encodeFrame(HEADER_TX, GROUP.READ, command, 0);
}

type Done = (err?: Error | null) => void;
function operation(run: (done: Done) => void): Promise<void> {
  return new Promise((resolve, reject) => run(err => err ? reject(err) : resolve()));
}

/** Hold a single exclusive session until cancelled. Never reconnect implicitly. */
export async function capture({ port, baud, rateHz = 0, signal, onState, onPoint, log }: CaptureOptions): Promise<void> {
  if (signal.aborted) return;
  if (!isCaptureRate(rateHz)) throw new Error('不支持的采样频率');
  if (!BAUDS.some(n => n === baud)) throw new Error('不支持的波特率');
  const serial = new SerialPort({ path: port, baudRate: baud, autoOpen: false, lock: true });
  const parser = new FrameParser();
  const state = emptyDeviceState();
  let tx = 0, rx = 0, points = 0, session = false;
  let first: bigint | undefined, last: bigint | undefined;
  let watch: ReturnType<typeof setTimeout> | undefined;
  let nextPoll: ReturnType<typeof setTimeout> | undefined;
  let writing: Promise<void> | undefined;
  let initialized = false, waiting = false, polls = 0;
  let failure: Error | undefined;
  let stopped = false;
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  function stop(err?: Error) {
    if (stopped) return;
    stopped = true;
    failure = err;
    finish();
  }
  const abort = () => stop();

  async function send(command: Command) {
    if (!serial.isOpen) throw new Error('串口已关闭');
    const frame = commandFrame(command);
    await operation(cb => serial.write(frame, cb));
    tx++;
  }

  // One timer per actual request. No timer runs while an overdue C3 is pending.
  // A valid push and a solicited reply have the same frame and no request ID.
  function poll() {
    if (!rateHz || stopped || !initialized || !state.connected || nextPoll || waiting || writing) return;
    waiting = true;
    polls++;
    nextPoll = setTimeout(() => {
      nextPoll = undefined;
      poll();
    }, 1000 / rateHz);
    writing = send(REG.MEAS).catch(stop).finally(() => {
      writing = undefined;
      poll();
    });
  }

  function receive(frame: Frame) {
    if (stopped || !session || frame.header !== HEADER_RX || frame.group !== GROUP.READ || !frame.checksumOk) return;
    rx++;
    const { reg, payload } = frame;
    const r = decodeRx(reg, payload);
    if (r.kind === 'unknown') return;
    if (reg === REG.MODEL_NAME) {
      const model = r.info?.modelName?.trim();
      if (model !== 'DPS-150P' && model !== 'DPS-150') {
        stop(new Error('设备型号不匹配，未识别为 DPS-150P 或 DPS-150'));
        return;
      }
      if (rateHz && model !== 'DPS-150P') {
        stop(new Error('主动查询仅支持 DPS-150P，请切换到自动推送'));
        return;
      }
      state.info.modelName = model;
    } else if (r.snapshot) {
      const { settings, status, telemetry, limits, presets, protections } = decodeSnapshot(r.snapshot);
      Object.assign(state, { settings, status, telemetry, limits, presets, protections, lastSnapshot: r.snapshot.slice() });
    } else if (r.telemetry) {
      const values = Object.values(r.telemetry);
      if (!values.length || !values.every(Number.isFinite)) return;
      if (reg === REG.MEAS && values.some(n => n < 0)) return;
      Object.assign(state.telemetry, r.telemetry);
    } else if (r.info && payload.length) {
      Object.assign(state.info, r.info);
    } else if (r.status && payload.length === 1) {
      Object.assign(state.status, r.status);
    } else if (r.limits && Object.values(r.limits).every(Number.isFinite)) {
      Object.assign(state.limits, r.limits);
    } else return;

    // A default emptyDeviceState would otherwise incorrectly imply STOP.
    if (!state.info.modelName || !state.lastSnapshot) return;
    if (!state.connected) {
      state.connected = true;
      log(`已识别 ${state.info.modelName}，FF 快照已收到，输出 ${state.status.output}`);
    }
    if (reg === REG.MEAS && payload.length === 12) {
      waiting = false;
      const now = process.hrtime.bigint();
      if (last !== undefined && now <= last) return;
      first ??= now;
      if (last !== undefined) state.telemetryPeriodMs = Math.round(Number(now - last) / 1e6);
      last = now;
      state.telemetry.ts = Date.now();
      watch?.refresh();
      points++;
      onPoint({ t: Number(now - first) / 1e9, v: r.telemetry!.outputVoltage!, ma: r.telemetry!.outputCurrent! * 1000 });
    }
    onState(structuredClone(state));
  }

  signal.addEventListener('abort', abort, { once: true });
  serial.on('error', stop);
  serial.on('close', () => stop(new Error('串口意外断开')));
  serial.on('data', (chunk: Uint8Array) => {
    // Parse the whole chunk first. A second frame in this chunk cannot be
    // the answer to a request we have not sent yet.
    try { parser.push(chunk, receive); poll(); }
    catch (err) { stop(err instanceof Error ? err : new Error(String(err))); }
  });
  try {
    await operation(cb => serial.open(cb));
    if (!stopped) {
      session = true;
      watch = setTimeout(() => {
        const missing = !state.info.modelName ? '设备型号' : !state.lastSnapshot ? 'FF 快照' : '有效 C3 采样';
        stop(new Error(`5 秒未收到${missing}，已停止采集`));
      }, 5000);
      await send('begin');
      for (let attempt = 0; attempt < 3 && !stopped; attempt++) {
        const missing = queries.filter(reg => {
          switch (reg) {
            case REG.IDENT: return state.info.ident === undefined;
            case REG.MODEL_NAME: return !state.info.modelName;
            case REG.HW_VERSION: return !state.info.hwVersion;
            case REG.FW_VERSION: return !state.info.fwVersion;
            case REG.SNAPSHOT: return !state.lastSnapshot;
          }
        });
        if (!missing.length) break;
        for (const reg of missing) {
          await Promise.race([done, delay(80)]);
          if (stopped) break;
          await send(reg);
        }
        await Promise.race([done, delay(450)]);
      }
      initialized = true;
      poll();
      await done;
    }
    if (failure) throw failure;
  } finally {
    stopped = true;
    clearTimeout(watch);
    clearTimeout(nextPoll);
    signal.removeEventListener('abort', abort);
    try {
      await writing;
      if (session && serial.isOpen) {
        await send('end');
        await operation(cb => serial.drain(cb));
      }
    } finally {
      try {
        if (serial.isOpen) await operation(cb => serial.close(cb));
      } finally {
        log(`采集结束 · TX ${tx} 帧 · RX ${rx} 帧 · 主动查询 ${polls} 次 · C3 ${points} 点 · FF ${state.lastSnapshot ? '已获取' : '未获取'}`);
        if (state.connected) onState({ ...state, connected: false });
      }
    }
  }
}
