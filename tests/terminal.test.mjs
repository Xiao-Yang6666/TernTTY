import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { linkStrip, safeEndpoint } from '../ui/tw.js';

test('SSH RTT accepts positive samples with inclusive 80 and 200 ms thresholds', () => {
  for (const [latency, bars] of [
    [undefined, 0], [NaN, 0], [0, 0], [-1, 0], [80, 3], [81, 2], [200, 2], [201, 1],
  ]) {
    const html = linkStrip({ state: 'online', latency });
    assert.ok(html.includes(`data-bars="${bars}"`));
    assert.ok(html.includes(bars ? latency + ' ms' : '—'));
  }
  for (const state of ['connecting', 'retrying', 'offline'])
    assert.doesNotMatch(linkStrip({ state, latency: 50 }), /50 ms/);
  for (const kind of ['local', 'wsl'])
    assert.equal(linkStrip({ kind, state: 'online', latency: 12 }), '');
});

test('endpoint labels omit identity and reject embedded secrets', () => {
  assert.equal(safeEndpoint('ssh://ops@example.org:22'), 'example.org:22');
  assert.equal(safeEndpoint({ host: '::1', port: 2222 }), '[::1]:2222');
  assert.equal(safeEndpoint('ops:secret@example.org'), '');
  assert.equal(safeEndpoint({ user: 'ops:secret', host: 'example.org' }), '');
});

