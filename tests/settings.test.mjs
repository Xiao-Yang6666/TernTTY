import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { validatePack, contrast } from '../ui/extension-api.js';
import { workbenchTokens } from '../ui/tw.js';

const read = (file) => readFileSync(new URL('../ui/' + file, import.meta.url), 'utf8');
const theme = validatePack({
  ...JSON.parse(read('themes.json'))[0], id: 'fixture.dim',
  ui: { bg: '#000000', panel: '#000000', text: '#777777', muted: '#606060', accent: '#606060' },
});
let browser;
const assets = new Map();
before(async () => {
  const bundle = await build({
    entryPoints: ['ui/app.js', 'ui/plugin.js'], bundle: true, write: false, outdir: 'dist',
  });
  for (const file of bundle.outputFiles) assets.set(basename(file.path), file.text);
  browser = await chromium.launch({ channel: process.env.TERN_BROWSER || 'msedge' });
});
after(() => browser?.close());

async function fixture(t, imported = false) {
  const context = await browser.newContext({ viewport: { width: 920, height: 600 } });
  t.after(() => context.close());
  context.setDefaultTimeout(5000);
  await context.route('https://settings.test/**', (route) => {
    const file = basename(route.request().url());
    if (file === 'index.html' || file === 'plugin.html')
      return route.fulfill({ contentType: 'text/html', body: read(file) });
    if (file === 'terntty.png') return route.fulfill({
      contentType: 'image/png', body: readFileSync(new URL('../icons/terntty.png', import.meta.url)),
    });
    if (!assets.has(file)) return route.abort();
    return route.fulfill({
      contentType: file.endsWith('.js') ? 'application/javascript' : 'text/css',
      body: assets.get(file),
    });
  });
  await context.addInitScript((theme) => {
    const callbacks = [];
    window.events = {};
    window.requests = [];
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback: (fn) => callbacks.push(fn) - 1,
      invoke: async (cmd, args) => {
        if (cmd === 'plugin:event|listen') window.events[args.event] = callbacks[args.handler];
        if (cmd === 'plugin_context') return {
          name: '本机', tool: { name: '日志检测', action: '运行', capability: 'events.read' },
        };
        if (cmd === 'backup_unlock') return { session: 'test', ttl: 300 };
        if (cmd === 'backup_action') return {
          provider: 'webdav', interval: 24, endpoint: 'https://example.test/' + 'a'.repeat(900),
          last: 10000, next: 20000, ok: false, error: 'x'.repeat(1000),
        };
        if (cmd !== 'control') return;
        if (args.op === 'snapshot') return {
          devices: [{ id: 'atlas', name: 'Atlas', host: 'atlas.example.org', user: 'ops', port: 22,
            access: 'read', ui_access: 'write', mode: 'ask', group: '', auth: 'config', root: '', allow: [] }],
          recent: [{ id: 'atlas', at: 10000 }], folders: [], tools: [], allow: ['uptime', 'df -h'], manage: ['restart'],
          version: 'test', prefs: theme ? { theme: theme.id, packs: [theme] } : {},
        };
        if (args.op === 'config') return { mcpServers: { terntty: { env: { SSH_AS_TOKEN: 'TOKEN_SENTINEL' } } } };
        if (args.op === 'queue') return structuredClone(window.requests);
        if (args.op === 'audit') return [{ device: 'Atlas', ts: 10000, action: 'uptime', result: '成功' }];
      },
    };
  }, imported ? theme : null);
  const page = await context.newPage();
  await page.goto('https://settings.test/index.html');
  await page.waitForFunction(() => !!window.events['queue-updated']);
  return page;
}

async function shot(page, name) {
  if (!process.env.TERN_PREVIEW) return;
  await page.bringToFront();
  await page.screenshot({
    path: process.env.TERN_PREVIEW + '/' + name + '.png', animations: 'disabled', timeout: 15000,
  });
}

test('multiple approvals keep focus by id, hide raw content and never default to approval', async (t) => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.requests = ['one', 'two', 'three', 'four'].map((id, i) => ({
      id, device: 'Atlas ' + id, host: 'atlas.example.org', access: 'read', mode: 'ask',
      risk: 'query', environment: i === 3 ? 'prod' : 'test',
      expires: Math.floor(Date.now() / 1000) + (i < 2 ? 80 : -1),
      summary: 'RAW_SENTINEL', reason: '需要确认', action: { kind: 'exec' },
    }));
    window.events['open-approvals']({ payload: { id: 'two' } });
  });
  await page.waitForSelector('.approval[data-id=two]:focus');
  assert.equal(await page.locator('.queue .primary').count(), 0);
  assert.equal(await page.locator('.queue button:disabled').count(), 4);
  assert.doesNotMatch(await page.textContent('.queue'), /RAW_SENTINEL/);
  await shot(page, 'approval-many');
  await page.click('[data-id=two] summary');
  await page.waitForSelector('[data-id=two] pre');
  assert.equal(await page.innerText('[data-id=two] pre'), 'RAW_SENTINEL');
  await page.focus('[data-id=two] [data-act=reject]');
  await page.evaluate(() => {
    window.requests.reverse();
    window.events['queue-updated']({});
  });
  await page.waitForSelector('.approval:first-child[data-id=four]');
  await page.waitForSelector('[data-id=two] [data-act=reject]:focus');
});

