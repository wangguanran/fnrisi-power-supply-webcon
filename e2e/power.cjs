// Exercise the built app and real IndexedDB with a known waveform, without a serial port.
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { chromium } = require('playwright');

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
      assert.match(await page.innerText('.pa-avg'), /0\.6\s*µW/);
      await page.click('[data-do=mcp]');
      await page.click('[data-mc=json]');
      const result = JSON.parse(await page.innerText('#mc-result pre'));
      assert.equal(result.duration_s, 2);
      assert.ok(Math.abs(result.average_power_mw - .0006) < 1e-12);
      assert.equal(await page.isVisible('#mc-paste'), false);
      assert.deepEqual(errors, []);
      await page.close();
    }
    console.log('Power import, selection, CSV, replay and MCP passed on desktop and mobile');
  } finally {
    await browser.close();
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
