import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

let browser;
const files = new Map([['/', readFileSync(new URL('../ui/index.html', import.meta.url))]]);
before(async () => {
  const result = await build({
    entryPoints: ['ui/app.js'], bundle: true, write: false, outdir: 'dist',
  });
  for (const file of result.outputFiles)
    files.set(file.path.endsWith('.css') ? '/app.css' : '/app.js', file.text);
  browser = await chromium.launch({ channel: process.env.TERN_BROWSER || 'msedge' });
});
after(() => browser?.close());

async function capture(page, name) {
  if (process.env.TERN_PREVIEW)
    await page.screenshot({ path: process.env.TERN_PREVIEW + '/' + name + '.png' });
}

async function fixture(ctx) {
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  ctx.after(() => page.close());
  page.setDefaultTimeout(5000);
  await page.route('**/*', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (!files.has(path)) return route.abort();
    return route.fulfill({
      body: files.get(path),
      contentType: path === '/' ? 'text/html' : path.endsWith('css') ? 'text/css' : 'text/javascript',
    });
  });
  await page.addInitScript(() => {
    const devices = ['prod', 'test', ''].map((environment, index) => ({
      id: 'host' + index, environment, group: index ? 'group' : '', user: 'ops',
      name: index === 1 ? 'Long name '.repeat(18) : 'Gateway',
      host: 'target-' + index + (index === 1 ? '.long-region-name.internal' : '') + '.example.org',
      port: 2222,
      auth: index === 1 ? 'password' : 'key',
    }));
    let prefs = { autoUpdate: false };
    window.opens = 0;
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback: () => 1,
      invoke: async (cmd, args) => {
        if (cmd === 'open_session') return 'session-' + ++window.opens;
        if (cmd !== 'control') return;
        if (args.op === 'snapshot') return {
          devices, prefs, recent: [], tools: [], version: '1.0',
          folders: [{ id: 'group', name: 'Group', parent: '' }],
        };
        if (args.op === 'queue' || args.op === 'remember') return [];
        if (args.op === 'prefs') prefs = args.data;
        if (args.op === 'organize')
          devices.find((d) => d.id === args.data.ids[0]).favorite = args.data.favorite;
      },
    };
  });
  await page.goto('https://shell.test/');
  await page.waitForSelector('#groups [data-act=connect]');
  return page;
}

test('explicit device grid preserves identity and one primary action at narrow widths', async (ctx) => {
  const page = await fixture(ctx);
  for (const width of [1180, 920, 560]) {
    await page.setViewportSize({ width, height: 660 });
    await page.hover('[data-id=host1] [data-act=connect]');
    if (width === 1180) await capture(page, 'devices');
    if (width === 560) await capture(page, 'devices-narrow');
    const rows = await page.locator('.side-device').evaluateAll((nodes) => nodes.map((row) => {
      const box = (selector) => row.querySelector(selector)?.getBoundingClientRect();
      const address = box('.host-address');
      const text = row.querySelector('.host-address');
      return {
        left: address.left - box('.device-mark').right,
        inside: address.bottom <= row.getBoundingClientRect().bottom,
        complete: text.scrollWidth <= text.clientWidth && text.scrollHeight <= text.clientHeight,
        lower: address.top >= box('.host-name').bottom - 1,
        width: address.width, env: box('em.env')?.width,
        title: row.querySelector('[data-act=connect]').title,
        text: row.querySelector('.host-address').textContent,
      };
    }));
    assert.equal(rows.length, 3);
    for (const row of rows) {
      assert.ok(row.left > 0 && row.inside && row.complete && row.lower && row.width > 155, JSON.stringify(row));
      assert.ok(row.env == null || (row.env > 0 && row.env < 48));
      assert.match(row.title, /^target-\d(?:\.long-region-name\.internal)?\.example\.org:2222$/);
      assert.equal(row.title, row.text);
    }
    assert.equal(await page.locator('#home .primary:visible').count(), 1);
    assert.equal(await page.locator('#home .primary').getAttribute('data-act'), 'add');
    assert.ok(await page.evaluate(() => {
      const home = document.querySelector('#home');
      return home.scrollWidth <= home.clientWidth;
    }));
  }
  assert.equal(await page.locator('#status').evaluate((el) => el.offsetHeight), 26);
  assert.ok(await page.locator('#status button:visible').evaluateAll((buttons) =>
    buttons.every((el) => el.offsetHeight >= 24 && el.offsetWidth >= 24)));
});

