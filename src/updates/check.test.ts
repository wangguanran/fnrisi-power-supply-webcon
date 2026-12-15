import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkCatalog, checkDigest, firmwareStatus, inspectFile } from './check';

const file = (name: string, data = 'abc') => new File([data], name);
const checksum = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const release = (version: string | null) => ({ version, name:'Firmware', url:'https://fnirsi.cn/' });

describe('firmware check', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps unavailable, pending, empty and unknown version results distinct', () => {
    expect(firmwareStatus({cn: []})).toMatchObject({pending:true, count:0});
    expect(firmwareStatus({cn: [],global:null})).toMatchObject({partial:true, pending:false});
    expect(firmwareStatus({cn: [],global:[]}, 'V1.6')).toMatchObject({partial:false, diff:null, count:0});
    expect(firmwareStatus({cn: [release(null)],global:[]},'V1.6')).toMatchObject({unknown:true,diff:null});
    expect(firmwareStatus({cn:[release('V1.6')],global:[release('V1.10')]}, 'V1.9').diff).toBeGreaterThan(0);
  });

  it('only requests a public catalogue and does not turn a failed HTTP request into an empty list', async () => {
    const fetch = vi.fn().mockResolvedValue({ok:false,status:403});
    vi.stubGlobal('fetch', fetch);
    await expect(checkCatalog('cn','DPS-150P',new AbortController().signal)).rejects.toThrow('403');
    const [url, opts] = fetch.mock.calls[0];
    expect(url).toBe('https://fnirsi.wangguanran.com/firmware/cn/139.json');
    expect(opts).toMatchObject({credentials:'omit',referrerPolicy:'no-referrer',redirect:'error'});
    expect(opts.body).toBeUndefined();
  });

  it('hashes locally and never treats a missing or malformed reference as a match', async () => {
    vi.stubGlobal('fetch',vi.fn());
    const r=await inspectFile(file('FNIRSI_DPS-150P_V1.6.bin'),'DPS-150P');
    expect(r).toEqual({hash:checksum,named:true,archive:false});
    expect(checkDigest(r.hash,checksum.toUpperCase())).toBe('same');
    expect(checkDigest(r.hash,'')).toBe('absent');
    expect(checkDigest(r.hash,'abc')).toBe('invalid');
    expect(checkDigest(r.hash,'0'.repeat(64))).toBe('different');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('detects incompatible filenames, executables and zip archives',async()=>{
    await expect(inspectFile(file('DPS-150_v1.6.bin'),'DPS-150P')).rejects.toThrow('型号');
    await expect(inspectFile(file('DPS150P.bin'),'DPS-150')).rejects.toThrow('型号');
    await expect(inspectFile(file('update.bin','MZexecutable'),'DPS-150P')).rejects.toThrow('可执行');
    await expect(inspectFile(file('firmware.zip'),'DPS-150P')).rejects.toThrow('ZIP');
    await expect(inspectFile(file('firmware.bin',''),'DPS-150P')).rejects.toThrow();
    expect(await inspectFile(file('firmware.zip','PK\u0003\u0004'),'DPS-150P')).toMatchObject({archive:true,named:false});
  });
});