test('production requires an explicit check and UI permissions stay separate from MCP', async (t) => {
  const page = await fixture(t);
  await page.hover('[data-act=connect]');
  await page.click('[data-act=policy]');
  const groups = await page.locator('.policy-group').evaluateAll((els) =>
    els.map((el) => Math.round(el.getBoundingClientRect().x)));
  assert.equal(groups.length, 2);
  assert.ok(groups[1] > groups[0]);
  await shot(page, 'device-policy');
  await page.fill('[name=root]', '');
  for (const access of ['read', 'write']) {
    await page.click(`label:has([name=access][value=${access}])`);
    assert.match(await page.innerText('#root-help.tw-alert'), /未设置 MCP 文件根目录/);
    assert.equal(await page.inputValue('[name=root]'), '');
  }
  await page.click('[data-root="/srv/app"]');
  assert.equal(await page.inputValue('[name=root]'), '/srv/app');
  await page.fill('[name=root]', '');
  await page.click('label:has([name=access][value=all])');
  await page.click('label:has([name=mode][value=full])');
  assert.match(await page.innerText('#root-help'), /run_shell.*全盘/);
  assert.match(await page.innerText('#mode-help'), /未标环境.*生产设备/);
  assert.equal(await page.inputValue('[name=root]'), '');
  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    window.requests = [{
      id: 'prod', device: 'Atlas', host: 'atlas.example.org', access: 'all', mode: 'ask',
      risk: 'overwrite', environment: 'prod', expires: Math.floor(Date.now() / 1000) + 90,
      summary: '覆盖文件', action: { kind: 'write', path: '/tmp/example', content: 'example' },
    }];
    window.events['open-approvals']({ payload: { id: 'prod' } });
  });
  await page.waitForSelector('.approval:focus');
  assert.equal(await page.isDisabled('.approval-prod-button'), true);
  assert.equal(await page.isEnabled('[data-act=reject]'), true);
  await shot(page, 'production');
  await page.check('[data-confirm-production]');
  assert.equal(await page.isEnabled('.approval-prod-button'), true);
});

test('MCP token sentinel is never embedded, and blur clears disclosure', async (t) => {
  const page = await fixture(t);
  await page.click('[data-act=settings]');
  await page.click('[data-act=sec-connect]');
  assert.equal(await page.inputValue('#mcp-token'), '');
  assert.equal(await page.locator('.settings-page .primary').count(), 1);
  await page.click('[data-act=reveal-token]');
  assert.equal(await page.inputValue('#mcp-token'), 'TOKEN_SENTINEL');
  assert.doesNotMatch(await page.content(), /TOKEN_SENTINEL/);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  assert.equal(await page.inputValue('#mcp-token'), '');
  for (const section of ['policy', 'audit']) {
    await page.click('[data-act=sec-' + section + ']');
    await page.waitForSelector(section === 'policy' ? '.block' : '.log');
    if (section === 'policy') await page.click('.block summary');
    await shot(page, section);
  }
});

test('independent plugin uses the same calibrated imported theme and live high contrast', async (t) => {
  const page = await fixture(t, true);
  const plugin = await page.context().newPage();
  await plugin.goto('https://settings.test/plugin.html');
  await plugin.waitForSelector('#tool-run');
  assert.match(read('plugin.js'), /applyWorkbench\(pack,/);
  for (const high of [false, true]) {
    if (high) {
      await page.bringToFront();
      await page.click('[data-act=settings]');
      await page.check('input[name=highContrast]');
    }
    const expected = workbenchTokens(theme, high);
    assert.ok(contrast(expected['--tw-ink-primary'], expected['--tw-bg-active']) >= (high ? 11 : 7));
    for (const view of [page, plugin]) {
      await view.waitForFunction(({ high, expected }) => {
        const root = document.documentElement;
        return root.hasAttribute('data-tw') && root.classList.contains('contrast') === high &&
          Object.entries(expected).every(([key, value]) => root.style.getPropertyValue(key) === value);
      }, { high, expected });
    }
  }
  await page.selectOption('select[name=scale]', '150');
  await plugin.waitForFunction(() => document.documentElement.style.zoom === '1.5');
  assert.ok(await plugin.evaluate(() =>
    document.querySelector('#plugin-window').getBoundingClientRect().bottom <= innerHeight + 1));
  await shot(plugin, 'tool-window');
});

test('scheduled backup wraps long endpoints and errors at narrow widths', async (t) => {
  const page = await fixture(t);
  await page.click('[data-act=settings]');
  await page.click('[data-act=sec-backup]');
  await page.click('#unlock');
  await page.click('.bk-tabs [data-mode="2"]');
  await page.waitForSelector('.bk-plan');
  assert.equal(await page.locator('#backup .primary').count(), 1);
  for (const scale of [1, 1.5]) {
    await page.evaluate((zoom) => { document.documentElement.style.zoom = zoom; }, scale);
    for (const selector of ['#backup', '.bk-plan', '#backup-form', '#security-content']) {
      const spill = await page.locator(selector).evaluate((el) => el.scrollWidth - el.clientWidth);
      assert.ok(spill <= 1, selector + ' overflowed by ' + spill);
    }
  }
});
