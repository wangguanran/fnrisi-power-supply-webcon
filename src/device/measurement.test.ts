import { describe, expect, it, vi } from 'vitest';
import { DeviceController } from './controller';
import { GROUP, HEADER_RX, REG } from '../protocol/const';
import { encodeFrame, float32Bytes } from '../protocol/frame';
import { GOLDEN_FF } from '../protocol/fixtures';
import { emptyDeviceState } from '../protocol/types';
import type { SerialTransport } from '../serial/transport';

describe('synchronized power measurement events', () => {
  it('excludes partial, corrupt, repeated status and non-measurement frames', async () => {
    let receive: ((data:Uint8Array)=>void)|null=null;
    const push=(reg:number,payload:Uint8Array)=>receive?.(encodeFrame(HEADER_RX,GROUP.READ,reg,payload));
    const port:SerialTransport={
      kind:'test',baudRate:115200,
      async open(){},async close(){},
      async write(frame) {
        if(frame[1]===GROUP.READ && frame[2]===REG.SNAPSHOT) push(REG.SNAPSHOT,GOLDEN_FF);
      },
      setDataHandler(fn){receive=fn;},
    };
    const device=new DeviceController();
    const measured=vi.fn();
    device.on('measurement',s=>measured(s.telemetry.outputVoltage,s.telemetry.outputCurrent));
    await device.connect(port);
    const data=Uint8Array.of(...float32Bytes(4),...float32Bytes(.125),...float32Bytes(.5));
    const corrupt=encodeFrame(HEADER_RX,GROUP.READ,REG.MEAS,data);
    corrupt[corrupt.length-1]^=1;
    function testFrames(listener: ((data:Uint8Array)=>void)|null) {
      listener!(corrupt);
      push(REG.VIN,float32Bytes(12));
      push(REG.MEAS,data.subarray(0,8));
      push(REG.MEAS,Uint8Array.of(...float32Bytes(NaN),...data.subarray(4)));
      const frame=encodeFrame(HEADER_RX,GROUP.READ,REG.MEAS,data);
      listener!(frame.subarray(0,6));
      expect(measured).not.toHaveBeenCalled();
      listener!(frame.subarray(6));
      push(REG.TEMP,float32Bytes(30));
      push(REG.OUT_STATE,Uint8Array.of(1));
      push(REG.SNAPSHOT,GOLDEN_FF);
      expect(measured).toHaveBeenCalledTimes(1);
      expect(measured).toHaveBeenCalledWith(4,.125);
      push(REG.MEAS,data);
      expect(measured).toHaveBeenCalledTimes(2);
    }
    try { testFrames(receive); } finally { await device.disconnect(); }
  });
  it('refuses writes without a device transport in local mode', async()=>{
    const device=new DeviceController();
    device.monitor({...emptyDeviceState(),connected:true},false);
    expect(device.readOnly).toBe(true);
    await expect(device.setOutput(true)).rejects.toThrow('只读');
    await expect(device.setVoltage(4)).rejects.toThrow('只读');
    expect(device.getState().status.output).toBe('STOP');
    await device.disconnect();
    expect(device.isOpen()).toBe(false);
  });
});
