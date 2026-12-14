import { describe, expect, it } from 'vitest';
import { callTool, tools, type PowerSource } from './tools';

const source: PowerSource = {
  source: '测试采样', live: false, updatedAt: 1234,
  points: [0, 1, 2, 11, 12, 13].map((t, i) => ({ t, v: 4, ma: i * 10 })),
};
const empty = { ...source, points: [] };
const samples = [
  { time_s: 0, voltage_v: 4, current_ma: 10 },
  { time_s: 1, voltage_v: 4, current_ma: 20 },
  { time_s: 4, voltage_v: 4, current_ma: 40 },
];

describe('Power MCP tools', () => {
  it('exposes only read-only analysis, with no mock fallback', () => {
    expect(tools.map(t => t.name)).toEqual(['get_power_summary', 'list_test_stages', 'get_waveform', 'analyze_samples']);
    for (const tool of tools) {
      expect(tool.annotations.readOnlyHint).toBe(true);
      expect(tool.inputSchema.additionalProperties).toBe(false);
      if (tool.name !== 'analyze_samples') expect(() => callTool(tool.name, {}, empty)).toThrow(/连接设备/);
    }
    expect(() => callTool('set_output', {}, source)).toThrow('未知工具');
    expect(() => callTool('get_power_summary', {}, { ...empty, live: true })).toThrow('采样点不足');
  });

  it('keeps timestamps and identifies actual gaps, without inventing workload labels', () => {
    const result = callTool('list_test_stages', {}, source);
    expect(result).toMatchObject({
      source: source.source, live: false, updated_at_ms: 1234, gap_threshold_s: 3,
      stages: [
        { name: '采样段 1', start_s: 0, end_s: 2, sample_count: 3, gap_before_s: 0 },
        { name: '采样段 2', start_s: 11, end_s: 13, sample_count: 3, gap_before_s: 9 },
      ],
    });
    expect(result.warning).toBeTruthy();
    const summary = callTool('get_power_summary', { start_s: 0.5, end_s: 1.5 }, { ...source, live: true });
    expect(summary).toMatchObject({ average_power_mw: 40, sample_count: 1, live: true });
    expect(summary.warning).toBeUndefined();
    expect(callTool('get_power_summary', { start_s: 3, end_s: 4 }, source).warning).toBeTruthy();
  });

  it('pages only recorded points inside the requested window', () => {
    const range = { start_s: 0.1, end_s: 11, limit: 2 };
    expect(callTool('get_waveform', range, source)).toMatchObject({
      sample_count: 3, offset: 0, next_offset: 2,
      samples: [{ time_s: 1, power_mw: 40 }, { time_s: 2, power_mw: 80 }],
    });
    expect(callTool('get_waveform', { ...range, offset: 2 }, source)).toMatchObject({
      offset: 2, next_offset: null, samples: [{ time_s: 11, current_ma: 30 }],
    });
    expect(callTool('get_waveform', { start_s: 3, end_s: 4 }, source)).toMatchObject({
      sample_count: 0, next_offset: null, samples: [],
    });
  });

  it('integrates provided samples without a connected device', () => {
    expect(callTool('analyze_samples', { samples }, empty)).toMatchObject({
      source: 'provided_samples', live: false, updated_at_ms: null,
      average_power_mw: 105, average_current_ma: 26.25, duration_s: 4, max_gap_s: 3,
    });
    expect(() => callTool('analyze_samples', { samples: [samples[0], samples[0]] }, empty)).toThrow(/晚于/);
  });

  it.each([
    ['get_power_summary', { start_s: 2, end_s: 1 }],
    ['get_power_summary', { start_s: 0, end_s: 30 }],
    ['get_power_summary', { start_s: NaN }],
    ['get_power_summary', { voltage_v: 5 }],
    ['get_waveform', { limit: 201 }],
    ['get_waveform', { offset: 1.1 }],
    ['get_waveform', { offset: 9 }],
    ['list_test_stages', { start_s: 0 }],
    ['analyze_samples', {}],
    ['analyze_samples', { samples: Array(2001).fill(samples[0]) }],
    ['analyze_samples', { samples: [samples[0], { ...samples[1], current_ma: '4' }] }],
    ['analyze_samples', { samples: [samples[0], { ...samples[1], voltage_v: Infinity }] }],
    ['analyze_samples', { samples: [samples[0], { ...samples[1], current_ma: -1 }] }],
  ] as const)('rejects invalid %s arguments', (name, args) => {
    expect(() => callTool(name, args, source)).toThrow();
  });
});
