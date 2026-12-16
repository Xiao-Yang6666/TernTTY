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
  const errors = [];
  page.on('pageerror', (e) => {
    errors.push(String(e));
    console.error(e);
  });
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
      kind: 'tool',
      official: true,
      version: '1.2.0',
      action: '打开容器',
      mcp: [
        { name: 'list', operation: 'docker.list' },
        { name: 'logs', operation: 'docker.logs' },
        { name: 'search_logs', operation: 'docker.search_logs' },
        { name: 'log_summary', operation: 'docker.log_summary' },
        { name: 'log_context', operation: 'docker.log_context' },
      ],
      id: 'tern.docker',
      capability: 'docker.containers',
      name: 'Docker 容器',
      revision: '1',
      enabled: true,
      scopes: ['demo', 'demo0'],
    };
    const clam = {
      kind: 'tool',
      official: true,
      version: '1.0.0',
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
        if (cmd === 'plugin_catalog') return [];
        if (cmd === 'control') {
          if (args.op === 'snapshot')
            return {
              devices,
              recent,
              enabled: true,
              folders: [],
              version: '0.6.5',
              prefs: { font: 16, typeface: 'Consolas' },
              tools: [
                docker,
                clam,
                {
                  kind: 'tool',
                  version: '1.0.0',
                  id: 'sample.overview',
                  capability: 'sessions.count',
                  name: '会话概览',
                  revision: '2',
                  enabled: true,
                  scopes: ['window'],
                  presentation: 'window',
                },
                {
                  kind: 'tool',
                  official: true,
                  version: '1.0.0',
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
          if (d.op === 'analyze') {
            window.logRequest = d;
            const stats = d.mode === 'summary';
            return {
              scanned: 10000,
              matched: 12,
              since: d.query.since,
              counts: { ERROR: 12 },
              scanLimited: true,
              resultLimited: !stats,
              truncated: true,
              exceptions: [{ name: 'TimeoutException', count: 8 }],
              repeated: [{ message: 'ERROR <script>timeout</script>', count: 6 }],
              rows: stats
                ? []
                : [
                    ...(d.query.context
                      ? [{ line: 9739, level: 'INFO', hit: false, text: 'Starting request' }]
                      : []),
                    {
                      line: 9740,
                      level: 'ERROR',
                      hit: true,
                      text: 'ERROR TimeoutException <script>timeout</script>',
                    },
                    ...(d.query.context
                      ? [
                          {
                            line: 9741,
                            level: 'OTHER',
                            hit: false,
                            text: '    at example.Client.request(Client.java:42)',
                          },
                        ]
                      : []),
                  ],
            };
          }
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
            return {
              logs: '2026-12-16T03:04:10.326Z INFO example server listening\n2026-12-16T03:04:12.516Z DEBUG Pool · 8 active connections\n2026-12-16T03:04:12.935Z WARN Request took 851 ms\nERROR <script>text</script>\n2026-12-16T03:04:14.175Z ERR Request timeout · /api/status\n2026-12-16T03:04:16.451Z INFO Request complete · 200 OK\n',
            };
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
          const r = args.request;
          if (r.op === 'read') {
            const content = r.path.endsWith('.md')
              ? '# Atlas · API\n\n## 快速开始\n\n服务配置位于 **config.yaml**。\n\n| 参数 | 默认值 |\n| --- | --- |\n| port | 8080 |\n| workers | 4 |\n\n> 修改配置后请检查日志。\n\n![图片](https://example.invalid/test.png) <script>alert(1)</script>'
              : '\uFEFF# Atlas configuration\r\nserver:\r\n  port: 8080\r\n  enabled: true\r\n  name: "Atlas"\r\nservices:\r\n  - api\r\n  - worker\r\n';
            return { content, size: content.length, revision: 'old' };
          }
          if (r.op === 'write') {
            window.saved = r;
            if (r.expected !== 'old') throw Error('远端内容已更改，未覆盖');
            return { size: r.content.length, revision: 'new' };
          }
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
            'config.yaml',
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
  assert.equal(await page.isVisible('#plugin-rail'), false);
  assert.equal(await page.locator('[data-act=files],[data-tool]').count(), 0);
  assert.equal(await page.isVisible('#dock'), false);
  await page.click('[data-act=approvals]');
  await page.locator('#modal[open] [data-act=approve]').waitFor();
  assert.equal(await page.isVisible('#drawer'), false);
  await page.keyboard.press('Escape');
  await page.locator('#modal[open]').waitFor({ state: 'detached' });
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
  await click('#plugin-rail [data-act=plugins]');
  await page.locator('#extension-float').waitFor();
  await snap('plugin-float');
  assert.equal(await page.isVisible('#sessions'), true);
  await page.fill('#plugin-filter', 'Docker');
  await page.keyboard.press('Escape');
  assert.equal(
    await page.evaluate(() => document.activeElement.classList.contains('xterm-helper-textarea')),
    true,
  );
  assert.equal(await page.locator('#plugin-rail [data-tool="tern.docker"]').count(), 0);
  assert.equal(Math.round((await page.locator('#plugin-rail').boundingBox()).width), 34);
  assert.equal(await page.locator('[data-act=docker]').count(), 1);
  await click('#dock [data-act=docker]');
  await page.locator('[data-container]').first().click();
  await page.locator('#docker-log').getByText('listening', { exact: false }).waitFor();
  assert.equal(page.context().pages().length, 1);
  assert.equal(await page.locator('[data-container-op]').count(), 0);
  await snap('docker');
  await click('[data-level=error]');
  assert.equal(await page.locator('#docker-log .log-error').count(), 2);
  await page.fill('#log-search', 'error');
  assert.equal(await page.innerText('#docker-log'), 'ERROR <script>text</script>');
  assert.equal(await page.locator('#docker-log script').count(), 0);
  await click('#log-analysis');
  await page.locator('#docker-status.partial').waitFor();
  assert.deepEqual(await page.evaluate(() => window.logRequest.query.levels), ['ERROR', 'FATAL']);
  assert.equal(await page.evaluate(() => window.logRequest.query.keyword), 'error');
  await page.selectOption('#log-since', '15m');
  await page.selectOption('#log-context', '10');
  await page.locator('#docker-log').getByText('Client.java', { exact: false }).waitFor();
  assert.equal(await page.evaluate(() => window.logRequest.mode), 'context');
  assert.equal(await page.evaluate(() => window.logRequest.query.since), '15m');
  await snap('log-context');
  await click('#log-stats');
  await page.locator('#docker-log').filter({ hasText: '重复错误' }).waitFor();
  assert.equal(await page.evaluate(() => window.logRequest.mode), 'summary');
  assert.equal(await page.locator('#docker-log script').count(), 0);
  await snap('log-summary');
  await page.fill('#log-search', 'timeout');
  await page.keyboard.press('Enter');
  await page.locator('#docker-log').getByText('Client.java', { exact: false }).waitFor();
  await click('#log-analysis');
  await page.fill('#log-search', 'error');
  const grip = await page.locator('#dock-grip').boundingBox();
  const height = await page.locator('#drawer').evaluate((el) => el.offsetHeight);
  await page.mouse.move(grip.x + 25, grip.y + 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + 25, grip.y - 44);
  await page.mouse.up();
  assert.ok((await page.locator('#drawer').evaluate((el) => el.offsetHeight)) > height + 35);
  await click('#dock [data-act=float-dock]');
  const box = await page.locator('#dock-stack').boundingBox();
  assert.equal(await page.isVisible('#dock [data-act=docker]'), true);
  await page.mouse.move(box.x + 360, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(box.x + 310, box.y - 35);
  await page.mouse.up();
  assert.ok((await page.locator('#dock-stack').boundingBox()).x < box.x - 35);
  await snap('floating');
  await page.keyboard.type('abc');
  await page.waitForFunction(() => window.inputs.join('').includes('abc'));
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => window.inputs.join('').includes('\x1b'));
  assert.equal(await page.isVisible('#docker-log'), true);
  await click('#dock [data-act=max-dock]');
  await page.locator('#desk.maximized').waitFor({ state: 'attached' });
  await click('#dock [data-act=max-dock]');
  await click('#dock [data-act=float-dock]');
  await click('#dock [data-act=move-dock]');
  await page.locator('#desk.right').waitFor({ state: 'attached' });
  await snap('docker-right');
  const rightBox = await page.locator('#dock-stack').boundingBox();
  const deskBox = await page.locator('#desk').boundingBox();
  assert.ok(Math.abs(rightBox.y - deskBox.y) < 1);
  assert.ok(Math.abs(rightBox.x + rightBox.width - deskBox.x - deskBox.width) < 1);
  const handle = await page.locator('#side-grip').boundingBox();
  await page.mouse.move(handle.x + 3, handle.y + 80);
  await page.mouse.down();
  await page.mouse.move(handle.x - 44, handle.y + 80);
  await page.mouse.up();
  assert.ok((await page.locator('#dock-stack').boundingBox()).width > rightBox.width + 35);
  assert.equal(
    await page
      .locator('#dock')
      .evaluate(
        (d) =>
          Math.abs(
            d.getBoundingClientRect().bottom -
              document.querySelector('#status').getBoundingClientRect().top,
          ) < 2,
      ),
    true,
  );
  await click('#dock [data-act=dock-close]');
  assert.equal(await page.isVisible('#dock [data-act=docker]'), true);
  await click('#dock [data-act=docker]');
  assert.equal(await page.isVisible('#desk.right #docker-log'), true);
  await click('#dock [data-act=move-dock]');
  await click('#dock [data-act=tunnels]');
  await page.locator('.tunnel-list').waitFor();
  await click('#dock [data-act=docker]');
  assert.equal(await page.inputValue('#log-search'), 'error');
  await click('#dock [data-act=files]');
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
  await click('#dock [data-act=files]');
  assert.equal(await page.isVisible('#drawer'), false);
  await click('#dock [data-act=files]');
  assert.equal(await page.evaluate(() => window.filesCalled), 2);
  assert.equal(await page.isVisible('#list-progress'), false);
  await page.getByText('README.md', { exact: true }).first().click();
  await page.locator('#doc-render h1').waitFor();
  assert.equal(await page.locator('#doc-render img,#doc-render script').count(), 0);
  await snap('markdown');
  await click('#doc-preview');
  await page.locator('.cm-content').waitFor();
  await click('#doc-close');
  await page.getByText('config.yaml', { exact: true }).first().click();
  await page.locator('.cm-content').waitFor();
  await snap('yaml');
  await page.keyboard.press('Control+End');
  await page.keyboard.type('version: 2');
  await page.keyboard.press('Control+s');
  await page.locator('#doc-status').getByText('已保存', { exact: false }).waitFor();
  const saved = await page.evaluate(() => window.saved);
  assert.ok(saved.content.startsWith('\uFEFF# Atlas configuration\r\n'));
  assert.ok(saved.content.endsWith('version: 2'));
  await page.keyboard.type('3');
  await page.keyboard.press('Control+s');
  await page.locator('#doc-status').getByText('未覆盖', { exact: false }).waitFor();
  await click('#doc-min');
  await click('#resume-document');
  await click('#doc-close');
  await click('#modal [type=submit]');
  await page.locator('#document-window').waitFor({ state: 'detached' });
  await click('[data-act=home]');
  assert.equal(await page.isVisible('#plugin-rail'), false);
  assert.equal(await page.isVisible('#dock'), false);
  await click('[data-act=tab]');
  assert.equal(await page.isVisible('#drawer'), false);
  assert.equal(await page.evaluate(() => window.filesCalled), 3);
  await page.locator('[data-act=approvals]').click();
  await page.locator('[data-act=approve]').waitFor();
  assert.equal(await page.isVisible('#dock [data-act=files]'), true);
  await snap('approval');
  await click('[data-act=close-panel]');
  await page.keyboard.press('Control+Shift+t');
  await click('[data-pick][data-id=demo0]');
  await page.locator('#readings').getByText('12%').waitFor();
  await click('#dock [data-act=docker]');
  const second = page;
  await second.locator('[data-container]').first().click();
  await second.click('[data-container-op=stop]');
  await second.locator('#docker-status').getByText('已取消操作').waitFor();
  await second.locator('[data-container]').nth(1).click();
  await second.locator('[data-container-op=start]').waitFor();
  assert.equal(await second.inputValue('#log-search'), '');
  await click('#dock [data-act=dock-close]');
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
  assert.deepEqual(errors, []);
  await click('[data-act=launch]');
  await click('[data-pick=local]');
  await click('[data-act=launch]');
  await click('[data-pick=wsl]');
  assert.equal(await page.locator('[data-tab]').count(), 4);
  console.log('Workspace, Docker, SFTP, launch picker passed');
} finally {
  await browser.close();
}
