import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { contrast, validatePack } from '../ui/extension-api.js';
import { applyWorkbench, safeEndpoint, safeNotice, linkStrip } from '../ui/tw.js';

const themes = JSON.parse(readFileSync(new URL('../ui/themes.json', import.meta.url)));
const surfaces = ['bg-canvas', 'bg-shell', 'bg-surface', 'bg-input', 'bg-hover',
  'bg-active', 'selected-row', 'selected-row-hover'];
const ratios = {
  'ink-primary': 7, 'ink-secondary': 5.5, 'ink-tertiary': 4.5, 'ink-muted': 3,
  'border-control': 3, 'border-focus': 3, 'accent-text': 4.5,
};
for (const kind of ['live', 'warn', 'danger', 'info']) {
  ratios['status-' + kind] = 4.5;
  ratios['status-' + kind + '-border'] = 3;
}
function verify(pack) {
  const original = structuredClone(pack);
  for (const high of [false, true]) {
    const tokens = applyWorkbench(pack, high);
    const color = (key) => tokens['--tw-' + key];
    for (const surface of surfaces) {
      for (const [key, minimum] of Object.entries(ratios)) {
        const ratio = contrast(color(key), color(surface));
        assert.ok(ratio >= (high ? Math.max(4.5, minimum) : minimum),
          [pack.id, high, key, surface, ratio].join(' '));
      }
    }
    for (const fill of ['accent', 'accent-hover'])
      assert.ok(contrast(color('accent-ink'), color(fill)) >= 4.5);
  }
  assert.deepEqual(pack, original);
}
for (const theme of themes) test(theme.id + ' contrast', () => verify(theme));
test('a valid imported theme can still need workbench calibration', () => {
  const pack = validatePack({
    ...themes[0], id: 'example.graphite',
    ui: { bg: '#555555', panel: '#555555', text: '#dddddd', muted: '#aaaaaa', accent: '#aaaaaa' },
  });
  assert.ok(contrast(pack.ui.text, pack.ui.panel) < 7);
  verify(pack);
});
test('low contrast imports preserve the source palette', () => {
  for (const mode of ['dark', 'light']) {
    const ui = Object.fromEntries(Object.keys(themes[0].ui).map((key) => [key, '#888888']));
    verify({ id: 'custom', mode, ui });
  }
});

test('reject credentials before presentation', () => {
  for (const value of ['user:secret@host', 'ssh://user:secret@host:22', 'user%3Asecret@host']) {
    assert.equal(safeEndpoint(value), '');
    assert.doesNotMatch(safeNotice(Error('Failed ' + value)), /secret/);
  }
  assert.equal(safeEndpoint({ user: 'user:secret', host: 'host' }), '');
  assert.equal(safeEndpoint('ssh://ops@host:22'), 'host:22');
  assert.equal(safeEndpoint('ops@host:22'), 'host:22');
  assert.equal(safeEndpoint({ host: '::1', port: 22 }), '[::1]:22');
  assert.doesNotMatch(safeNotice('token=sentinel'), /sentinel/);
  assert.equal(safeNotice('Connection refused'), 'Connection refused');
});
test('RTT is only current on a live SSH connection', () => {
  for (const [latency, bars] of [[80, 3], [81, 2], [200, 2], [201, 1], [NaN, 0], [0, 0]]) {
    const html = linkStrip({ state: 'online', latency });
    assert.ok(html.includes('data-bars="' + bars + '"'));
    if (!bars) assert.ok(html.includes('—'));
  }
  assert.doesNotMatch(linkStrip({ state: 'offline', latency: 54 }), /54 ms/);
  for (const kind of ['local', 'wsl']) assert.equal(linkStrip({ kind }), '');
});

test('shared UI guards notices, handles clipboard denial and restores focus layer by layer', async (ctx) => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: "import './ui/style.css'; import './ui/appearance.css'; export * from './ui/common.js';",
    },
    globalName: 'ui', bundle: true, write: false, outdir: 'dist',
  });
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  ctx.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  await page.route('https://fixture.test/', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<html data-tw><button id="start">Start</button><dialog id="modal"></dialog>' +
      '<div id="toast" role="status" hidden></div></html>',
  }));
  await page.goto('https://fixture.test/');
  for (const file of outputFiles) {
    if (file.path.endsWith('.css')) await page.addStyleTag({ content: file.text });
    else await page.addScriptTag({ content: file.text });
  }
  const capture = async (name) => {
    if (process.env.TW_SHOTS)
      await page.screenshot({ path: process.env.TW_SHOTS + '/' + name + '.png' });
  };
  const result = await page.evaluate((pack) => {
    ui.applyWorkbench(pack, true);
    const raw = 'user:secret@host';
    ui.fail(Error(raw));
    return [ui.notices[0].message, ui.$('#toast').textContent, ui.btn('open', null, raw),
      ui.address({ host: 'host', user: 'user:secret' }), ui.field('用户名', 'user', 'user:secret')];
  }, themes[0]);
  assert.doesNotMatch(result.join(' '), /secret/);
  assert.equal(await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async () => { throw Error('secret'); },
    } });
    return ui.copyText('secret', 'copied');
  }), false);
  assert.match(await page.textContent('#toast'), /无法访问剪贴板/);
  await capture('clipboard-error');
  await page.evaluate(() => {
    ui.$('#toast').hidden = true;
    ui.actionMenu(ui.$('#start'), [['edit', '编辑设备', 'Pencil', () => {}]]);
  });
  await capture('menu');
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'start');
  await page.evaluate(() => {
    ui.dialog('新建连接', '<input type="password" autofocus id="key">', '保存', () => {});
    ui.$('#key').value = 'dummy';
    ui.confirmAction('确认', 'user:secret@host', () => {});
  });
  assert.doesNotMatch(await page.textContent('#modal'), /secret/);
  await capture('confirm');
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'key');
  assert.equal(await page.inputValue('#key'), 'dummy');
  await capture('focus');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !ui.modal.open && !ui.$('#key').value);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'start');
});
