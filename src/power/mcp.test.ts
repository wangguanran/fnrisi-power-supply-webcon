import { describe, expect, it, vi } from 'vitest';
import { checkedSessionArgs } from './mcp';
import { callTool } from './tools';

describe('MCP prompt source binding', () => {
  const args = { start_s: 1.25, end_s: 3.5, offset: 20, limit: 10 };
  const service = { id: 'mine', count: 70 };
  it('binds the selected interval and page to an independently verified session', async () => {
    const check = vi.fn(async () => service);
    const bound = await checkedSessionArgs(args, () => 'mine', check);
    expect(bound).toEqual({ ...args, session_id: 'mine' });
    expect(check).toHaveBeenCalledOnce();
    expect(await checkedSessionArgs({}, () => 'mine', check)).toEqual({ session_id: 'mine' });
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('does not turn browser-only data into a query for the latest local session', async () => {
    const check = vi.fn(async () => service);
    await expect(checkedSessionArgs(args, () => undefined, check)).rejects.toThrow('粘贴 CSV');
    expect(check).not.toHaveBeenCalled();
  });

  it.each([undefined, { id: 'other', count: 5 }, { ...service, opening: true }, { ...service, count: 1 }])(
    'refuses to copy a prompt when session verification fails (%j)', async status => {
      await expect(checkedSessionArgs(args, () => 'mine', async () => status)).rejects.toThrow('未复制提问');
    },
  );

  it('checks that the source did not switch while waiting for the status response', async () => {
    let session = 'mine';
    const pending = checkedSessionArgs(args, () => session, async () => service);
    session = 'other';
    await expect(pending).rejects.toThrow('未复制提问');
  });

  it.each(['get_power_summary', 'get_waveform', 'list_test_stages'])(
    'protects %s if the local capture changes after copying', async name => {
      const source = {
        sessionId: 'mine', source: 'USB', live: true, updatedAt: 2000,
        points: [{ t: 0, v: 4, ma: 10 }, { t: 1, v: 4, ma: 20 }],
      };
      const params = name === 'list_test_stages' ? {} : { start_s: 0, end_s: 1 };
      const bound = await checkedSessionArgs(params, () => source.sessionId, async () => service);
      expect(callTool(name, bound, source)).toMatchObject({ session_id: 'mine', sample_count: 2 });
      expect(() => callTool(name, bound, { ...source, sessionId: 'new' })).toThrow(/会话/);
    },
  );
});
