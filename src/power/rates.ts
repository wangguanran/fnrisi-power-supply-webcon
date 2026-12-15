/** USB measurement query targets, in Hz. Zero keeps the device's normal push mode. */
export const CAPTURE_RATES = [0, 20, 100, 500, 1000] as const;
export type CaptureRate = typeof CAPTURE_RATES[number];
// Ten minutes at 1 kHz, with headroom for asynchronous device pushes.
export const MAX_CAPTURE_POINTS = 660_000;

export function isCaptureRate(value: unknown): value is CaptureRate {
  return CAPTURE_RATES.some(rate => rate === value);
}
