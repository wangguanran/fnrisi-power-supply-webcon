/** USB measurement query targets, in Hz. Zero keeps the device's normal push mode. */
export const CAPTURE_RATES = [0, 20, 100, 500, 1000] as const;
export type CaptureRate = typeof CAPTURE_RATES[number];

export function isCaptureRate(value: unknown): value is CaptureRate {
  return CAPTURE_RATES.some(rate => rate === value);
}
