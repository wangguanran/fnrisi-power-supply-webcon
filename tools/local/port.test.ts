import { describe, expect, it, vi, afterEach } from 'vitest';
import { findPort } from './port';
const fixture=vi.hoisted(()=>({list:vi.fn(),lsof:vi.fn()}));
vi.mock('serialport',()=>({SerialPort:{list:fixture.list}}));
vi.mock('node:child_process',()=>({spawnSync:fixture.lsof}));
const port={path:'/dev/tty.usbmodem0001',vendorId:'2E3C',productId:'5740'};

describe('Mac device selection',()=>{
  afterEach(()=>vi.restoreAllMocks());
  it('checks both aliases and rejects occupied ports even when lsof returned 1',async()=>{
    vi.spyOn(process,'platform','get').mockReturnValue('darwin');
    fixture.list.mockResolvedValue([port]);
    fixture.lsof.mockReturnValue({status:1,stdout:'456\n',stderr:''});
    await expect(findPort()).rejects.toThrow('串口正被占用');
    expect(fixture.lsof).toHaveBeenCalledWith('/usr/sbin/lsof',['-n','-t','/dev/cu.usbmodem0001',port.path],expect.anything());
    fixture.lsof.mockReturnValue({status:1,stdout:'',stderr:''});
    expect(await findPort()).toBe('/dev/cu.usbmodem0001');
  });
  it('does not guess among unknown or multiple devices',async()=>{
    fixture.list.mockResolvedValueOnce([{...port,vendorId:'ffff'}]);
    await expect(findPort()).rejects.toThrow('没有找到');
    fixture.list.mockResolvedValueOnce([port,{...port,path:port.path+'2'}]);
    await expect(findPort()).rejects.toThrow('多个');
  });
});
