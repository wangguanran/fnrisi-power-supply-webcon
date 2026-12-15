import type { CaptureRate } from '../power/rates';

/** One Web Serial session. A valid C3 push and a reply have the same wire format.
 * Wait for a measurement and write completion, skipping any missed intervals. */
export class MeasurementPoller {
  private timer?: ReturnType<typeof setTimeout>;
  private nextAt = 0;
  private waiting = false;
  private writing = false;
  private stopped = false;
  paused = false;
  get pending(): boolean { return this.waiting && !this.stopped; }

  constructor(
    private readonly hz: Exclude<CaptureRate, 0>,
    private readonly query: () => Promise<void>,
    private readonly failed: (error: unknown) => void,
  ) {}

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  // Leave the bus free for a control command and its snapshot readback.
  defer(ms: number) {
    this.nextAt = Math.max(this.nextAt, performance.now() + ms);
  }

  /** Call once after parsing a whole chunk, never between two buffered frames. */
  step(measured = false) {
    if (measured) this.waiting = false;
    if (this.stopped || this.paused || this.writing || this.waiting || this.timer !== undefined) return;
    const now = performance.now();
    if (now < this.nextAt) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.step();
      }, Math.ceil(this.nextAt - now));
      return;
    }
    this.nextAt = now + 1000 / this.hz;
    this.waiting = this.writing = true;
    void this.query().then(() => {
      this.writing = false;
      this.step();
    }, err => {
      if (!this.stopped) {
        this.stop();
        this.failed(err);
      }
    });
  }
}
