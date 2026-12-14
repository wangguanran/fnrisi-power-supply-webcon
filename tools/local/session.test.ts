import { describe, expect, it, vi } from 'vitest';
import { emptyDeviceState } from '../../src/protocol/types';
import type { CaptureRate } from '../../src/power/rates';
import { callTool } from '../../src/power/tools';
import { LocalSession } from './session';
import type { CaptureOptions } from './device';

const fixture = vi.hoisted(() => ({
  port: vi.fn(async ()=>'fixture'),
  capture: vi.fn(async (opts:CaptureOptions) => {
    const state = {...emptyDeviceState(),connected:true,info:{modelName:'test only'}};
    opts.onState(state);
    opts.onPoint({t:0,v:4,ma:10});
    opts.onPoint({t:1,v:4,ma:20});
    opts.onPoint({t:4,v:4,ma:40});
    await new Promise<void>(resolve=>opts.signal.addEventListener('abort',()=>resolve(),{once:true}));
    opts.onState({...state,connected:false});
  })
}));
vi.mock('./port',()=>({findPort:fixture.port}));
vi.mock('./device',()=>({capture:fixture.capture}));

describe('shared local source',()=>{
  it('exposes the same window to the app and MCP and never labels stale samples live',async()=>{
    const session=new LocalSession(()=>{});
    expect(session.status()).toMatchObject({count:0,live:false});
    await session.start();
    await expect(session.start()).rejects.toThrow('已有采集');
    const page=session.read('',0);
    expect(page).toMatchObject({count:3,live:true,lastTime:4,rateHz:0,receivedHz:0.5});
    expect(session.read(page.id,2).points).toEqual([page.points[2]]);
    const summary = () => callTool('get_power_summary',{},session.snapshot());
    expect(summary()).toMatchObject({live:true,average_power_mw:105,sample_count:3});
    await session.stop();
    expect(summary()).toMatchObject({live:false,average_power_mw:105});
    fixture.port.mockRejectedValueOnce(new Error('串口正被占用'));
    await expect(session.start()).rejects.toThrow('串口正被占用');
    expect(fixture.capture).toHaveBeenCalledTimes(1);
    expect(summary()).toMatchObject({live:false,average_power_mw:105});
    await session.start(500);
    expect(fixture.capture.mock.lastCall?.[0].rateHz).toBe(500);
    expect(session.status().rateHz).toBe(500);
    const next=session.read(page.id,3);
    expect(next.id).not.toEqual(page.id);
    expect(next.start).toBe(0);
    expect(next.points).toHaveLength(3);
    await expect(session.stop(page.id)).rejects.toThrow('已切换');
    await expect(session.stop('')).rejects.toThrow('已切换');
    expect(session.status()).toMatchObject({id:next.id, live:true});
    await session.stop(next.id);
    expect(session.status()).toMatchObject({live:false,rateHz:500,receivedHz:0.5});
    await expect(session.start(123 as CaptureRate)).rejects.toThrow('不支持');
    expect(session.status().rateHz).toBe(500);
  });
});
