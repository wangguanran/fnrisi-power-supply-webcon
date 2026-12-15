// No device or real firmware required. Vendor responses are fixtures, version.json is the built asset.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const { chromium } = require('playwright');
const { version } = require('../package.json');

async function updates(page) {
  await page.click('[data-tab=settings]');
  await page.click('#app-check');
  await page.waitForSelector('#settings-about [role=status]:has-text("最新版本")');
  assert.ok((await page.innerText('#settings-about [role=status]')).includes('v' + version));
  await page.route('**/version.json', route => route.fulfill({ json: { version: '99.1.0' } }));
  await page.click('#app-check');
  assert.equal(await page.getAttribute('#settings-about [role=status] a', 'href'), '/?v=99.1.0#settings');

  let offline = false;
  await page.route('**/firmware/cn/139.json', route => route.fulfill({ json: {
    status: 1, list: [{ name: '驱动下载', list: [{ title: '数控电源APP下载', pro_ids: '41,87,139', version:'v9.0' }] }],
  }}));
  await page.route('**/api/download', route => offline ? route.abort() : route.fulfill({ json: {
    categories: [{ categoryId: 'power-performance', subCategories: [{ categoryId: 'dc-power-supply',
      products: [{ model: 'DPS-150P', firmwares: [] }, { model: 'DPS-150', firmwares: [{}] }] }] }],
  }}));
  await page.click('#fw-settings');
  assert.equal(await page.inputValue('#fw-model'), 'DPS-150P');
  await page.click('#fw-check');
  await page.waitForSelector('#fw-check:enabled');
  assert.match(await page.innerText('#fw-status'), /两站均未列出/);
  assert.equal(await page.locator('.fw-download').count(), 0);
  offline = true;
  await page.click('#fw-check');
  await page.waitForSelector('#fw-check:enabled');
  assert.match(await page.innerText('#fw-status'), /另一站检查失败/);

  await page.click('.fw-details:first-child summary');
  const buffer = Buffer.from('test data');
  const choose = name => page.setInputFiles('#fw-file', { name, mimeType: 'application/octet-stream', buffer });
  await choose('DPS-150.bin');
  await page.waitForSelector('.fw-details [role=status]:has-text("型号不一致")');
  await choose('DPS-150P.bin');
  await page.waitForSelector('.fw-file-info code');
  await page.fill('#fw-reference', '0'.repeat(64));
  assert.match(await page.innerText('.fw-details [role=status]'), /不一致/);
  await page.fill('#fw-reference', createHash('sha256').update(buffer).digest('hex'));
  assert.match(await page.innerText('.fw-details [role=status]'), /校验值一致/);
  await page.click('#fw-guide summary');
  assert.match(await page.innerText('#fw-guide'), /Windows 10\/11/);
  assert.ok(await page.locator('#fw-dialog').evaluate(el => el.scrollWidth <= el.clientWidth));
  await page.click('#fw-close');
  await page.click('#fw-open');
  await page.selectOption('#fw-model', 'DPS-150');
  assert.equal(await page.innerText('#fw-status'), '尚未检查');
  assert.equal(await page.locator('.fw-file-info code').count(), 0);
  await page.keyboard.press('Escape');
}

