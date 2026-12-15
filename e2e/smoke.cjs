// Headless browser smoke test against the built app (no device required).
// Verifies page mounts, no uncaught errors, tabs work, theme toggles, safe UI present.
const { chromium } = require('playwright');
const { version } = require('../package.json');

(async () => {
  const browser = await chromium.launch({ channel: process.env.DPS150_BROWSER_CHANNEL || undefined });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('console: ' + m.text());
  });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

  await page.goto(process.env.DPS150_PREVIEW_URL ?? 'http://localhost:4173/', { waitUntil: 'networkidle' });

  const title = await page.title();
  const meterCount = await page.locator('#meters .meter').count();
  const chips = await page.locator('.app-footer').textContent();
  const forkURL = 'https://github.com/wangguanran/fnrisi-power-supply-webcon/tree/feature/dps150p-power-mcp';
  for (const id of ['ft-ver', 'settings-about']) {
    const badge = page.locator(`#${id} .app-version`);
    const label = await badge.textContent();
    if (!label.includes(`v${version}`) || !label.includes('wangguanran') ||
        await badge.getByRole('link', { name: /GitHub Fork/, includeHidden: true }).getAttribute('href') !== forkURL)
      errors.push(`Wrong version, author or fork URL in #${id}`);
  }

  // theme toggle
  const themeBefore = await page.getAttribute('html', 'data-theme');
  await page.click('#btn-theme');
  const themeAfter = await page.getAttribute('html', 'data-theme');

  // tab navigation to every section (should not throw; record tab mounts canvas etc.)
  const vis = {};
  for (const tab of ['analysis', 'mcp', 'records', 'preset', 'sequence', 'scan', 'protect', 'script', 'settings', 'meter']) {
    await page.click(`button[data-tab="${tab}"]`);
    await page.waitForTimeout(160);
    vis[tab] = await page.isVisible(`#tab-${tab}`);
  }
  // Recording is merged into the meter page: #curve-area is embedded in #tab-meter
  const curveHost = await page.locator('#tab-meter #curve-area').count();
  const rcStart = await page.locator('#tab-meter #rc-start').count();
  const rcCanvas = await page.locator('#tab-meter canvas').count();
  const recordVisible = curveHost > 0 && rcStart > 0 && rcCanvas > 0;
  const scriptHasRunBtn = (await page.locator('#tab-script button', { hasText: '运行' }).count()) > 0;
  const settingsHasRecipes = (await page.locator('#tab-settings', { hasText: '配置管理' }).count()) > 0;
  const sessionsText = await page.locator('#curve-area').textContent();

  const chartWindow = page.locator('#rc-win');
  await chartWindow.selectOption('10000');
  await page.locator('#rc-canvas').dispatchEvent('wheel', { deltaY: 100 });
  const zoomShown = (await chartWindow.locator('option:checked').textContent()) === '11.6 s';
  await page.reload({ waitUntil: 'networkidle' });
  const chartWindowPersisted = await chartWindow.inputValue() === '10000';

  const out = {
    tabVisibility: vis,
    recordMergedIntoMeter: recordVisible,
    chartWindowPersisted, zoomShown,
    title,
    meterCount,
    chips: chips?.trim().slice(0, 80),
    theme: `${themeBefore} -> ${themeAfter}`,
    scanVisible: vis.scan ?? false,
    scriptHasRunBtn,
    settingsHasRecipes,
    sessionsHasEmptyNote: sessionsText?.includes('暂无会话'),
    errors,
  };
  console.log('SMOKE_RESULT ' + JSON.stringify(out, null, 2));

  await page.screenshot({ path: '/tmp/dps150-smoke.png', fullPage: false });
  await browser.close();

  const failed = errors.length > 0 || meterCount < 6 || title.indexOf('DPS-150') < 0 || !recordVisible || !zoomShown || !chartWindowPersisted || !Object.values(vis).every(Boolean);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('SMOKE_CRASH', e);
  process.exit(2);
});