// Bundle the real workspace, terminal and styles in memory. Each synthetic
// session has an independent PTY and monitor channel, even on the same host.
test('active pane telemetry, stable xterm geometry and keyboard dock controls', async (t) => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import '@xterm/xterm/css/xterm.css';
        import './ui/style.css';
        import { app, panel, updateDock } from './ui/common.js';
        import { newTab, active, selectTab, refreshTerminal } from './ui/sessions.js';
        import { syncWorkspace } from './ui/workspace.js';
        Object.assign(window, {
          app, panel, updateDock, newTab, active, selectTab, syncWorkspace, refreshTerminal,
        });
      `,
    },
    bundle: true, write: false, outfile: 'app.js',
    plugins: [{
      name: 'test-shell',
      setup(builder) {
        builder.onLoad({ filter: /[\\/]ui[\\/]app\.js$/ }, () => ({
          contents: 'export function render() {} export {render as reload, render as home, render as refreshHome, render as renderStatus, render as renderBar}',
        }));
      },
    }],
  });
  const browser = await chromium.launch({ channel: process.env.TERN_BROWSER || 'msedge' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.setDefaultTimeout(5000);
  const html = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
  await page.route('http://localhost/**', (route) => {
    const name = new URL(route.request().url()).pathname.slice(1);
    const file = name && outputFiles.find((f) => f.path.endsWith(name));
    return route.fulfill({
      contentType: !name ? 'text/html' : name.endsWith('.css') ? 'text/css' : 'text/javascript',
      body: name ? file?.text || '' : html,
    });
  });
  await page.addInitScript(() => {
    window.channels = [];
    window.sizes = [];
    let id = 0;
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      invoke: async (op, args) => {
        if (op === 'open_session') {
          setTimeout(() => args.output.onmessage(new TextEncoder().encode('host $ ')), 10);
          return ++id;
        }
        if (op === 'monitor' && args.enabled) channels.push(args.channel);
        if (op === 'resize') sizes.push(args);
      },
    };
    window.settle = () => new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  });
  await page.goto('http://localhost/');
  await page.evaluate(() => {
    app.prefs = { font: 14, typeface: 'Consolas', lineHeight: 1.2, blink: false };
    app.devices.push({ id: 'dev', name: 'ops:secret@host', user: 'ops', host: 'host', port: 22 });
    newTab(app.devices[0]);
  });
  await page.waitForFunction(() => channels.length === 1);
  const reading = page.locator('#ssh-link .tw-mono');
  assert.equal(await reading.textContent(), '—');
  assert.equal(await page.locator('.where').getAttribute('title'), 'host:22');
  await page.evaluate(() => {
    channels[0].onmessage({ latency: 33 });
    newTab(app.devices[0], 'row');
  });
  await page.waitForFunction(() => channels.length === 2);
  assert.doesNotMatch(await page.locator('#sessions').innerHTML(), /secret/);
  await page.evaluate(() => {
    channels[1].onmessage({ latency: 91 });
    channels[0].onmessage({ latency: 777 });
  });
  assert.equal(await reading.textContent(), '91 ms');
  const drift = await page.evaluate(async () => {
    await settle();
    const p = active();
    const geometry = () => [p.term.cols, p.term.rows, p.el.clientWidth, p.el.clientHeight].join('/');
    const before = geometry();
    let fits = 0;
    const fit = p.fit.fit.bind(p.fit);
    p.fit.fit = () => { fits++; fit(); };
    sizes.length = 0;
    const start = performance.now();
    let changed = false;
    do {
      const cpu = Math.floor(performance.now()) % 101;
      channels[1].onmessage({ cpu, memory: cpu, total: 100, capacity: 100, disk: 20, latency: cpu * 10 });
      await new Promise(requestAnimationFrame);
      changed ||= before !== geometry();
    } while (performance.now() - start < 10000);
    return { changed, fits, sizes: sizes.length, monitors: channels.length };
  });
  assert.deepEqual(drift, { changed: false, fits: 0, sizes: 0, monitors: 2 });
  await page.evaluate(() => {
    active().ready = false;
    active().state = 'offline';
    syncWorkspace();
    channels[1].onmessage({ latency: 99 });
  });
  assert.equal(await reading.textContent(), '—');
  assert.equal(await page.evaluate(() => active().sample), null);
  await page.locator('.pane').first().click();
  await page.waitForFunction(() => channels.length === 3);
  await page.evaluate(() => {
    app.drawer = 'tunnels';
    panel('Tunnels', '');
  });
  for (const [grip, dimension, key] of [
    ['#dock-grip', 'height', 'ArrowUp'], ['#side-grip', 'width', 'ArrowLeft'],
  ]) {
    const size = async () => (await page.locator('#dock-stack').boundingBox())[dimension];
    const initial = await size();
    await page.locator(grip).press(key);
    assert.ok(await size() > initial);
    await page.locator(grip).press('Enter');
    assert.equal(await size(), initial);
    await page.evaluate(() => { app.prefs.dockRight = true; updateDock(); });
  }
  for (const wsl of [false, true]) {
    await page.evaluate((wsl) => { newTab(null, '', wsl); }, wsl);
    assert.equal(await page.locator('#ssh-link').count(), 0);
  }
  const restored = await page.evaluate(async () => {
    await settle();
    const [split, local] = app.tabs;
    const p = split.active, original = p.term;
    app.prefs.font = 20;
    refreshTerminal();
    const problems = [];
    for (let i = 0; i < 20; i++) {
      const scale = [0.9, 1, 1.1, 1.25, 1.5][i % 5];
      document.documentElement.style.zoom = scale;
      document.documentElement.style.setProperty('--scale', scale);
      split.el.style.flexDirection = i % 2 ? 'column' : 'row';
      selectTab(split);
      await settle();
      const screen = p.el.querySelector('.xterm-screen').getBoundingClientRect();
      const host = p.el.querySelector('.console').getBoundingClientRect();
      if (!screen.height || screen.bottom > host.bottom + 1 || screen.right > host.right + 1)
        problems.push({ i, scale, screen: screen.toJSON(), host: host.toJSON() });
      selectTab(local);
      await settle();
    }
    return { same: p.term === original, pending: !!(p.pendingOptions || p.pendingFit), problems };
  });
  assert.deepEqual(restored, { same: true, pending: false, problems: [] });
});
