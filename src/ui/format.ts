// Numeric presentation only. Preserve unrounded measurements for storage and integration.

export type FmtField =
  | 'vin' | 'vout' | 'iout' | 'pout' | 'temp'
  | 'setv' | 'seta' | 'ah' | 'wh' | 'ovp' | 'ocp' | 'opp' | 'otp' | 'lvp';

export const FIELD_DEC: Record<FmtField, number> = {
  vin: 2, vout: 2, iout: 3, pout: 2, temp: 1,
  setv: 2, seta: 3, ah: 3, wh: 3,
  ovp: 2, ocp: 3, opp: 1, otp: 0, lvp: 2,
};

export function fmtField(v: number | undefined, field: FmtField): string {
  if (v === undefined || !Number.isFinite(v)) return '--';
  const dec = FIELD_DEC[field] ?? 3;
  const fixed = v.toFixed(dec);
  const trimmed = fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed;
  return trimmed === '' ? '0' : trimmed;
}

/** Voltage display: 2 decimals, no leading zero in the integer part (e.g. 5.00 / 19.86; not 05.00). */
export function fmtVolt2(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return '--.--';
  return v.toFixed(2);
}

/** Display small milli-unit readings in micro-units with at most three significant digits. */
export function fmtScaled(value: number, unit: string, digits: number): [string, string] {
  if (!Number.isFinite(value)) return ['—', unit];
  if (value !== 0 && Math.abs(value) < 0.01 && /^m[AW]h?$/.test(unit)) {
    return [String(Number((value * 1000).toPrecision(3))), 'µ' + unit.slice(1)];
  }
  return [value.toFixed(digits), unit];
}

/** Input in amperes. */
export function fmtCurrSplit(v: number | undefined): [string, string] {
  if (v === undefined || !Number.isFinite(v)) return ['--.---', 'A'];
  if (Math.abs(v) < 0.5) return fmtScaled(v * 1000, 'mA', 3);
  return [v.toFixed(3), 'A'];
}

/** Input in watts. Keep the normal W display above its 0.01 W increment. */
export function fmtPowerSplit(v: number | undefined): [string, string] {
  if (v === undefined || !Number.isFinite(v)) return ['--', 'W'];
  if (v !== 0 && Math.abs(v) < 0.01) return fmtScaled(v * 1000, 'mW', 2);
  return [v.toFixed(2), 'W'];
}

/** Energy/capacity: 0000.000 */
export function fmtEnergy(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return '--';
  return (v < 0 ? '-' : '') + Math.abs(v).toFixed(3).padStart(8, '0');
}

/** Seconds -> 00:00:00 (allows overflow beyond 24h) */
export function fmtClock(totalSec: number): string {
  if (!Number.isFinite(totalSec) || totalSec < 0) return '00:00:00';
  const s = Math.floor(totalSec % 60);
  const m = Math.floor((totalSec / 60) % 60);
  const h = Math.floor(totalSec / 3600);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(h)}:${p(m)}:${p(s)}`;
}

/** Record duration/session etc. converted from ms */
export function fmtClockMs(ms: number): string {
  return fmtClock(ms / 1000);
}
