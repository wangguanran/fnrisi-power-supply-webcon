import { compareVersions, parseChina, parseGlobal, productId, type Model, type Release } from './catalog';

export const globalPage = 'https://www.fnirsi.com/pages/manuals-firmwares?category=power-performance';
export const chinaPage = (model: Model) => 'https://fnirsi.cn/firmware/pid/' + productId(model) + '.html';
// The public product feed used by FNIRSI's own download page.
const globalFeed = 'https://fnirsi-product-data-feishu-api.fnirsi001.workers.dev/api/download';
export type Source = 'cn' | 'global';

const requestOptions = {
  credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
} as const;

export async function checkCatalog(source: Source, model: Model, signal: AbortSignal): Promise<Release[]> {
  // The Chinese site requires an AJAX header but doesn't allow cross-origin requests.
  // The fixed public route only forwards the model's catalogue ID.
  const url = source === 'global' ? globalFeed :
    'https://fnirsi.wangguanran.com/firmware/cn/' + productId(model) + '.json';
  const res = await fetch(url, { ...requestOptions, signal, headers: { Accept: 'application/json' } });
  if (!res.ok) throw Error('HTTP ' + res.status);
  return (source === 'cn' ? parseChina : parseGlobal)(await res.json(), model);
}

export type CheckResult = Partial<Record<Source, Release[] | null>>;

/** Treat absent and unreachable catalogues separately. A matching version is
 * only a comparison with a release, never proof of hardware compatibility. */
export function firmwareStatus(result: CheckResult, current?: string) {
  const lists = [result.cn, result.global];
  const all = lists.flatMap(list => list ?? []);
  const partial = lists.includes(null);
  const pending = lists.includes(undefined);
  const known = all.filter(r => r.version !== null);
  const latest = known.sort((a, b) => compareVersions(b.version!, a.version!) ?? 0)[0];
  const diff = latest && current ? compareVersions(latest.version!, current) : null;
  return { partial, pending, latest, diff, count: all.length, unknown: known.length !== all.length };
}

const MAX_BYTES = 64 * 1024 * 1024;
export async function inspectFile(file: File, model: Model) {
  if (file.size === 0 || file.size > MAX_BYTES) throw Error('请选择 1 字节至 64 MiB 的固件文件。');
  if (!/\.(?:bin|hex|dfu|upd|fw|zip)$/i.test(file.name)) throw Error('请选择原始固件或官方 ZIP 包。');
  const ids = file.name.toUpperCase().match(/DPS[-_ ]?[0-9]+[A-Z]*/g) || [];
  if (ids.some(id => id.replace(/[-_ ]/g, '') !== model.replace('-', '')))
    throw Error('文件名中的设备型号与所选型号不一致，请勿使用。');
  const data = await file.arrayBuffer();
  const header = new Uint8Array(data, 0, Math.min(4, data.byteLength));
  if (header[0] === 0x4d && header[1] === 0x5a) throw Error('检测到可执行程序，请勿作为固件使用。');
  const archive = header[0] === 0x50 && header[1] === 0x4b;
  if (/\.zip$/i.test(file.name) && !archive) throw Error('ZIP 文件头异常，请重新下载。');
  const digest = await crypto.subtle.digest('SHA-256', data);
  const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  return { hash, archive, named: ids.length > 0 };
}

export function checkDigest(hash: string, reference: string) {
  const expected = reference.trim().toLowerCase();
  if (!expected) return 'absent';
  if (!/^[0-9a-f]{64}$/.test(expected)) return 'invalid';
  return hash === expected ? 'same' : 'different';
}
