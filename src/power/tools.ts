import { summarize, type PowerPoint } from './stats';

export interface PowerSource {
  source: string;
  sessionId?: string;
  points: readonly PowerPoint[];
  live: boolean;
  updatedAt: number;
}

type Schema =
  | { type: 'string'; description: string; minLength:number; maxLength:number }
  | { type: 'number' | 'integer'; minimum: number; maximum: number; description: string }
  | { type: 'array'; minItems: number; maxItems: number; items: Schema }
  | { type: 'object'; properties: Record<string, Schema>; required: string[]; additionalProperties: false };

const object = (properties: Record<string, Schema>, required: string[] = []) =>
  ({ type: 'object' as const, properties, required, additionalProperties: false as const });
const number = (description: string, maximum: number, minimum = 0, type: 'number' | 'integer' = 'number'): Schema =>
  ({ type, minimum, maximum, description });
const session = {
  session_id: {type:'string' as const,description:'限定本机采集会话，避免换源后读错数据',minLength:1,maxLength:64},
};
const range = {
  ...session,
  start_s: number('起点秒数，默认首个采样点', 1e12),
  end_s: number('终点秒数，默认最新采样点，须大于起点', 1e12),
};
const sample = {
  time_s: number('时间戳，秒，严格递增', 1e12),
  voltage_v: number('电压，伏', 30),
  current_ma: number('电流，毫安', 5100),
};

// The web UI, stdio and HTTP use the same schema and dispatch function.
export const tools = [
  {
    name: 'get_power_summary', title: '计算选区功耗',
    description: '对本机实测数据的指定时间段做梯形积分，计算时间加权平均功率、电流、电压、峰值、能量和电量。留意采样缺口。',
    inputSchema: object(range),
  },
  {
    name: 'list_test_stages', title: '列出测试阶段',
    description: '按本机实测时间戳的间隔划分连续采样段，列出起止秒数、点数和此前的间隙。不推断负载的工作状态。',
    inputSchema: object(session),
  },
  {
    name: 'get_waveform', title: '读取波形采样点',
    description: '按时间顺序读取本机实测原始点。每页至多 200 点，用 next_offset 翻页，建议固定起止时间。',
    inputSchema: object({
      ...range,
      offset: number('选区内的起始索引，默认 0', Number.MAX_SAFE_INTEGER, 0, 'integer'),
      limit: number('每页点数，默认 60', 200, 1, 'integer'),
    }),
  },
  {
    name: 'analyze_samples', title: '分析采样数据',
    description: '仅分析调用者提供的 2 至 2000 个采样点。时间单位为秒，电压为 V，电流为 mA。无需连接设备。',
    inputSchema: object({
      samples: { type: 'array', minItems: 2, maxItems: 2000, items: object(sample, Object.keys(sample)) },
    }, ['samples']),
  },
].map(tool => ({
  ...tool,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}));

function validate(value: unknown, schema: Schema, label: string): void {
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(label + ' 应为对象');
    for (const k of schema.required) if (!Object.hasOwn(value, k)) throw Error(label + ' 缺少 ' + k);
    for (const [key, v] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, key)) throw Error(label + ' 含不支持的参数 ' + key);
      validate(v, schema.properties[key], label + '.' + key);
    }
  } else if (schema.type === 'string') {
    if (typeof value !== 'string' || !value.trim() || value.length > schema.maxLength) throw Error(label + ' 无效');
  } else if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length < schema.minItems || value.length > schema.maxItems) {
      throw Error('请提供 ' + schema.minItems + ' 至 ' + schema.maxItems + ' 个采样点');
    }
    for (let i = 0; i < value.length; i++) validate(value[i], schema.items, '第 ' + (i + 1) + ' 个采样点');
  } else if (typeof value !== 'number' || !Number.isFinite(value) || value < schema.minimum || value > schema.maximum
    || (schema.type === 'integer' && !Number.isInteger(value))) {
    throw Error(label + ' 需要 ' + schema.minimum + ' 至 ' + schema.maximum + ' 范围的' + (schema.type === 'integer' ? '整数' : '数值'));
  }
}

/** A lower median avoids treating a lone long gap as the normal sample period. */
export function gapThreshold(points: readonly PowerPoint[]): number {
  const gaps: number[] = [];
  for (let i = 1; i < points.length; i++) gaps.push(points[i].t - points[i - 1].t);
  gaps.sort((a, b) => a - b);
  return Math.max(2, 3 * (gaps[Math.floor((gaps.length - 1) / 2)] ?? 0));
}

function stages(points: readonly PowerPoint[], threshold: number) {
  const result = [];
  let begin = 0;
  for (let i = 1; i <= points.length; i++) {
    if (i < points.length && points[i].t - points[i - 1].t <= threshold) continue;
    result.push({
      name: '采样段 ' + (result.length + 1),
      start_s: points[begin].t, end_s: points[i - 1].t, sample_count: i - begin,
      gap_before_s: begin === 0 ? 0 : points[begin].t - points[begin - 1].t,
    });
    begin = i;
  }
  return result;
}

interface Args {
  session_id?: string;
  start_s?: number;
  end_s?: number;
  limit?: number;
  offset?: number;
  samples: { time_s: number; voltage_v: number; current_ma: number }[];
}

export function callTool(name: string, args: unknown, source: PowerSource): Record<string, unknown> {
  const tool = tools.find(t => t.name === name);
  if (!tool) throw Error('未知工具');
  validate(args, tool.inputSchema, '参数');
  const { session_id, start_s, end_s, limit = 60, offset = 0, samples } = args as Args;
  const provided = name === 'analyze_samples';
  if (session_id !== undefined && source.sessionId !== session_id) throw Error('采集会话已改变，请在原页面重新选择波形');
  const points = provided ? samples.map(p => ({ t: p.time_s, v: p.voltage_v, ma: p.current_ma })) : source.points;
  if (points.length < 2) {
    throw Error(source.live ? '采样点不足，请等待至少两个有效测量帧' : '暂无可用采样，请连接设备或载入实测记录');
  }

  const summary = summarize(points, start_s, end_s);
  const threshold = gapThreshold(points);
  const meta = {
    source: provided ? 'provided_samples' : source.source,
    ...(!provided && source.sessionId ? {session_id:source.sessionId} : {}),
    live: !provided && source.live,
    updated_at_ms: provided ? null : source.updatedAt,
    start_s: summary.start_s, end_s: summary.end_s, sample_count: summary.sample_count,
    gap_threshold_s: threshold,
    ...(summary.max_gap_s > threshold
      ? { warning: '存在长采样间隔。时间加权统计包含间隙的插值估计，建议分段分析。' } : {}),
  };
  if (name === 'list_test_stages') {
    return { ...meta, duration_s: summary.duration_s, stages: stages(points, threshold) };
  }
  if (name === 'get_waveform') {
    if (offset > summary.sample_count) throw Error('offset 超出选区采样点数');
    const first = points.findIndex(p => p.t >= summary.start_s) + offset;
    const count = Math.min(limit, summary.sample_count - offset);
    const rows = points.slice(first, first + count).map(p => ({
      time_s: p.t, voltage_v: p.v, current_ma: p.ma, power_mw: p.v * p.ma,
    }));
    return { ...meta, offset, next_offset: offset + count < summary.sample_count ? offset + count : null, samples: rows };
  }
  return { ...meta, ...summary };
}
