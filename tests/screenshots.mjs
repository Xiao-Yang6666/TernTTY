// Render the bundled UI with synthetic IPC. Never read the desktop database or open an SSH connection.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
const browser = await chromium.launch({
  channel: process.env.TERN_BROWSER || 'msedge',
  headless: true,
});
try {
  const context = await browser.newContext({
    viewport: { width: 1180, height: 660 },
    deviceScaleFactor: 1.5,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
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
      ui_access: 'read',
      mode: 'ask',
      group: '',
      environment: 'prod',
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
        access: i === 0 ? 'all' : 'off',
        ui_access: i === 0 ? 'all' : 'write',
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
    window.fileJobs = [];
    window.events = {};
    window.openings = [];
    const listeners = new Map();
    let listener = 0;
    window.operations = [];
    window.inputs = [];
    const docker = {
      kind: 'tool',
      official: true,
      version: '1.2.1',
      workspace: { provider: 'docker', files: true, terminal: true },
      terminalScopes: ['demo0'],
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
      transformCallback: (fn) => {
        listeners.set(++listener, fn);
        return listener;
      },
      invoke: async (cmd, args) => {
        if (cmd === 'plugin:event|listen') {
          window.events[args.event] = listeners.get(args.handler);
          return args.handler;
        }
        if (cmd === 'terminal_view') {
          window.terminalToken = args.token;
          return;
        }
        if (cmd === 'export_logs') {
          window.exported = args.content;
          return true;
        }
        if (cmd === 'quit_confirmed') {
          window.quitConfirmed = true;
          return;
        }
        if (cmd === 'work_pending') {
          window.workPending = args.pending;
          return;
        }
        if (cmd === 'follow_logs') {
          window.liveLog = args.output;
          return new Promise((resolve) => (window.stopLog = resolve));
        }
        if (cmd === 'stop_follow') {
          window.liveLog = null;
          window.stopLog?.();
          return;
        }
        if (cmd === 'local_files') {
          const path = args.path || '/Downloads';
          return {
            path,
            parent: path === '/' ? null : '/',
            separator: '/',
            entries: ['Releases', 'atlas.yaml', 'debug.log', 'projects.zip'].map((name, i) => ({
              name,
              dir: !i,
              size: 128 * i,
              time: 1741123000,
              path: path + '/' + name,
            })),
          };
        }
        if (cmd === 'cancel_listing') {
          window.cancelTask?.();
          return;
        }
        if (cmd === 'plugin_catalog') return [];
        if (cmd === 'control') {
          if (args.op === 'snapshot')
            return {
              devices,
              recent,
              enabled: true,
              folders: [],
              version: '0.6.6',
              prefs: { autoReconnect: true, font: 16, typeface: 'Consolas' },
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
            uiAccess: d.ui_access || 'write',
          };
        }
        if (cmd === 'run_plugin') {
          if (args.request.plugin === 'tern.clam') return { headline: '引擎可用', ready: true };
          if (args.request.plugin === 'sample.overview')
            return { headline: '2 个在线会话', rows: [['在线比例', '100%']] };
          const d = args.request.docker;
          window.operations.push(d.op);
          if (d.op === 'stats')
            return { stats: [{ id: 'b'.repeat(64), cpu: '13%', memory: '85 MiB / 2 GiB' }] };
          if (d.op === 'details') return { details: 'healthy | bridge | /data → /app (ro)' };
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
          if (d.op === 'list' && window.fleet)
            return { summary: { headline: '容器测试' }, containers: window.fleet };
          if (d.op === 'logs' && window.fleet) {
            if (window.hold === d.id) await new Promise((resolve) => (window.releaseLog = resolve));
            return {
              logs: Array.from(
                { length: 100 + (window.extra || 0) },
                (_, i) => 'INFO container-' + Number.parseInt(d.id, 16) + ' line-' + i,
              ).join('\n'),
            };
          }
          if (d.op === 'list')
            return {
              summary: { headline: '2 个容器 · 1 个运行中', rows: [] },
              containers: ['api', 'worker'].map((name, i) => ({
                name,
                project: 'atlas',
                service: name,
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
              logs: '2026-12-16T03:04:10.326Z INFO example server listening\n2026-12-16T03:04:12.516Z DEBUG Pool · 8 active connections\n2026-12-16T03:04:12.935Z WARN Request took 851 ms\nERROR Upstream unavailable <retry>\n2026-12-16T03:04:14.175Z ERR Request timeout · /api/status\n2026-12-16T03:04:16.451Z INFO Request complete · 200 OK\n',
            };
          throw Error('已取消操作');
        }
        if (cmd === 'resource_terminal') {
          window.resourceTarget = args.target;
          setTimeout(() => args.output.onmessage(new TextEncoder().encode('container # ')), 20);
          return 'child-session';
        }
        if (cmd === 'open_session') {
          window.openings.push({ id: args.device, tmux: args.tmux });
          if (window.authFailure) {
            setTimeout(() => {
              args.output.onmessage(new TextEncoder().encode('Permission denied'));
              window.events['session-end']({
                payload: { id: 'session-' + args.device, code: 255 },
              });
            }, 80);
            return 'session-' + args.device;
          }
          window.output = args.output;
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
          setTimeout(() => {
            for (const cpu of [15, 23, 19, 38, 27, 54, 34, 20, 10, 25, 17, 12])
              args.channel.onmessage({ cpu, memory: 5, total: 16, disk: 42, capacity: 100 });
          }, 20);
        if (cmd === 'files') {
          const r = args.request;
          if (['upload', 'download'].includes(r.op)) {
            window.fileJobs.push(r);
            if (window.failOne) {
              window.failOne = false;
              throw Error('模拟传输失败');
            }
            if (window.holdTransfer) {
              args.progress.onmessage(64);
              await new Promise(
                (_, reject) => (window.cancelTask = () => reject(Error('已取消传输'))),
              );
            }
            return { size: 128 };
          }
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
          if (r.resource) {
            window.resourceFile = r;
            args.progress.onmessage({
              path: r.path,
              entries: [{ name: 'config.yaml', size: 30, time: 0, mode: '644', regular: true }],
            });
            return { path: r.path, count: 1, storage: 'layer', readonly: false };
          }
          window.filesCalled++;
          window.listPath = r.path;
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
  // Serve the bundle on one synthetic origin so the regex Worker has a same-origin script.
  await page.context().route('https://terntty.test/**', (route) => {
    const file = new URL(route.request().url()).pathname.slice(1);
    if (!/^[a-z0-9.-]+\.(js|html|css|png)$/.test(file)) return route.abort();
    return route.fulfill({ path: fileURLToPath(new URL('../dist/' + file, import.meta.url)) });
  });
  await page.goto('https://terntty.test/index.html');
  await page.locator('[data-act=connect]').first().waitFor();
  await page.click('[data-act=settings]');
  await page.selectOption('select[name=scale]', '125');
  await page.waitForFunction(() => document.documentElement.style.zoom === '1.25');
  assert.ok(
    await page.evaluate(
      () => document.querySelector('#status').getBoundingClientRect().bottom <= innerHeight + 2,
    ),
  );
  await page.selectOption('select[name=scale]', '100');
  await page.fill('#setting-search', '主题');
  assert.equal(await page.isVisible('[data-act=sec-appearance]'), true);
  assert.equal(await page.isVisible('[data-act=sec-commands]'), false);
  await page.fill('#setting-search', '');
  await page.click('#shortcuts');
  await page.fill('#modal input[name=p]', 'q');
  await page.click('#modal [type=submit]');
  await page.locator('[data-act=palette][title$="Shift Q"]').waitFor();
  await page.keyboard.press('Control+Shift+q');
  await page.locator('#command-query').waitFor();
  await page.keyboard.press('Escape');
  await page.click('#shortcuts');
  await page.fill('#modal input[name=p]', 'p');
  await page.click('#modal [type=submit]');
  await page.locator('[data-act=palette][title$="Shift P"]').waitFor();
  await page.click('#diagnostics');
  assert.doesNotMatch(await page.innerText('#modal pre'), /atlas|example|dev@/i);
  await page.keyboard.press('Escape');
  await page.selectOption('select[name=language]', 'en');
  await page.getByText('General', { exact: true }).waitFor();
  await page.selectOption('select[name=language]', 'zh-CN');
  await page.click('[data-act=home]');
  assert.equal(await page.isVisible('#plugin-rail'), false);
  assert.equal(await page.locator('[data-act=files],[data-tool]').count(), 0);
  assert.equal(await page.isVisible('#dock'), false);
  await page.click('[data-act=approvals]');
  await page.locator('#modal[open] [data-act=approve]').waitFor();
  assert.equal(await page.isVisible('#drawer'), false);
  await page.keyboard.press('Escape');
  await page.locator('#modal[open]').waitFor({ state: 'detached' });
  if (process.env.TERN_PREVIEW) {
    await page.click('[data-act=settings]');
    await snap('general');
    await page.click('[data-act=sec-appearance]');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.click('[data-scheme=system]');
    await page.click('[data-theme="tern.bamboo"]');
    await page.click('[data-theme="tern.nebula"]');
    assert.equal(await page.locator('[data-theme][aria-pressed=true]').count(), 2);
    await page.selectOption('[name=terminalTheme]', 'tern.lagoon');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.waitForSelector('html[data-mode=light]');
    assert.match(await page.innerText('#scheme-caption'), /竹青/);
    assert.equal(
      await page.evaluate(() => document.documentElement.style.getPropertyValue('--terminal')),
      '#101319',
    );
    await page.click('[data-theme="tern.paper"]');
    await page.evaluate(() => (document.querySelector('#home').scrollTop = 0));
    await page.waitForTimeout(200);
    await snap('scheme');
    await page.click('[data-act=home]');
    await page.setViewportSize({ width: 920, height: 600 });
    await snap('light-home');
    assert(
      await page.evaluate(
        () =>
          document.querySelector('#home').scrollWidth <=
          document.querySelector('#home').clientWidth,
      ),
    );
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForSelector('html[data-mode=dark]');
    await page.setViewportSize({ width: 1180, height: 660 });
    await page.click('[data-act=settings]');
    await page.click('[data-act=sec-appearance]');
    assert.match(await page.innerText('#scheme-caption'), /星云/);
    await page.click('[data-theme="tern.lagoon"]');
    await page.click('[data-scheme=dark]');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.selectOption('[name=terminalTheme]', 'match');
    await page.click('[data-act=home]');
    assert.equal(await page.locator('html').getAttribute('data-mode'), 'dark');
  }
  await snap('home');
  await page.locator('[data-act=connect]').first().click();
  const click = (sel) => page.locator(sel).first().click();
  await page.locator('#readings').getByText('12%').waitFor();
  assert.equal(await page.evaluate(() => window.filesCalled), 0);
  if (process.env.TERN_PREVIEW) {
    // Native frames have a transparent root. The toolbar must paint its own UI color.
    await page.evaluate(() => (document.documentElement.dataset.frame = 'windows'));
    const toolbarColor = async () => {
      const [toolbar, dock] = await page.evaluate(() =>
        ['#instruments', '#dock'].map(
          (id) => getComputedStyle(document.querySelector(id)).backgroundColor,
        ),
      );
      assert.equal(toolbar, dock);
      return toolbar;
    };
    const dark = await toolbarColor();
    await click('[data-act=settings]');
    await click('[data-act=sec-appearance]');
    await page.selectOption('[name=terminalTheme]', 'tern.lagoon');
    await click('[data-scheme=system]');
    await click('[data-act=tab]');
    await page.waitForSelector('html[data-mode=light] #instruments');
    assert.notEqual(await toolbarColor(), dark);
    assert.equal(
      await page.locator('.pane').evaluate((el) => getComputedStyle(el).backgroundColor),
      'rgb(16, 19, 25)',
    );
    await snap('light-toolbar');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForSelector('html[data-mode=dark]');
    assert.equal(await toolbarColor(), dark);
    await page.evaluate(() => delete document.documentElement.dataset.frame);
    await click('[data-act=settings]');
    await click('[data-act=sec-appearance]');
    await click('[data-scheme=dark]');
    await click('#match-terminal');
    await page.emulateMedia({ colorScheme: 'light' });
    await click('[data-act=home]');
    await click('[data-act=tab]');
  }
  await page.locator('[data-act=tab]').first().click({ button: 'right' });
  await click('[data-pin-tab]');
  await page.locator('[data-act=tab]').first().click({ button: 'right' });
  await page.getByText('取消固定', { exact: true }).click();
  await page.locator('[data-act=tab]').first().click({ button: 'right' });
  await click('[data-detach]');
  const mirror = await page.context().newPage();
  mirror.setDefaultTimeout(6000);
  await mirror.addInitScript(
    (token) => (window.terminalView = token),
    await page.evaluate(() => window.terminalToken),
  );
  await mirror.goto('https://terntty.test/mirror.html');
  await mirror
    .locator('footer')
    .getByText(/返回原标签/)
    .waitFor();
  await mirror.keyboard.type('z');
  await page.waitForFunction(() => window.inputs.includes('z'));
  if (process.env.TERN_PREVIEW) {
    await page.bringToFront();
    await click('[data-act=settings]');
    await click('[data-act=sec-appearance]');
    await click('[data-scheme=light]');
    await page.selectOption('[name=typeface]', 'Cascadia Mono');
    await page.fill('[name=font]', '20');
    await page.press('[name=font]', 'Tab');
    await page.selectOption('[name=lineHeight]', '1.5');
    await page.check('[name=bold]');
    await click('[data-act=tab]');
    await mirror.waitForFunction(
      () => getComputedStyle(document.body).backgroundColor === 'rgb(248, 250, 254)',
    );
    const checkFont = async (view, selector) => {
      const style = await view
        .locator(selector)
        .first()
        .evaluate((el) => {
          const s = getComputedStyle(el);
          return [s.fontFamily, s.fontSize, s.color];
        });
      assert.match(style[0], /Cascadia Mono/);
      assert.deepEqual(style.slice(1), ['20px', 'rgb(31, 45, 69)']);
    };
    for (const view of [page, mirror]) {
      await checkFont(view, '.xterm-rows');
      await view.locator('.xterm-rows').filter({ hasText: 'README.md' }).waitFor();
    }
    await snap('light-terminal');
    await mirror.close();
    await page.bringToFront();
    await page.locator('.xterm-rows').filter({ hasText: 'README.md' }).waitFor();
    await click('[data-act=complete]');
    await checkFont(page, '.suggestions code');
    for (let n = 0; n < 6; n++) await page.keyboard.press('ArrowDown');
    await snap('light-completion');
    assert(
      await page.locator('.matches').evaluate((el) => {
        const item = el.querySelector('[aria-selected=true]');
        // Fractional device scaling can round scrollTop to a subpixel.
        return (
          el.scrollTop > 0 &&
          item.offsetTop + item.offsetHeight <= el.scrollTop + el.clientHeight + 1
        );
      }),
    );
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+Shift+p');
    await checkFont(page, '#command-query');
    await page.keyboard.press('Escape');
    await click('[data-act=settings]');
    await click('[data-act=sec-appearance]');
    await click('[data-scheme=dark]');
    await page.selectOption('[name=typeface]', 'Consolas');
    await page.fill('[name=font]', '16');
    await page.press('[name=font]', 'Tab');
    await page.selectOption('[name=lineHeight]', '1.17');
    await page.uncheck('[name=bold]');
    await click('[data-act=home]');
    await click('[data-act=tab]');
  }
  if (!mirror.isClosed()) await mirror.close();
  await page.bringToFront();
  await click('#readings');
  await page.locator('.metric-card').waitFor();
  await snap('metrics');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+Shift+p');
  await page.locator('#command-query').waitFor();
  await snap('palette');
  await page.fill('#command-query', '专注模式');
  await page.press('#command-query', 'Enter');
  await page.locator('body.focused').waitFor();
  await page.keyboard.press('Control+Shift+p');
  await page.fill('#command-query', '专注模式');
  await page.press('#command-query', 'Enter');
  await page.locator('body.focused').waitFor({ state: 'detached' });
  assert.equal(await page.isVisible('#bar'), true);
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain', 'first\nsecond');
    document
      .querySelector('.xterm-helper-textarea')
      .dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      );
  });
  await page.getByText('生产环境 · 确认粘贴').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => window.inputs.join('').includes('second')), false);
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
  assert.equal(await page.locator('#readings .trend polyline').count(), 1);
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
  assert.equal(await page.locator('[data-container]').count(), 1);
  assert.equal(await page.isDisabled('[data-resource=terminal]'), true);
  await click('[data-resource=files]');
  await page.locator('.resource-bar').getByText(/只读/).waitFor();
  assert.equal(await page.isVisible('[data-act=fs-new]'), false);
  assert.equal(await page.evaluate(() => window.resourceFile.resource.id), 'b'.repeat(64));
  await click('.resource-bar button');
  await click('[data-pin]');
  await click('[data-level=warn]');
  await page.fill('#log-search', '851');
  await click('#docker-states [data-state=other]');
  await click('[data-container]');
  await page.locator('#docker-log').getByText('listening', { exact: false }).waitFor();
  assert.equal(await page.inputValue('#log-search'), '');
  const ops = await page.evaluate(() => window.operations.length);
  await click('[data-view]');
  assert.equal(await page.inputValue('#log-search'), '851');
  assert.equal(await page.locator('[data-level=warn]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => window.operations.length), ops);
  await page.fill('#log-search', '');
  await click('[data-level=all]');
  await click('#docker-states [data-state=all]');
  await snap('docker');
  await click('#docker-options');
  await click('#docker-resources');
  await page.locator('#containers').getByText(/13%/).waitFor();
  await click('#docker-options');
  await click('#container-details');
  await page
    .locator('#extra-details')
    .getByText(/healthy/)
    .waitFor();
  await click('#container-details');
  await click('#docker-compare');
  await page
    .locator('#docker-second pre')
    .getByText(/listening/)
    .waitFor();
  await snap('compare');
  await click('#docker-compare');
  await click('#log-find-options');
  await click('#log-wrap');
  assert.equal(await page.locator('#docker-log').evaluate((n) => n.style.whiteSpace), 'pre');
  await click('#log-clock');
  assert.equal(
    await page.locator('#docker-log').evaluate((n) => n.classList.contains('hide-time')),
    true,
  );
  await click('#log-clock');
  await click('#log-wrap');
  await click('#log-case');
  await page.fill('#log-search', 'ERR');
  await click('#log-export');
  assert.equal(await page.evaluate(() => window.exported.trim().split('\n').length), 2);
  await click('#log-save-query');
  assert.equal(await page.locator('#log-queries option').count(), 2);
  await click('#log-next');
  assert.match(await page.innerText('#log-position'), /2 \/ 2/);
  await click('#log-case');
  await click('#log-regex');
  await page.fill('#log-search', 'ERR(OR)?\\s+Request');
  await page.waitForFunction(() => document.querySelector('#log-position').innerText === '1 / 1');
  assert.match(await page.innerText('#docker-log'), /Request timeout/);
  await page.fill('#log-search', '[');
  await page
    .locator('#docker-status')
    .getByText(/正则无效/)
    .waitFor();
  await click('#log-regex');
  await page.fill('#log-search', '');
  await click('#log-find-options');
  assert(
    await page.evaluate(() => {
      const screen = document.querySelector('.xterm-screen').getBoundingClientRect();
      const box = document.querySelector('.console').getBoundingClientRect();
      return screen.bottom <= box.bottom + 1 && screen.right <= box.right + 1;
    }),
    'terminal cells must fit inside the pane with Docker open',
  );
  await click('[data-level=error]');
  assert.equal(await page.locator('#docker-log .log-error').count(), 2);
  await page.fill('#log-search', 'error');
  assert.equal(await page.innerText('#docker-log'), 'ERROR Upstream unavailable <retry>');
  assert.equal(await page.locator('#docker-log retry').count(), 0);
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
  await click('#docker-pick');
  await page.fill('#docker-filter', 'worker');
  assert.equal(await page.locator('[data-container]').count(), 1);
  await click('[data-container]');
  await click('[data-view]');
  assert.equal(await page.inputValue('#log-search'), 'error');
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
  await click('[data-act=fs-split]');
  await page.locator('.local-list .file').first().waitFor();
  const left = await page.locator('#remote-pane').boundingBox(),
    right = await page.locator('#local-pane').boundingBox();
  assert.ok(right.x >= left.x + left.width - 1);
  await snap('dual');
  await click('[data-act=move-dock]');
  await page.locator('#desk.right').waitFor();
  assert.ok(
    await page.evaluate(
      () =>
        document.querySelector('#local-pane').getBoundingClientRect().y >
        document.querySelector('#remote-pane').getBoundingClientRect().y,
    ),
  );
  await snap('files-right');
  await click('[data-act=move-dock]');
  await click('[data-act=fs-grid]');
  await snap('grid');
  await click('[data-act=fs-list]');
  await page.fill('#local-filter', 'yaml');
  assert.equal(await page.locator('.local-list .file').count(), 1);
  await page.fill('#local-filter', '');
  await click('[data-act=fs-split]');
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
  await page.evaluate(() => {
    window.delayFiles = false;
    window.finishFiles();
  });
  await page.locator('.action-menu').waitFor({ state: 'detached' });
  await click('#dock [data-act=files]');
  assert.equal(await page.isVisible('#drawer'), false);
  await click('#dock [data-act=files]');
  assert.equal(await page.evaluate(() => window.filesCalled), 2);
  assert.equal(await page.isVisible('#list-progress'), false);
  await page.locator('#remote-pane').getByText('README.md', { exact: true }).click();
  await page.locator('#doc-render h1').waitFor();
  assert.equal(await page.locator('#doc-render img,#doc-render script').count(), 0);
  await snap('markdown');
  await click('#doc-min');
  await page.getByText('config.yaml', { exact: true }).first().click();
  await page.locator('.doc-tabs button').first().waitFor();
  assert.equal(await page.locator('.doc-tabs button').count(), 2);
  await page.locator('.doc-tabs button').first().click();
  await page.locator('#doc-render h1').waitFor();
  await click('#doc-preview');
  await page.locator('.cm-content').waitFor();
  await click('#doc-close');
  await click('#doc-min');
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
  await page.locator('.doc-diff code').first().waitFor();
  await snap('diff');
  await click('#doc-min');
  await page.evaluate(() => window.events['quit-request']({}));
  await page.locator('#modal').getByText('返回文档').waitFor();
  assert.equal(await page.evaluate(() => !!window.quitConfirmed), false);
  await click('#modal [type=submit]');
  await click('#doc-close');
  await click('#modal [type=submit]');
  await page.locator('#document-window').waitFor({ state: 'detached' });
  await click('[data-act=home]');
  assert.equal(await page.isVisible('#plugin-rail'), false);
  assert.equal(await page.isVisible('#dock'), false);
  await click('[data-act=tab]');
  assert.equal(await page.isVisible('#drawer'), false);
  assert.equal(await page.evaluate(() => window.filesCalled), 3);
  await click('#dock [data-act=files]');
  await click('[data-act=fs-split]');
  await page.locator('#local-pane .file').first().waitFor();
  await page.fill('#local-path', '/pending');
  await click('[data-act=fs-download]');
  await page
    .getByText(/按回车确认路径/)
    .first()
    .waitFor();
  await page.fill('#local-path', '/Downloads');
  await page.fill('#path', '/pending');
  await click('[data-act=fs-send]');
  assert.equal(await page.evaluate(() => window.fileJobs.length), 0);
  await page.fill('#path', '/home/dev/workspace');
  await page.evaluate(() => (window.holdTransfer = true));
  await click('[data-act=fs-send]');
  await click('#status [data-act=transfers]');
  await page.locator('.job').getByText(/64 B/).waitFor();
  assert.equal(await page.evaluate(() => window.workPending), true);
  await page.evaluate(() => window.events['quit-request']({}));
  await page.locator('#modal').getByText('查看传输').waitFor();
  await page.keyboard.press('Escape');
  await click('.job button');
  await page.locator('.job').getByText('已取消').waitFor();
  await page.evaluate(() => (window.holdTransfer = false));
  await click('.job button');
  await page.locator('.job').getByText(/完成/).waitFor();
  await click('[data-hide]');
  await page.locator('#list-progress').waitFor({ state: 'hidden' });
  await click('#remote-pane .pick input');
  await page.fill('#file-filter', 'README');
  assert.match(await page.textContent('#send-remote'), /隐藏 1/);
  await page.fill('#file-filter', '');
  assert.equal(await page.locator('#remote-pane .pick input').first().isChecked(), true);
  await page.locator('#remote-pane .pick input').nth(1).click();
  await click('#send-remote');
  await click('#modal [type=submit]');
  await page.waitForFunction(() => window.fileJobs.length === 4);
  const transfers = await page.evaluate(() => window.fileJobs);
  assert.equal(transfers[0].path, '/home/dev/workspace/atlas.yaml');
  assert.equal(transfers[3].local, '/Downloads/Cargo.toml');
  await page
    .locator('#remote-pane .file')
    .filter({ hasText: 'README.md' })
    .dragTo(page.locator('#local-pane'));
  await page.waitForFunction(() => window.fileJobs.length === 5);
  assert.equal(await page.evaluate(() => window.fileJobs.at(-1).local), '/Downloads/README.md');
  await page.evaluate(() => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['sample'], 'upload.txt'));
    document
      .querySelector('#remote-pane')
      .dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  });
  await page.waitForFunction(() => window.fileJobs.at(-1)?.dropped);
  assert.equal(
    await page.evaluate(() => window.fileJobs.at(-1).path),
    '/home/dev/workspace/upload.txt',
  );
  await page.locator('#list-progress').waitFor({ state: 'hidden' });
  await page.evaluate(() => {
    window.failOne = true;
    const dataTransfer = new DataTransfer();
    for (let i = 0; i < 105; i++) dataTransfer.items.add(new File(['x'], 'many-' + i));
    document
      .querySelector('#remote-pane')
      .dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  });
  await click('#modal [type=submit]');
  await page
    .locator('.job button')
    .getByText('重试', { exact: true })
    .or(page.locator('.job button').filter({ hasText: '重试' }))
    .first()
    .waitFor();
  assert.equal(await page.locator('.job button').count(), 1);
  const beforeRetry = await page.evaluate(() => window.fileJobs.length);
  await click('.job button');
  await page.waitForFunction((n) => window.fileJobs.length === n + 1, beforeRetry);
  assert.equal(
    await page.evaluate(() => window.fileJobs.at(-1).name || window.fileJobs.at(-1).local),
    'many-0',
  );
  await click('[data-hide]');
  await page.locator('#list-progress').waitFor({ state: 'hidden' });
  await click('[data-act=fs-get-dir]');
  await click('#modal [type=submit]');
  await page.waitForFunction(() => window.fileJobs.at(-1)?.folder);
  await page.locator('#local-pane .file').first().waitFor();
  await page.evaluate(() => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['x'], 'README.md'));
    document
      .querySelector('#remote-pane')
      .dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  });
  await page.selectOption('[name=collision]', 'rename');
  await click('#modal [type=submit]');
  await page.waitForFunction(() => window.fileJobs.at(-1)?.path.endsWith('README (2).md'));
  await page.locator('#list-progress').waitFor({ state: 'hidden' });
  await click('[data-act=fs-shell]');
  await page.evaluate(() =>
    window.output.onmessage(new TextEncoder().encode('\x1b]7;file://atlas/opt/logs\x07')),
  );
  await page.waitForFunction(() => window.listPath === '/opt/logs');
  await click('#dock [data-act=dock-close]');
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
  await click('[data-resource=terminal]');
  await page.waitForFunction(() => window.resourceTarget?.parent === 'session-demo0');
  assert.equal(await page.evaluate(() => window.resourceTarget.id), 'b'.repeat(64));
  assert.match(await page.innerText('#instruments'), /Docker/);
  await click('[data-tab] [data-act=close-tab] >> nth=-1');
  await second.click('[data-container-op=restart]');
  await second.locator('#docker-summary').getByText('已取消操作').waitFor();
  assert.equal(await page.evaluate(() => window.operations.at(-1)), 'restart');
  await second.click('[data-container-op=stop]');
  await second.locator('#docker-summary').getByText('已取消操作').waitFor();
  await click('#docker-states [data-state=other]');
  await second.locator('[data-container]').first().click();
  await second.locator('[data-container-op=start]').waitFor();
  assert.equal(await second.inputValue('#log-search'), '');
  await page.evaluate(() => {
    window.fleet = Array.from({ length: 120 }, (_, i) => ({
      id: i.toString(16).padStart(64, '0'),
      name: 'service-' + i,
      image: 'example/api:stable',
      state: i % 3 === 0 ? 'exited' : 'running',
      status: 'demo',
      ports: '',
      created: 'today',
    }));
  });
  await click('#docker-refresh');
  await click('#docker-states [data-state=running]');
  await page.waitForFunction(() => document.querySelectorAll('[data-container]').length === 80);
  const service = (n) => '[data-container="' + n.toString(16).padStart(64, '0') + '"]';
  await click(service(1));
  await page.locator('#docker-log').getByText('container-1 line-99', { exact: false }).waitFor();
  await click('[data-pin]');
  const savedPosition = await page.evaluate(() => {
    document.querySelector('#docker-log').scrollTop = 75;
    window.hold = window.fleet[2].id;
    return document.querySelector('#docker-log').scrollTop;
  });
  assert.ok(savedPosition > 0);
  await click(service(2));
  await page.waitForFunction(() => !!window.releaseLog);
  await click(service(4));
  await click('[data-view]');
  await page.evaluate(() => window.releaseLog());
  await page.locator('#docker-refresh:enabled').waitFor();
  assert.match(await page.innerText('#docker-log'), /container-1 line-99/);
  assert.equal(await page.locator('#docker-log').evaluate((el) => el.scrollTop), savedPosition);
  await page.fill('#docker-filter', 'service-119');
  await page.press('#docker-filter', 'Enter');
  await page.locator('#docker-log').getByText('container-119 line-99', { exact: false }).waitFor();
  await page.fill('#docker-filter', '');
  for (const n of [5, 7, 8, 10, 11, 13, 14, 16]) await click(service(n));
  assert.equal(await page.locator('[data-view]').count(), 10);
  await click('[data-view]');
  assert.match(await page.innerText('#docker-log'), /container-1 line-99/);
  await snap('docker-many');
  await click('#log-follow');
  await page.waitForFunction(() => !!window.liveLog);
  await page.evaluate(() => {
    window.liveLog.onmessage(
      Array.from({ length: 100 }, (_, i) => 'INFO container-1 line-' + i).join('\n') + '\n',
    );
    document.querySelector('#docker-log').scrollTop = 10;
  });
  await page.locator('#log-new').waitFor();
  await page.evaluate(() =>
    window.liveLog.onmessage('INFO line-100\nINFO line-101\nINFO line-102\nINFO line-103\n'),
  );
  await page
    .locator('#log-new')
    .getByText(/新增 4 行/)
    .waitFor();
  await click('#log-new');
  assert.match(await page.innerText('#docker-log'), /line-103/);
  await click('#log-follow');
  await page.evaluate(() => {
    window.fleet = window.fleet.filter((c) => c.name !== 'service-1');
  });
  await click('#docker-refresh');
  await page.waitForFunction(() => document.querySelectorAll('[data-view]').length === 9);
  assert.equal(await page.locator('[data-view][aria-pressed=true]').count(), 1);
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
  await page.keyboard.press('Control+Shift+p');
  await page.fill('#command-query', '保存工作空间');
  await page.press('#command-query', 'Enter');
  await page.fill('#modal input[name=name]', 'QA');
  await click('#modal [type=submit]');
  await click('[data-act=home]');
  await click('[data-act=spaces]');
  await page.getByText('打开工作空间 · QA').click();
  await page.locator('#sessions').waitFor();
  assert.equal(await page.locator('[data-tab]').count(), 4);
  await click('[data-act=tab]');
  await page.evaluate(() =>
    window.events['session-end']({ payload: { id: 'session-demo', code: 255 } }),
  );
  await page.locator('.retry-state').first().waitFor();
  await click('[data-act=stop-retry]');
  assert.equal(await page.isVisible('.retry-state'), false);
  await click('[data-act=reconnect]');
  await page.locator('#readings').getByText('12%').waitFor();
  const atlasOpenCount = await page.evaluate(() => {
    window.authFailure = true;
    const count = window.openings.filter(({ id }) => id === 'demo').length;
    window.events['session-end']({ payload: { id: 'session-demo', code: 255 } });
    return count;
  });
  const authReason = page.locator('.reopen .reason').filter({ hasText: '已停止重试' });
  await authReason.waitFor();
  const failedPane = page.locator('.pane').filter({ has: authReason });
  assert.equal(await failedPane.locator('.retry-state').isHidden(), true);
  assert.equal(
    await page.evaluate(() => window.openings.filter(({ id }) => id === 'demo').length),
    atlasOpenCount + 1,
  );
  assert.deepEqual(errors, []);
  console.log('Workspace, Docker, SFTP, launch picker passed');
} finally {
  await browser.close();
}