test('both quick connection paths reject credentials before matching or prefilling', async (ctx) => {
  const page = await fixture(ctx);
  const secret = 'user:sentinel@host';
  await page.fill('#search-dev', secret);
  await page.press('#search-dev', 'Enter');
  assert.equal(await page.inputValue('#search-dev'), '');
  assert.equal(await page.isVisible('#modal'), false);
  assert.equal(await page.evaluate(() => window.opens), 0);
  await page.click('[data-act=launch]');
  await page.fill('#pick-search', secret);
  await page.press('#pick-search', 'Enter');
  assert.equal(await page.inputValue('#pick-search'), '');
  assert.equal(await page.locator('#modal [name=user]').count(), 0);
  assert.doesNotMatch(await page.content(), /sentinel/);
  await page.fill('#pick-search', 'ops@new.example:22');
  await page.press('#pick-search', 'Enter');
  await page.waitForSelector('#manual');
  assert.equal(await page.inputValue('#manual [name=user]'), 'ops');
  assert.equal(await page.inputValue('#manual [name=password]'), '');
  await capture(page, 'add-device');
});

test('keyboard focus follows the device id after a snapshot and menu dismissal', async (ctx) => {
  const page = await fixture(ctx);
  const star = '[data-id=host0] [data-act=favorite]';
  await page.focus(star);
  await page.keyboard.press('Enter');
  await page.waitForSelector(star + '.star:focus');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.action-menu');
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-id=host0] [data-act=device-more]:focus');
});

test('general controls, scale label and customized shortcuts stay aligned', async (ctx) => {
  const page = await fixture(ctx);
  await page.click('#status [data-act=settings]');
  for (const width of [1180, 920, 500]) {
    await page.setViewportSize({ width, height: 660 });
    const layout = await page.locator('select[name=scale]').evaluate((el) => {
      const label = el.previousElementSibling;
      const range = document.createRange();
      range.selectNodeContents(label);
      return [range.getClientRects().length, el.offsetHeight, el.offsetWidth,
        el.getBoundingClientRect().top >= label.getBoundingClientRect().bottom];
    });
    assert.deepEqual(layout.slice(0, 2), [1, 30]);
    assert.ok(layout[2] >= 160 && layout[2] <= 220);
    assert.equal(layout[3], width === 500);
  }
  await page.click('#shortcuts');
  await page.fill('#modal input[name=p]', 'q');
  await page.fill('#modal input[name=t]', 'r');
  await page.click('#modal [type=submit]');
  await page.waitForSelector('[data-act=palette][title$="Shift Q"]');
  await page.keyboard.press('Control+Shift+p');
  assert.equal(await page.isVisible('#command-query'), false);
  await page.keyboard.press('Control+Shift+q');
  await page.waitForSelector('#command-query');
  assert.match(await page.innerText('#command-list'), /Ctrl Shift R/);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+Shift+r');
  await page.waitForSelector('#pick-search');
});

test('tab rename and keyboard close keep the relevant tab reachable', async (ctx) => {
  const page = await fixture(ctx);
  await page.click('[data-act=local]');
  await page.waitForSelector('.xterm-helper-textarea:focus', { state: 'attached' });
  await page.keyboard.press('Control+k');
  assert.ok(await page.isVisible('#sessions'));
  await page.click('[data-act=launch]');
  await page.click('[data-pick=local]');
  await page.waitForSelector('.xterm-helper-textarea:focus', { state: 'attached' });
  const ids = await page.locator('[data-tab]').evaluateAll((tabs) => tabs.map((t) => t.dataset.tab));
  assert.equal(ids.length, 2);
  await capture(page, 'tabs');
  await page.focus('[data-act=rename-tab]');
  await page.keyboard.press('Enter');
  await page.fill('#modal [name=title]', 'Renamed');
  await page.press('#modal [name=title]', 'Enter');
  await page.waitForSelector('#tabs [data-act=tab]:focus');
  const focused = () => page.evaluate(() => document.activeElement.closest('[data-tab]')?.dataset.tab);
  assert.equal(await focused(), ids[1]);
  await page.focus('#tabs .on [data-act=close-tab]');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelectorAll('[data-tab]').length === 1);
  await page.waitForSelector('#tabs [data-act=tab]:focus');
  assert.equal(await focused(), ids[0]);
});

test('light shell, empty search and saved command settings', async (ctx) => {
  const page = await fixture(ctx);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.click('#status [data-act=settings]');
  await capture(page, 'update-settings');
  await page.click('[data-act=sec-commands]');
  await page.waitForSelector('#snippets');
  await capture(page, 'snippets');
  await page.click('[data-act=sec-appearance]');
  await page.click('[data-scheme=light]');
  await page.waitForSelector('html[data-mode=light]');
  await page.click('[data-act=home]');
  await capture(page, 'light-wide');
  await page.fill('#search-dev', 'missing-host');
  await page.waitForSelector('#groups .empty');
  await capture(page, 'empty-filter');
  assert.equal(await page.locator('#groups [data-act=connect]').count(), 0);
});
