import { describe, expect, it } from 'vitest';
import { fmtCurrSplit, fmtEnergy, fmtPowerSplit, fmtScaled, fmtVolt2 } from './format';

describe('meter formatting', () => {
  it('carries into the integer part before padding', () => {
    expect(fmtVolt2(3.999)).toBe('4.00');
    expect(fmtCurrSplit(1.9999)).toEqual(['2.000', 'A']);
    expect(fmtCurrSplit(0.0019999)).toEqual(['2.000', 'mA']);
    expect(fmtEnergy(9.9999)).toBe('0010.000');
    expect(fmtEnergy(-0.9999)).toBe('-0001.000');
  });

  it('keeps zero and normal readings in their conventional units', () => {
    expect(fmtCurrSplit(0)).toEqual(['0.000', 'mA']);
    expect(fmtCurrSplit(0.125)).toEqual(['125.000', 'mA']);
    expect(fmtCurrSplit(0.5)).toEqual(['0.500', 'A']);
    expect(fmtPowerSplit(0)).toEqual(['0.00', 'W']);
    expect(fmtPowerSplit(1.244)).toEqual(['1.24', 'W']);
    expect(fmtPowerSplit(0.0012)).toEqual(['1.20', 'mW']);
    expect(fmtScaled(0.01, 'mA', 3)).toEqual(['0.010', 'mA']);
    expect(fmtScaled(0.001, 'V', 4)).toEqual(['0.0010', 'V']);
  });

  it('avoids false zero and excess digits for small current, power and integrals', () => {
    expect(fmtCurrSplit(9.13863e-8)).toEqual(['0.0914', 'µA']);
    expect(fmtPowerSplit(3.65545e-7)).toEqual(['0.366', 'µW']);
    expect(fmtScaled(1.10515e-6, 'mWh', 4)).toEqual(['0.00111', 'µWh']);
    expect(fmtScaled(2.76287e-7, 'mAh', 4)).toEqual(['0.000276', 'µAh']);
    expect(fmtScaled(-0.000036666, 'mA', 2)).toEqual(['-0.0367', 'µA']);
  });

  it('keeps invalid readings distinct from measured zero', () => {
    expect(fmtEnergy(undefined)).toBe('--');
    expect(fmtEnergy(0)).toBe('0000.000');
    expect(fmtPowerSplit(undefined)).toEqual(['--', 'W']);
    expect(fmtCurrSplit(NaN)).toEqual(['--.---', 'A']);
    expect(fmtScaled(Infinity, 'mWh', 4)).toEqual(['—', 'mWh']);
  });
});