async function checkDynamicView(page) {
  const graph = page.locator('.pa-graph');
  const view = () => graph.evaluate(el => [Number(el.dataset.start), Number(el.dataset.end)]);
  // P(t) = t mW, including at interpolated boundaries between raw samples.
  async function checkVisibleStats() {
    const [start, end] = await view();
    const mean = (start + end) / 2;
    const energy = mean * (end - start) / 3600;
    const avg = await page.innerText('.pa-stats .pa-avg');
    assert.equal(avg.replace(/\s/g, ''), mean.toFixed(2) + 'mW');
    assert.equal(await page.innerText('.pa-legend'), '均值 ' + mean.toFixed(2) + ' mW');
    const rows = await page.locator('.pa-stats dt').evaluateAll(labels => Object.fromEntries(
      labels.map(dt => [dt.textContent, dt.nextElementSibling.textContent + dt.nextElementSibling.nextElementSibling.textContent])
    ));
    assert.equal(rows['累计能量'], energy.toFixed(4) + 'mWh');
    assert.equal(rows['最低功率'], start.toFixed(2) + 'mW');
    assert.equal(rows['峰值功率'], end.toFixed(2) + 'mW');
  }
  await page.waitForSelector('.pa-graph[data-end="900"]');
  assert.equal(await page.locator('.pa-wave').getByRole('button', { name: /^(平移|选区)$/ }).count(), 0);
  assert.equal(await page.locator('.pa-size select').count(), 0);
  assert.equal(await page.locator('.pa-wave .pa-ranges').count(), 1);
  assert.deepEqual(await page.locator('.pa-wave [data-range]').evaluateAll(buttons =>
    buttons.map(button => button.dataset.range).sort()), ['0', '10', '300', '60', '600', 'custom']);
  const activeRange = page.locator('.pa-ranges [data-range][aria-pressed=true]');
  await page.click('[data-metric=mw]');
  await page.waitForSelector('[data-metric=mw][aria-pressed=true]');
  const stats = await page.innerText('.pa-stats');
  await checkVisibleStats();
  await page.click('.pa-ranges [data-range="60"]');
  await page.waitForSelector('.pa-graph[data-start="840"]');
  assert.equal(await activeRange.getAttribute('data-range'), '60');
  await checkVisibleStats();
  await page.click('[data-do=zoom-in]');
  await page.waitForSelector('.pa-graph[data-start="870"]');
  await checkVisibleStats();
  await graph.hover();
  await page.waitForSelector('.pa-probe:not([hidden])');
  await page.mouse.wheel(0, -100);
  await page.waitForFunction(() => Number(document.querySelector('.pa-graph').dataset.start) > 870);
  await checkVisibleStats();
  const drag = async (from = 0.35, to = 0.7) => {
    const box = await graph.boundingBox();
    await page.mouse.move(box.x + box.width * from, box.y + 100);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * to, box.y + 100, { steps: 5 });
    await page.mouse.up();
  };
  await page.keyboard.down('Shift');
  try { await drag(); }
  finally { await page.keyboard.up('Shift'); }
  await page.waitForSelector('.pa-graph[data-follow=false]');
  assert.ok((await view())[1] < 900);
  assert.equal(await activeRange.count(), 0);
  assert.equal(await page.locator('.pa-selection rect').count(), 0);
  await checkVisibleStats();
  const panned = await view();
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('[data-do=csv]')]);
  const times = (await readFile(await download.path(), 'utf8')).trim().split(/\r?\n/).slice(1).map(row => Number(row.split(',')[0]));
  assert.deepEqual([times[0], times.at(-1)], panned);
  await page.click('[data-do=mcp]');
  await page.click('[data-mc=json]');
  const result = JSON.parse(await page.innerText('#mc-result pre'));
  assert.deepEqual([result.start_s, result.end_s], panned);
  assert.ok(Math.abs(result.average_power_mw - (panned[0] + panned[1]) / 2) < 1e-9);
  await page.click('[data-mc=back]');
  await graph.waitFor();
  assert.deepEqual(await view(), panned);
  await page.click('[data-do=follow]');
  await page.waitForSelector('.pa-graph[data-end="900"]');
  await checkVisibleStats();
  const windowStats = await page.innerText('.pa-stats');
  const windowBounds = await view();
  async function selectPart() {
    await drag();
    await page.waitForSelector('.pa-tag:has-text("选定区间")');
    assert.ok(await page.locator('.pa-selection rect').count() > 0);
    assert.equal(await activeRange.count(), 0);
    assert.deepEqual(await view(), windowBounds);
    assert.notEqual(await page.innerText('.pa-stats'), windowStats);
  }
  for (const clear of [
    () => page.click('[data-do=clear-selection]'),
    () => page.keyboard.press('Escape'),
    async () => {
      const box = await graph.boundingBox();
      await page.mouse.click(box.x + box.width * 0.82, box.y + 100);
    },
  ]) {
    await selectPart();
    await clear();
    await page.waitForSelector('.pa-selection rect', { state: 'detached' });
    assert.deepEqual(await view(), windowBounds);
    assert.notEqual(await page.innerText('.pa-tag'), '选定区间');
    assert.equal(await page.innerText('.pa-stats'), windowStats);
    await checkVisibleStats();
  }
  await selectPart();
  const initialRange = await page.innerText('[data-do=exact]');
  await drag(0.48, 0.62);
  await page.waitForFunction(prev => document.querySelector('[data-do=exact]').innerText !== prev, initialRange);
  assert.equal(await page.innerText('.pa-tag'), '选定区间');
  assert.deepEqual(await view(), windowBounds);
  const [a, b] = await view();
  await page.click('[data-do=zoom-in]');
  await page.waitForFunction(span => {
    const { start, end } = document.querySelector('.pa-graph').dataset;
    return Number(end) - Number(start) < span;
  }, b - a);
  await checkVisibleStats();
  assert.notEqual(await page.innerText('.pa-tag'), '选定区间');
  await page.click('.pa-ranges [data-range="0"]');
  await page.waitForSelector('.pa-graph[data-start="0"]');
  assert.deepEqual(await view(), [0, 900]);
  assert.equal(await activeRange.getAttribute('data-range'), '0');
  assert.equal(await page.innerText('.pa-stats'), stats);
  await page.click('[data-metric=ma]');
  await page.waitForSelector('[data-metric=ma][aria-pressed=true]');
}

