// Render the bundled UI with synthetic IPC. Never read the desktop database or open an SSH connection.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';
const browser = await chromium.launch({
  channel: process.env.TERN_BROWSER || 'msedge',
  headless: true,
});
try {
  const page = await browser.newPage({
    viewport: { width: 1180, height: 660 },
    deviceScaleFactor: 1.5,
  });
  page.setDefaultTimeout(6000);
  const folder = process.env.TERN_PREVIEW || 'docs/images';
  mkdirSync(folder, { recursive: true });
  const snap = async (name) => {
    await page.mouse.move(4, 4);
    await page.screenshot({ path: folder + '/' + name + '.png', animations: 'disabled' });
  };
  await page.context().addInitScript(() => {
    const machine = {
      id: 'demo',
      name: 'Atlas · API',
      host: 'atlas.example.org',
      user: 'dev',
      port: 22,
      auth: 'key',
      access: 'read',
      mode: 'ask',
      group: '',
      allow: [],
      favorite: true,
    };
    const devices = [
      machine,
      ...['Orion · Web', 'Vega · Build', 'Lyra · Cache', 'Nova · Lab'].map((name, i) => ({
        ...machine,
        id: 'demo' + i,
        name,
        host: name.split(' ')[0].toLowerCase() + '.example.org',
        favorite: i === 0,
        access: i === 0 ? 'write' : 'off',
      })),
    ];
    const recent = devices.map((d, i) => ({
      id: d.id,
      at: Math.floor(Date.now() / 1000) - [120, 900, 7200, 19000, 89200][i],
    }));
    const queue = [
      {
        id: 'request',
        device: machine.name,
        host: machine.host,
        reason: '该设备要求逐次确认',
        summary: 'df -h',
        action: { kind: 'exec' },
        access: 'read',
        mode: 'ask',
        expires: Math.floor(Date.now() / 1000) + 86,
      },
    ];
    window.filesCalled = 0;
    window.operations = [];
    window.inputs = [];
    const docker = {
      id: 'tern.docker',
      capability: 'docker.containers',
      name: 'Docker 容器',
      revision: '1',
      enabled: true,
      scopes: ['demo', 'demo0'],
    };
    const clam = {
      id: 'tern.clam',
      name: '文件检查',
      capability: 'files.clamav',
      revision: '3',
      action: '检查引擎',
      enabled: true,
      scopes: ['demo0'],
      presentation: 'window',
    };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback: () => 1,
      invoke: async (cmd, args) => {
        if (cmd === 'control') {
          if (args.op === 'snapshot')
            return {
              devices,
              recent,
              enabled: true,
              folders: [],
              version: '0.6.2',
              prefs: { font: 16, typeface: 'Consolas' },
              tools: [
                docker,
                clam,
                {
                  id: 'sample.overview',
                  capability: 'sessions.count',
                  name: '会话概览',
                  revision: '2',
                  enabled: true,
                  scopes: ['window'],
                  presentation: 'window',
                },
                {
                  id: 'tern.logs',
                  capability: 'events.read',
                  name: '日志检测',
                  revision: '1',
                  enabled: true,
                  scopes: ['local'],
                },
              ],
              queue,
            };
          if (args.op === 'queue') return queue;
          if (args.op === 'remember') return recent;
        }
        if (cmd === 'input') {
          window.inputs.push(args.text);
          return;
        }
        if (cmd === 'open_plugin_window') {
          const url = new URL('plugin.html', location.href);
          url.searchParams.set('id', args.id || '');
          url.searchParams.set('plugin', args.plugin);
          window.open(url.href, '_blank');
          return;
        }
        if (cmd === 'plugin_context') {
          const p = new URLSearchParams(location.search);
          const id = p.get('id');
          if (p.get('plugin') === 'sample.overview')
            return {
              tool: {
                id: 'sample.overview',
                name: '会话概览',
                scope: 'window',
                capability: 'sessions.count',
                action: '刷新统计',
                revision: '2',
              },
              total: 2,
              name: '当前窗口',
              id: null,
            };
          const d = devices.find((d) => id === 'session-' + d.id);
          return {
            tool: p.get('plugin') === 'tern.clam' ? clam : docker,
            id,
            name: d.name,
            access: d.access,
          };
        }
        if (cmd === 'run_plugin') {
          if (args.request.plugin === 'tern.clam') return { headline: '引擎可用', ready: true };
          if (args.request.plugin === 'sample.overview')
            return { headline: '2 个在线会话', rows: [['在线比例', '100%']] };
          const d = args.request.docker;
          window.operations.push(d.op);
          if (d.op === 'list')
            return {
              summary: { headline: '2 个容器 · 1 个运行中', rows: [] },
              containers: ['api', 'worker'].map((name, i) => ({
                name,
                id: (i ? 'a' : 'b').repeat(64),
                state: i ? 'exited' : 'running',
                status: i ? 'Exited (0)' : 'Up 3 hours',
                image: 'example/' + name + ':stable',
                ports: '8080/tcp',
                created: '2026-01-01',
              })),
            };
          if (d.op === 'logs')
            return { logs: 'example server listening\nERROR <script>text</script>\nOK\n' };
          throw Error('已取消操作');
        }
        if (cmd === 'open_session') {
          const teal = '\x1b[38;2;101;223;190m',
            blue = '\x1b[38;2;143;183;255m',
            gray = '\x1b[38;2;144;155;175m',
            end = '\x1b[0m';
          const prompt =
            teal + 'dev@atlas' + end + ' ' + blue + '~/workspace' + end + ' ' + teal + '❯ ' + end;
          const lines = [
            gray + 'Ubuntu 24.04 LTS  ·  x86_64  ·  atlas.example.org' + end,
            '',
            prompt + 'git status --short',
            teal + ' A' + end + ' src/cache.rs',
            blue + ' M' + end + ' src/main.rs',
            '',
            prompt + 'cargo test --quiet',
            '',
            gray + 'running 4 tests' + end,
            'test cache::tests::expires_after_ttl ... ' + teal + 'ok' + end,
            'test cache::tests::stores_new_value ... ' + teal + 'ok' + end,
            'test api::tests::health_check ... ' + teal + 'ok' + end,
            'test api::tests::empty_response ... ' + teal + 'ok' + end,
            '',
            'test result: ' + teal + 'ok' + end + '. 4 passed; 0 failed; 0 ignored',
            '',
            prompt + 'ls -F',
            blue + 'assets/  docs/  src/  tests/  ' + end + 'Cargo.toml  README.md',
            '',
            prompt,
          ];
          setTimeout(() => args.output.onmessage(new TextEncoder().encode(lines.join('\r\n'))), 50);
          return 'session-' + args.device;
        }
        if (cmd === 'monitor' && args.enabled)
          setTimeout(
            () =>
              args.channel.onmessage({ cpu: 12, memory: 5, total: 16, disk: 42, capacity: 100 }),
            20,
          );
        if (cmd === 'files') {
          window.filesCalled++;
          if (window.delayFiles) await new Promise((resolve) => (window.finishFiles = resolve));
          const path = '/home/dev/workspace';
          const entries = [
            'assets',
            'docs',
            'src',
            'tests',
            'Cargo.lock',
            'Cargo.toml',
            'LICENSE',
            'README.md',
            'rustfmt.toml',
          ].map((name, i) => ({
            name,
            dir: i < 4,
            time: 1735600000,
            size: [0, 0, 0, 0, 38612, 2140, 11357, 7820, 90][i],
            mode: '0644',
          }));
          args.progress.onmessage({ path, entries });
          return { path, count: entries.length };
        }
        return null;
      },
    };
  });
  await page.goto(new URL('../dist/index.html', import.meta.url).href);
  await page.locator('[data-act=connect]').first().waitFor();
  await snap('home');
  await page.locator('[data-act=connect]').first().click();
  const click = (sel) => page.locator(sel).first().click();
  await page.locator('#readings').getByText('12%').waitFor();
  assert.equal(await page.evaluate(() => window.filesCalled), 0);
  await click('[data-act=launch]');
  await page.locator('[data-pick=wsl]').waitFor();
  await page.locator('[data-pick=local]').waitFor();
  await snap('launcher');
  await page.fill('#pick-search', 'atlas');
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('[data-tab]').count(), 1);
  async function openTool(id) {
    const opened = page.waitForEvent('popup');
    await click('[data-tool="' + id + '"]');
    const child = await opened;
    child.setDefaultTimeout(5000);
    await child.waitForLoadState();
    assert.equal(await page.isVisible('#modal'), false);
    return child;
  }
  await snap('plugin-rail');
  const child = await openTool('tern.docker');
  await child.setViewportSize({ width: 990, height: 650 });
  await child.locator('[data-container]').first().click();
  await child.locator('#docker-log').getByText('listening', { exact: false }).waitFor();
  assert.equal(await child.locator('[data-container-op]').count(), 0);
  await child.fill('#log-search', 'error');
  assert.equal(await child.innerText('#docker-log'), 'ERROR <script>text</script>');
  await child.screenshot({ path: folder + '/docker.png' });
  await page.bringToFront();
  await page.locator('.xterm-helper-textarea').first().focus();
  await page.keyboard.type('abc');
  await page.waitForFunction(() => window.inputs.join('').includes('abc'));
  assert.equal(await child.inputValue('#log-search'), 'error');
  await click('#instruments [data-act=files]');
  await page.locator('[data-entry]').first().waitFor();
  await snap('workspace');
  await page.locator('[data-entry]').first().click({ button: 'right' });
  await page.locator('[data-rename]').waitFor();
  await snap('files-menu');
  await page.keyboard.press('Escape');
  await click('[data-act=fs-more]');
  await click('[data-rename]');
  await page.locator('#modal [name=name]').waitFor();
  await page.keyboard.press('Escape');
  await page.evaluate(() => (window.delayFiles = true));
  await click('[data-act=fs-refresh]');
  await click('[data-act=fs-more]');
  assert.equal(await page.isDisabled('[data-rename]'), true);
  await page.evaluate(() => window.finishFiles());
  await page.locator('.action-menu').waitFor({ state: 'detached' });
  await click('#instruments [data-act=files]');
  assert.equal(await page.isVisible('#drawer'), false);
  await click('#instruments [data-act=files]');
  assert.equal(await page.evaluate(() => window.filesCalled), 2);
  assert.equal(await page.isVisible('#list-progress'), false);
  await click('[data-act=home]');
  await click('[data-act=tab]');
  assert.equal(await page.isVisible('#drawer'), false);
  assert.equal(await page.evaluate(() => window.filesCalled), 2);
  await page.locator('[data-act=approvals]').click();
  await page.locator('[data-act=approve]').waitFor();
  await snap('approval');
  await click('[data-act=close-panel]');
  await page.keyboard.press('Control+Shift+t');
  await click('[data-pick][data-id=demo0]');
  await page.locator('#readings').getByText('12%').waitFor();
  const second = await openTool('tern.docker');
  await second.locator('[data-container]').first().click();
  await second.click('[data-container-op=stop]');
  await second.locator('#docker-status').getByText('已取消操作').waitFor();
  await second.locator('[data-container]').nth(1).click();
  await second.locator('[data-container-op=start]').waitFor();
  assert.equal(await child.inputValue('#log-search'), 'error');
  await second.close();
  const overview = await openTool('sample.overview');
  await overview.getByText('在线比例').waitFor();
  await overview.close();
  const scanner = await openTool('tern.clam');
  await scanner.click('#tool-run');
  await scanner.fill('#scan-path', '/tmp/test');
  await scanner.click('#scan-start');
  await scanner.locator('#modal[open]').waitFor();
  await scanner.click('#modal [data-act=cancel]');
  assert.equal(await scanner.isVisible('#modal'), false);
  await scanner.close();
  await child.close();
  await click('[data-act=launch]');
  await click('[data-pick=local]');
  await click('[data-act=launch]');
  await click('[data-pick=wsl]');
  assert.equal(await page.locator('[data-tab]').count(), 4);
  console.log('Workspace, Docker, SFTP, launch picker passed');
} finally {
  await browser.close();
}
