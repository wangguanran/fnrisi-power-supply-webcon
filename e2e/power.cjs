// Exercise the built app and real IndexedDB with a known waveform, without a serial port.
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { chromium } = require('playwright');

async function checkMetric(page, metric, label, unit, average, peak, minimum) {
  await page.waitForSelector(`[data-metric=${metric}][aria-pressed=true]`);
  const stats = page.locator('.pa-stats');
  assert.ok((await stats.innerText()).startsWith('平均' + label));
  assert.equal((await stats.locator('.pa-avg').innerText()).replace(/\s/g, ''), average + unit);
  const rows = await stats.locator('dt').evaluateAll(labels => Object.fromEntries(
    labels.map(dt => [dt.textContent, dt.nextElementSibling.textContent + dt.nextElementSibling.nextElementSibling.textContent])
  ));
  assert.equal(rows['峰值' + label], peak + unit);
  assert.equal(rows['最低' + label], minimum + unit);
  for (const name of ['电流', '功率', '电压']) assert.equal('平均' + name in rows, name !== label);
  assert.ok(rows['累计能量'] && rows['累计电量']);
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
      await page.click('[data-tab=records]');
      await page.setInputFiles('#tab-records input[type=file]', {
        name: 'sample.csv', mimeType: 'text/csv',
        buffer: Buffer.from('time_s,voltage_v,current_ma\n0,4,0\n1,4,0.0001\n4,4,0.0004\n'),
      });
      await page.click('[data-op=open]');
      await page.waitForSelector('.pa-avg');
      assert.equal(await page.getAttribute('[data-metric=ma]', 'aria-pressed'), 'true');
      assert.match(await page.innerText('.pa-avg'), /0\.2\s*µA/);
      await page.click('[data-metric=mw]');
      await page.waitForSelector('[data-metric=mw][aria-pressed=true]');
      assert.match(await page.innerText('.pa-avg'), /0\.8\s*µW/);
      assert.equal(await page.isVisible('.pa-exact'), false);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      await page.click('[data-do=exact]');
      await page.fill('.pa-exact [name=from]', '0.5');
      await page.fill('.pa-exact [name=to]', '2.5');
      await page.click('.pa-exact .primary');
      await page.waitForSelector('.pa-exact', { state: 'hidden' });
      await page.waitForSelector('.pa-tag:has-text("选定区间")');
      assert.match(await page.innerText('.pa-avg'), /0\.6\s*µW/);
      const range = await page.innerText('[data-do=exact]');
      await checkMetric(page, 'mw', '功率', 'µW', '0.6', '1', '0.2');
      await page.click('[data-metric=ma]');
      await checkMetric(page, 'ma', '电流', 'µA', '0.15', '0.25', '0.05');
      assert.equal(await page.innerText('[data-do=exact]'), range);
      await page.click('[data-metric=v]');
      await checkMetric(page, 'v', '电压', 'V', '4.0000', '4.0000', '4.0000');
      assert.equal(await page.innerText('[data-do=exact]'), range);

      const [download] = await Promise.all([page.waitForEvent('download'), page.click('[data-do=csv]')]);
      const csv = await readFile(await download.path(), 'utf8');
      const rows = csv.trim().split(/\r?\n/).slice(1).map(line => line.split(',').map(Number));
      assert.deepEqual(rows.map(row => row[0]), [0.5, 1, 2.5]);
      for (const [t, v, ma, mw] of rows) {
        assert.equal(v, 4);
        assert.ok(Math.abs(ma - t * .0001) < 1e-12 && Math.abs(mw - t * .0004) < 1e-12);
      }
      await page.click('[data-do=save]');
      await page.waitForSelector('.pa-note:has-text("已保存")');
      await page.reload();
      await page.click('[data-tab=records]');
      await page.click('.pr-item:has-text("选区") [data-op=open]');
      await page.waitForSelector('.pa-tag:has-text("选定区间")');
      await checkMetric(page, 'ma', '电流', 'µA', '0.15', '0.25', '0.05');
      await page.click('[data-metric=mw]');
      await page.waitForSelector('[data-metric=mw][aria-pressed=true]');
      assert.match(await page.innerText('.pa-avg'), /0\.6\s*µW/);
      await page.click('[data-do=mcp]');
      await page.click('[data-mc=json]');
      const result = JSON.parse(await page.innerText('#mc-result pre'));
      assert.equal(result.duration_s, 2);
      assert.ok(Math.abs(result.average_power_mw - .0006) < 1e-12);
      assert.equal(await page.isVisible('#mc-paste'), false);
      // Clearing a replay must not delete the stored trace.
      await page.click('[data-mc=back]');
      const clear = page.locator('#tab-analysis [data-do=clear]');
      await clear.click();
      await page.click('.backdrop .dialog button.primary');
      await page.waitForSelector('#tab-analysis .pa-empty');
      assert.ok(await clear.isDisabled());
      assert.equal(await page.locator('.pa-line, .pa-avg, #tab-analysis tbody tr').count(), 0);
      assert.ok(await page.isHidden('.power-replay'));
      await page.click('#tab-analysis [data-do=records]');
      await page.click('.pr-item:has-text("选区") [data-op=open]');
      await page.waitForSelector('.pa-tag:has-text("选定区间")');
      assert.match(await page.innerText('.pa-avg'), /0\.6\s*µW/);
      assert.deepEqual(errors, []);
      await page.close();
    }
    console.log('Power import, selection, CSV, replay and MCP passed on desktop and mobile');
  } finally {
    await browser.close();
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
