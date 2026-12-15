// Test the deployed WebSerial path with an in-memory port. No device permissions needed.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { require: load } = require('tsx/cjs/api');
const { FakeDps150Transport } = load('../src/serial/fake.ts', __filename);
const { GROUP, REG, HEADER_TX, HEADER_RX } = load('../src/protocol/const.ts', __filename);
const { encodeFrame } = load('../src/protocol/frame.ts', __filename);

async function fixtures() {
  const device = new FakeDps150Transport();
  const replies = {};
  device.setDataHandler(bytes => { replies[bytes[2]] = [...bytes]; });
  await device.open();
  try {
    for (const reg of [REG.IDENT, REG.MODEL_NAME, REG.HW_VERSION, REG.FW_VERSION, REG.SNAPSHOT])
      await device.write(encodeFrame(HEADER_TX, GROUP.READ, reg, 0));
  } finally {
    await device.close();
  }
  replies[REG.MEAS] = [...encodeFrame(HEADER_RX, GROUP.READ, REG.MEAS, new Uint8Array(12))];
  return { replies, query: [...encodeFrame(HEADER_TX, GROUP.READ, REG.MEAS, 0)], GROUP };
}

function installPort({ replies, query, GROUP }) {
  async function requestPort() {
    let rx, push, pending;
    const state = window.portTest = { polls: 0, violations: [], closed: false };
    const reply = reg => rx.enqueue(Uint8Array.from(replies[reg]));
    const stop = () => { clearInterval(push); clearTimeout(pending); };
    return {
      async open() {
        this.readable = new ReadableStream({ start(c) { rx = c; }, cancel: stop });
        this.writable = new WritableStream({ write(bytes) {
          const [, group, reg] = bytes;
          if (group === GROUP.SESSION || group === GROUP.BAUD) return;
          if (group !== GROUP.READ || !replies[reg] || state.closed) {
            state.violations.push([...bytes]);
          } else if (reg === query[2]) {
            if (pending || String(bytes) !== String(query)) state.violations.push([...bytes]);
            state.polls++;
            // Slower than the fast presets, so a timer-only poller will stack queries.
            pending = setTimeout(() => { pending = null; reply(reg); }, 25);
          } else reply(reg);
        } });
        if (document.querySelector('#sel-rate').value === '0')
          push = setInterval(() => reply(query[2]), 100);
      },
      async close() { stop(); state.closed = true; },
    };
  }
  Object.defineProperty(navigator, 'serial', { value: { requestPort, getPorts: async () => [] } });
}

(async () => {
  const browser = await chromium.launch({ channel: process.env.DPS150_BROWSER_CHANNEL || undefined });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.addInitScript(installPort, await fixtures());
    await page.goto(process.env.DPS150_PREVIEW_URL ?? 'http://localhost:4173/');
    await page.selectOption('#sel-transport', 'usb');
    const menu = page.locator('#sel-rate');
    const rates = ['0', '20', '100', '500', '1000'];
    assert.ok(await menu.isVisible(), 'USB mode must expose the sampling rate selector');
    assert.deepEqual(await menu.locator('option').evaluateAll(opts => opts.map(o => o.value)), rates);
    assert.equal(await menu.inputValue(), '0');

    for (const rate of rates) {
      await menu.selectOption(rate);
      if (rate === '20') await page.reload();
      assert.equal(await menu.inputValue(), rate);
      await page.click('#btn-connect');
      await page.waitForSelector('#btn-disconnect:enabled');
      assert.ok(await menu.isDisabled());
      if (rate !== '0') await page.waitForFunction(() => window.portTest.polls >= 3);
      const fps = /(\d+(?:\.\d+)?)\s*(帧\/秒|frames\/s)/;
      const stats = page.locator('#received-rate').filter({ hasText: fps });
      await stats.waitFor();
      const summary = await stats.innerText();
      if (rate !== '0') assert.ok(summary.includes(rate + ' Hz'), summary);
      assert.ok(Number(summary.match(fps)[1]) > 0, summary);
      if (rate === '0') {
        await page.route('**/firmware/cn/139.json', route => route.fulfill({ json: {
          status: 1, list: [{ name: '固件升级', list: [{
            title: 'DPS-150P 固件', pro_ids: '139', version: 'V1.10', pdf: '/uploads/mock.zip',
          }] }],
        }}));
        await page.route('**/api/download', route => route.fulfill({ json: {
          categories: [{ categoryId: 'power-performance', subCategories: [{ categoryId: 'dc-power-supply',
            products: [{ model: 'DPS-150P', firmwares: [] }] }] }],
        }}));
        await page.click('#fw-open');
        assert.ok(await page.isDisabled('#fw-model'));
        assert.match(await page.innerText('#fw-info'), /HW V1\.0.*FW V1\.6/);
        await page.click('#fw-check');
        await page.waitForSelector('#fw-check:enabled');
        assert.match(await page.innerText('#fw-status'), /发现更高版本.*V1\.10/);
        assert.equal(await page.getAttribute('.fw-download a', 'href'), 'https://fnirsi.cn/uploads/mock.zip');
        await page.click('#fw-close');
      }
      await page.click('#btn-disconnect');
      await page.waitForSelector('#sel-rate:enabled');
      const final = await page.evaluate(() => window.portTest);
      assert.equal(final.closed, true);
      assert.equal(final.polls === 0, rate === '0');
      assert.deepEqual(final.violations, []);
      await page.waitForTimeout(120);
      assert.deepEqual(await page.evaluate(() => window.portTest), final);
    }
    assert.deepEqual(errors, []);
    console.log('WebSerial push and four active sampling presets passed with a simulated DPS-150P');
  } finally {
    await browser.close();
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
