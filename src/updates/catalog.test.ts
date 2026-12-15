import { describe, expect, it } from 'vitest';
import { compareVersions, parseChina, parseGlobal } from './catalog';

const cdn = 'https://cdn.shopify.com/s/files/1/0694/8310/2426/files/';
const globalFile = (v: string) => ({
  name: 'DPS-150P Firmware ' + v + '.zip', url: cdn + 'DPS-150P_' + v + '.zip?v=1',
});
function catalog(firmwares: unknown) {
  return {categories:[{categoryId:'power-performance', subCategories:[{
    categoryId:'dc-power-supply', products:[
      {model:'DPS-150', firmwares:[{name:'DPS-150 V9.9', url:cdn + 'DPS-150.bin'}]},
      {model:'DPS-150P', manuals:[{name:'DPS-150P Manual V8.0'}], firmwares},
    ],
  }]}]};
}
const driver = {name:'驱动下载', list:[{title:'数控电源APP下载', pro_ids:'41,87,139', version:'v1.0', pdf:'/uploads/app.zip'}]};
const firmware = {title:'DPS-150P升级固件', pro_ids:'139', version:'v1.8', pdf:'/uploads/file1/123.zip'};
const china = (...list: unknown[]) => ({status:1, list:[driver, {name:'固件升级', list}]});

describe('FNIRSI firmware listings', () => {
  it('distinguishes empty firmware lists from manuals, drivers and other devices', () => {
    expect(parseGlobal(catalog([]), 'DPS-150P')).toEqual([]);
    expect(parseGlobal(catalog([]), 'DPS-150')[0].version).toBe('V9.9');
    expect(parseChina({status:1, list:[driver], pages:{index:'/firmware/pid/139.html', next:''}}, 'DPS-150P')).toEqual([]);
  });

  it('sorts numeric versions and leaves ambiguous releases unranked', () => {
    const list = ['V1.9', 'V1.10', 'V1.9.3', 'V2.0 (+V1.0)', 'V1.0-beta'].map(globalFile);
    list[1].name += ' (latest)';
    expect(parseGlobal(catalog(list), 'DPS-150P').map(r => r.version)).toEqual(['V1.10', 'V1.9.3', 'V1.9', null, null]);
    expect(compareVersions('1.06.0', 'V1.6')).toBe(0);
    expect(compareVersions('v1.10', 'V1.9.5')).toBe(1);
    expect(compareVersions('1.0', '2')).toBe(-1);
    expect(compareVersions('V1.2-rc', '1.2')).toBeNull();
    expect(compareVersions('V1.2', 'unknown')).toBeNull();
  });

  it('requires the exact Chinese product id and resolves official links', () => {
    expect(parseChina(china(firmware), 'DPS-150P')).toEqual([
      {name:firmware.title, version:'V1.8', url:'https://fnirsi.cn/uploads/file1/123.zip'},
    ]);
    expect(() => parseChina(china(firmware), 'DPS-150')).toThrow();
    expect(() => parseChina(china({...firmware, pro_ids:'1139,41'}), 'DPS-150P')).toThrow();
    expect(() => parseChina(china({...firmware, title:'DPS-150升级固件'}), 'DPS-150P')).toThrow();
  });

  it('never treats missing, incomplete or changed catalogs as proof of no update', () => {
    for (const raw of [{}, {categories:[]}, catalog(undefined), catalog([{}])]) {
      expect(() => parseGlobal(raw, 'DPS-150P')).toThrow();
    }
    for (const raw of [{}, {status:0, list:[]}, china({}), {status:1,list:[{name:'other',list:[]}]},
      {...china(),pages:{index:'/firmware/pid/41.html'}},
      {...china(),pages:{index:'/firmware/pid/139.html', next:'/firmware/pid/139/p/2.html'}}]) {
      expect(() => parseChina(raw, 'DPS-150P')).toThrow();
    }
  });

  it.each([
    'broken.zip', 'javascript:alert(1)', 'http://fnirsi.cn/file.zip', 'https://fnirsi.com.invalid/file.zip',
    'https://fnirsi.cn@other.example/file.zip', 'https://person@www.fnirsi.cn/file.zip',
    'https://cdn.shopify.com/s/files/1/other/files/file.zip', cdn + '../file.zip',
    cdn + 'DPS-150_V1.9.bin', cdn + 'DPS-150P-Manual.pdf', cdn + 'DPS-150P_Driver.zip',
  ])('refuses unrelated or unsafe firmware links (%s)', url => {
    expect(() => parseGlobal(catalog([{...globalFile('V1.9'), url}]), 'DPS-150P')).toThrow();
  });
});
