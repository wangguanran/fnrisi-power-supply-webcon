import type { DeviceState } from '../../src/protocol/types';
import type { PowerPoint } from '../../src/power/stats';
import type { PowerSource } from '../../src/power/tools';
import { randomUUID } from 'node:crypto';
import { MAX_CAPTURE_POINTS, isCaptureRate, type CaptureRate } from '../../src/power/rates';
import { capture } from './device';
import { findPort } from './port';

export class LocalSession {
  private task?: Promise<void>;
  private abort?: AbortController;
  private state?: DeviceState;
  private points: PowerPoint[] = [];
  private updatedAt = 0;
  private error = '';
  private id = '';
  private opening = false;
  private pendingId = '';
  private source = '尚未采集';
  private rateHz: CaptureRate = 0;
  private pendingRate: CaptureRate = 0;

  constructor(private readonly log: (message: string) => void = console.error) {}

  snapshot(): PowerSource {
    return {source: this.source, sessionId:this.id, points: this.points, live: Boolean(this.state?.connected && this.task), updatedAt: this.updatedAt};
  }
  status() {
    const {live, source, updatedAt} = this.snapshot();
    const count = this.points.length;
    const duration = count > 1 ? this.points[count - 1].t - this.points[0].t : 0;
    return {
      id: this.id, pendingId: this.opening ? this.pendingId : undefined, opening: this.opening,
      live, source, count, updatedAt, error: this.error,
      rateHz: this.opening ? this.pendingRate : this.rateHz,
      receivedHz: !this.opening && duration > 0 ? (count - 1) / duration : null,
    };
  }
  read(id: string, offset: number) {
    const start = id === this.id && offset <= this.points.length ? offset : 0;
    const state = this.state && { ...this.state, lastSnapshot: undefined };
    return {...this.status(), state, start, lastTime: this.points.at(-1)?.t, points:this.points.slice(start, start+5000)};
  }
  async start(rateHz: CaptureRate = 0) {
    if (!isCaptureRate(rateHz)) throw Error('不支持的采样频率');
    if (this.task || this.opening) throw Error('已有采集会话');
    this.pendingRate = rateHz;
    this.opening = true;
    this.pendingId = randomUUID();
    this.error = '';
    const abort = this.abort = new AbortController();
    try {
      const port = await findPort(process.env.DPS_PORT);
      if (abort.signal.aborted) throw Error('连接取消');
      let ready = false;
      const confirm = (state: DeviceState) => {
        if (!state.connected) return;
        this.points = [];
        this.id = this.pendingId;
        this.rateHz = rateHz;
        this.source = (state.info.modelName ?? 'DPS-150') + ' · 本机 USB · '+(rateHz ? rateHz+' Hz · ' : '')+new Date().toLocaleString('zh-CN',{hour12:false});
        this.updatedAt = 0;
        ready = true;
        this.opening = false;
      };
      this.task = capture({
        port, rateHz, baud: Number(process.env.DPS_BAUD ?? 115200), signal: abort.signal, log:this.log,
        onState: state => {
          if (!ready) confirm(state);
          if (ready) this.state = state;
        },
        onPoint: point => {
          if (!ready) return;
          this.updatedAt = Date.now();
          this.points.push(point);
          if (this.points.length >= MAX_CAPTURE_POINTS) {
            this.error = '已达到本机采集上限 ' + MAX_CAPTURE_POINTS + ' 点，记录已保留，请导出';
            abort.abort();
          }
        },
      }).catch(e => {
        this.error = e instanceof Error ? e.message : '采集失败';
        this.log(this.error);
      }).finally(() => {
        this.opening = false;
        this.task = undefined;
        if (this.state) this.state.connected = false;
      });
    } catch (e) {
      this.opening = false;
      this.error = (e as Error).message;
      throw e;
    }
  }
  async stop(expectedId?: string) {
    if (expectedId !== undefined && (!expectedId || expectedId !== (this.opening ? this.pendingId : this.id))) {
      throw Error('采集会话已切换，未停止其他会话');
    }
    this.abort?.abort();
    await this.task;
  }
}
