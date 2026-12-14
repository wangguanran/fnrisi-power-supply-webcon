const assert = require('node:assert/strict');
const { chromium } = require('playwright');

(async () => {
  let server;
  let browser;
  try {
    let url = process.env.DPS150_DEV_URL;
    if (!url) {
      const { createServer } = await import('vite');
      server = await createServer({ server: { host: '127.0.0.1', port: 0 } });
      await server.listen();
      [url] = server.resolvedUrls.local;
    }
    browser = await chromium.launch({ channel: process.env.DPS150_BROWSER_CHANNEL || undefined });
    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(url);
    await page.locator('button[data-tab="sequence"]').click();
    await page.evaluate(async () => {
      const { initSequenceTab } = await import('/src/ui/tabs/sequence.ts');
      const { uiGate } = await import('/src/app/activity.ts');
      const fake = { connected: false, failNextWrite: false, writes: [], activity: () => uiGate.current().kind };
      window.sequenceTest = fake;
      initSequenceTab(document.querySelector('#tab-sequence'), {
        isOpen: () => fake.connected,
        getState: () => ({ connected: fake.connected, status: { protection: 'OK' }, limits: {} }),
        setOutput: async (value) => fake.writes.push(['output', value, fake.activity()]),
        setVoltage: async (value) => {
          fake.writes.push(['voltage', value]);
          if (fake.failNextWrite) {
            fake.failNextWrite = false;
            throw new Error('test write failure');
          }
        },
        setCurrent: async (value) => fake.writes.push(['current', value]),
      }, () => ({ autoRunInterrupt: 'stop' }));
    });
    const run = page.locator('#sq-run');
    const dialog = page.locator('.dialog');
    const editor = page.locator('#tab-sequence textarea');
    const fields = page.locator('#tab-sequence input');
    const start = fields.nth(0);
    const end = fields.nth(1);
    const idle = async () => page.waitForFunction(() => window.sequenceTest.activity() === 'idle', null, { timeout: 2000 });

    await run.click();
    await dialog.locator('button').last().click();
    await idle();
    await page.evaluate(() => { window.sequenceTest.connected = true; });

    await editor.fill(', 0.02, 400');
    await run.click();
    assert.match(await dialog.textContent(), /Invalid sequence input|序列输入有误/);
    await dialog.locator('button').last().click();
    await idle();

    const source = [
      '# Intro', '0.5, 0.02, 400', ...Array(15).fill('# description'),
      '', '# Next', '0.7, 0.02, 600', '1.0, 0.02, 400',
    ];
    await editor.fill(source.join('\n'));
    await end.fill('4');
    await run.click();
    assert.match(await dialog.textContent(), /existing rows|有效行范围/);
    await dialog.locator('button').first().click();
    await idle();
    await start.fill('2');
    await end.fill('2');
    await editor.press('End');
    await editor.press('Enter');
    assert.equal(await end.inputValue(), '2');

    await run.click();
    await dialog.locator('button').first().click();
    await idle();
    assert.deepEqual(await page.evaluate(() => window.sequenceTest.writes), []);

    await run.click();
    await dialog.locator('button').last().click();
    await page.locator('#sq-pause').click();
    assert.match(await page.locator('#sq-status').textContent(), /(?:Paused|已暂停).*1\/1/);
    assert.equal(await editor.getAttribute('readonly'), '');
    const overlay = page.locator('#tab-sequence .seq-activebar');
    await overlay.waitFor({ state: 'visible' });
    const offset = await overlay.evaluate((bar) => {
      const textarea = bar.previousElementSibling;
      const css = getComputedStyle(textarea);
      return bar.getBoundingClientRect().top - textarea.getBoundingClientRect().top
        - textarea.clientTop - parseFloat(css.paddingTop) + textarea.scrollTop;
    });
    assert.equal(offset, 19 * 18);
    const scrollTop = await editor.evaluate((textarea) => textarea.scrollTop);
    assert.ok(scrollTop > 0);
    await editor.evaluate((textarea) => { textarea.scrollTop = 0; });
    await overlay.waitFor({ state: 'hidden' });
    await editor.evaluate((textarea, top) => { textarea.scrollTop = top; }, scrollTop);
    await overlay.waitFor({ state: 'visible' });
    await page.locator('#sq-pause').click();
    await idle();
    assert.deepEqual(await page.evaluate(() => window.sequenceTest.writes), [
      ['output', true, 'auto'], ['voltage', 0.7], ['current', 0.02], ['output', false, 'auto'],
    ]);
    await overlay.waitFor({ state: 'hidden' });

    await page.evaluate(() => { window.sequenceTest.failNextWrite = true; });
    await run.click();
    await dialog.locator('button').last().click();
    await idle();
    assert.equal(await run.isEnabled(), true);
    assert.deepEqual(await page.evaluate(() => window.sequenceTest.writes.slice(-3)), [
      ['output', true, 'auto'], ['voltage', 0.7], ['output', false, 'auto'],
    ]);
    await dialog.locator('button').last().click();
    await page.click('[data-tab=scan]');
    await page.evaluate(async () => {
      const { initScanTab } = await import('/src/ui/tabs/scan.ts');
      const { saveScanRecord } = await import('/src/storage/scanrecords.ts');
      await saveScanRecord({
        id: 'currentTest', kind: 'current', createdAt: Date.now(), start: 0.1, stop: 0.1,
        step: 0.1, fixed: 1, settleMs: 1,
        points: [{ index: 1, swept: 0.1, voltage: 1, current: 0.1, power: 0.1 }],
      });
      await saveScanRecord({
        id: 'zeroCurrent', kind: 'voltage', createdAt: Date.now(), start: 0.5, stop: 1,
        step: 0.5, fixed: 0.02, settleMs: 150,
        points: [0.5, 1].map((voltage, i) => ({ index: i + 1, swept: voltage, voltage, current: 0, power: 0 })),
      });
      const fake = window.sequenceTest;
      fake.writes = [];
      initScanTab(document.querySelector('#tab-scan'), {
        isOpen: () => true,
        getState: () => ({ connected: true, limits: {} }),
        on: () => () => {},
        setOutput: async value => fake.writes.push(['output', value, fake.activity()]),
        setVoltage: async () => { throw new Error('scan write failed'); },
      });
    });
    await page.waitForSelector('#sc-rec option', { state: 'attached' });
    const axis = await page.locator('#vi-log').evaluate(canvas => {
      const ctx = canvas.getContext('2d');
      const draw = ctx.fillText;
      let captionRight = null;
      let tickLeft = Infinity;
      ctx.fillText = function (text, x, y) {
        const m = this.measureText(text);
        const transform = this.getTransform();
        if (text === 'log10(I/A)') {
          captionRight = new DOMPoint(x, y + m.actualBoundingBoxDescent).matrixTransform(transform).x;
        } else if (text.includes('e-')) {
          tickLeft = Math.min(tickLeft, new DOMPoint(x - m.actualBoundingBoxLeft, y).matrixTransform(transform).x);
        }
        draw.call(this, text, x, y);
      };
      const select = document.querySelector('#sc-rec');
      select.value = 'zeroCurrent';
      select.dispatchEvent(new Event('change'));
      ctx.fillText = draw;
      ctx.save();
      ctx.resetTransform();
      ctx.clearRect(0, 0, 1, 1);
      const canRedrawMargins = ctx.getImageData(0, 0, 1, 1).data[3] === 0;
      ctx.restore();
      return { captionRight, tickLeft, canRedrawMargins };
    });
    assert.ok(Number.isFinite(axis.captionRight) && Number.isFinite(axis.tickLeft));
    assert.ok(axis.tickLeft > axis.captionRight, 'Scientific tick labels overlap the log axis title');
    assert.ok(axis.canRedrawMargins, 'The plot clip hides the axis labels on subsequent frames');
    await page.selectOption('#sc-rec', 'currentTest');
    assert.equal(await page.inputValue('#sc-kind'), 'current');
    const csvButton = page.locator('.sc-recbar button').nth(2);
    assert.equal(await csvButton.isEnabled(), true);
    await page.click('#sc-clear');
    assert.equal(await csvButton.isEnabled(), false);
    const scan = page.locator('.sc-runctrl .primary');
    await page.fill('#sc-step', '0');
    await scan.click();
    await idle();
    assert.deepEqual(await page.evaluate(() => window.sequenceTest.writes), []);
    await page.fill('#sc-step', '0.1');
    await scan.click();
    await dialog.locator('button').last().click();
    await idle();
    assert.match(await page.textContent('#sc-status'), /scan write failed/);
    assert.deepEqual(await page.evaluate(() => window.sequenceTest.writes), [
      ['output', true, 'auto'], ['output', false, 'auto'],
    ]);
    assert.equal(await scan.isEnabled(), true);
    assert.deepEqual(pageErrors, []);
    console.log('Sequence and scan UI passed with a fake device');
  } finally {
    await browser?.close();
    await server?.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