async function windows(page, width) {
  await page.click('[data-tab=meter]');
  await page.selectOption('#ps-window', '600');
  await page.selectOption('#ps-window', 'custom');
  const editor = page.locator('#power-strip .pw-editor');
  await editor.locator('[name=duration]').fill('0');
  await editor.locator('[type=submit]').click();
  assert.match(await editor.locator('[role=alert]').innerText(), /有效时长/);
  await editor.locator('[name=duration]').fill('45');
  await editor.locator('[name=unit]').selectOption('s');
  await editor.locator('[type=submit]').click();
  await page.click('#ps-edit');
  await editor.locator('[type=button]').click();
  assert.match(await page.innerText('#ps-window option:checked'), /45 秒/);

  await page.click('#kbd-toggle');
  assert.equal(await page.getAttribute('#kbd-toggle', 'aria-pressed'), 'true');
  await page.click('#in-v');
  await page.waitForSelector('.kbd.float');
  await page.click('[data-tab=records]');
  await page.waitForSelector('.kbd.float', { state: 'hidden' });
  // 100 mA with a rising voltage gives a 1 mW/s power ramp.
  const series = Array.from({ length: 901 }, (_, i) => [i, i / 100, 100].join(','));
  await page.setInputFiles('#tab-records input[type=file]', {
    name: 'ramp.csv', mimeType: 'text/csv', buffer: Buffer.from(['time_s,voltage_v,current_ma', ...series].join('\n')),
  });
  await page.click('[data-op=open]');
  await checkDynamicView(page);
  await page.click('.pa-ranges [data-range="600"]');
  await page.waitForSelector('.pa-tag:has-text("最近 10 分钟")');
  assert.equal(await page.getAttribute('.pa-graph', 'data-start'), '300');
  assert.match(await page.innerText('.pa-avg'), /100(\.0+)?\s*mA/);
  await page.click('[data-metric=mw]');
  await page.waitForSelector('[data-metric=mw][aria-pressed=true]');
  assert.match(await page.innerText('.pa-avg'), /600(\.0+)?\s*mW/);
  await page.click('.pa-ranges [data-range=custom]');
  await page.fill('#tab-analysis .pw-editor [name=duration]', '1.5');
  await page.selectOption('#tab-analysis .pw-editor [name=unit]', 'min');
  await page.click('#tab-analysis .pw-editor [type=submit]');
  await page.waitForSelector('.pa-tag:has-text("最近 1.5 分钟")');
  assert.equal(await page.getAttribute('.pa-graph', 'data-start'), '810');
  assert.match(await page.innerText('.pa-avg'), /855(\.0+)?\s*mW/);
  await page.click('[data-metric=v]');
  await page.waitForSelector('[data-metric=v][aria-pressed=true]');
  assert.match(await page.innerText('.pa-tag'), /最近 1\.5 分钟/);
  assert.match(await page.innerText('.pa-avg'), /8\.5500\s*V/);
  assert.match(await page.innerText('.pa-stats'), /峰值电压\s*9\.0000\s*V\s*最低电压\s*8\.1000\s*V/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('[data-do=csv]')]);
  const times = (await readFile(await download.path(), 'utf8')).trim().split(/\r?\n/).slice(1).map(row => Number(row.split(',')[0]));
  assert.deepEqual(times, Array.from({ length: 91 }, (_, i) => 810 + i));
  await page.click('[data-do=mcp]');
  await page.click('[data-mc=json]');
  const result = JSON.parse(await page.innerText('#mc-result pre'));
  assert.equal(result.duration_s, 90);
  assert.ok(Math.abs(result.average_power_mw - 855) < 1e-9);
  await page.click('[data-tab=meter]');
  assert.match(await page.innerText('#ps-window option:checked'), /45 秒/);
}

(async () => {
  const browser = await chromium.launch({ channel: process.env.DPS150_BROWSER_CHANNEL || undefined });
  try {
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      const errors = [];
      page.setDefaultTimeout(8000);
      page.on('pageerror', e => errors.push(e.message));
      await page.goto(process.env.DPS150_PREVIEW_URL ?? 'http://localhost:4173/');
      await updates(page);
      await windows(page, width);
      assert.deepEqual(errors, []);
      await page.close();
    }
    console.log('Version, firmware checks, local digest, rolling windows, CSV and MCP passed on desktop and mobile');
  } finally {
    await browser.close();
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
