export type Model = 'DPS-150P' | 'DPS-150';
export type Release = { name: string; version: string | null; url: string };

type Entry = Record<string, unknown>;
export const productId = (model: Model) => model === 'DPS-150P' ? '139' : '41';
const cdnPrefix = '/s/files/1/0694/8310/2426/files/';
const extension = /\.(zip|rar|7z|bin|ufn|hex|s19|upd|dfu)$/i;

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw Error('无法确认官网固件目录的格式、型号或下载地址');
}

function entry(value: unknown): Entry {
  requireValid(value && typeof value === 'object' && !Array.isArray(value));
  return value as Entry;
}

function rows(value: unknown): Entry[] {
  requireValid(Array.isArray(value));
  return value.map(entry);
}

function unique(value: unknown, field: string, expected: string): Entry {
  const matches = rows(value).filter(row => row[field] === expected);
  requireValid(matches.length === 1);
  return matches[0];
}

function versionOf(value: string): string | null {
  const match = /^v?(\d+(?:\.\d+)*)$/i.exec(value.trim());
  return match && match[1].split('.').every(part => Number.isSafeInteger(Number(part)))
    ? 'V' + match[1] : null;
}

/** Compare numeric components, so V1.10 is newer than V1.9. */
export function compareVersions(a: string, b: string): number | null {
  const left = versionOf(a)?.slice(1).split('.').map(Number);
  const right = versionOf(b)?.slice(1).split('.').map(Number);
  if (!left || !right) return null;
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff) return Math.sign(diff);
  }
  return 0;
}

function newestFirst(a: Release, b: Release) {
  if (!a.version || !b.version) return Number(!!b.version) - Number(!!a.version);
  return compareVersions(b.version, a.version) ?? 0;
}

function release(model: Model, name: unknown, href: unknown, version: string | null): Release {
  requireValid(typeof name === 'string' && name.trim() && typeof href === 'string');
  const url = new URL(href);
  const vendor = ['fnirsi.cn', 'www.fnirsi.cn', 'fnirsi.com', 'www.fnirsi.com'].includes(url.hostname);
  const store = url.hostname === 'cdn.shopify.com' && url.pathname.startsWith(cdnPrefix);
  requireValid(url.protocol === 'https:' && !url.username && !url.password && !url.port && (vendor || store));
  const file = decodeURIComponent(url.pathname.split('/').pop()!);
  requireValid(extension.test(file) && !/[/\\]/.test(file));
  // The product record determines the model. A contradictory filename must never override it.
  const label = name + ' ' + file;
  requireValid(!/驱动|说明书|手册|上位机|driver|manual|software|tool|app\b/i.test(label));
  for (const tag of label.match(/(?:DPS|IPS)[-_ ]?\d+[A-Z]*/gi) ?? []) {
    requireValid(tag.toUpperCase().replace(/[-_ ]/, '') === model.replace('-', ''));
  }
  return { name: name.trim(), version, url: url.href };
}

export function parseGlobal(raw: unknown, model: Model): Release[] {
  const power = unique(entry(raw).categories, 'categoryId', 'power-performance');
  const supplies = unique(power.subCategories, 'categoryId', 'dc-power-supply');
  const product = unique(supplies.products, 'model', model);
  return rows(product.firmwares).map(({name, url}) => {
    requireValid(typeof name === 'string');
    // A title with multiple version tags may describe different hardware revisions.
    const title = name.trim().replace(/\s*\(latest\)$/i, '').replace(extension, '');
    const tags = Array.from(title.matchAll(/(?:^|[^a-z0-9])v(\d+(?:\.\d+)*)(?=$|[\s()])/gi));
    const version = tags.length === 1 && !/beta|alpha|preview|rc\d/i.test(name)
      ? versionOf(tags[0][1]) : null;
    return release(model, name, url, version);
  }).sort(newestFirst);
}

export function parseChina(raw: unknown, model: Model): Release[] {
  const data = entry(raw);
  const pid = productId(model);
  requireValid(data.status === 1);
  if (data.pages !== undefined) {
    const pages = entry(data.pages);
    requireValid(pages.index === '/firmware/pid/' + pid + '.html' && !pages.next);
  }
  const releases: Release[] = [];
  for (const group of rows(data.list)) {
    const items = rows(group.list);
    if (group.name === '驱动下载' || group.name === '其他资源') continue;
    requireValid(group.name === '固件升级');
    for (const item of items) {
      requireValid(typeof item.pro_ids === 'string' && item.pro_ids.split(',').map(id => id.trim()).includes(pid));
      const version = typeof item.version === 'string' ? versionOf(item.version) : null;
      requireValid(typeof item.pdf === 'string');
      const url = item.pdf.startsWith('/uploads/') ? 'https://fnirsi.cn' + item.pdf : item.pdf;
      releases.push(release(model, item.title, url, version));
    }
  }
  return releases.sort(newestFirst);
}
