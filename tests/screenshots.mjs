// Render the bundled UI with synthetic IPC. Never read the desktop database or open an SSH connection.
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
  const folder = new URL('../docs/images/', import.meta.url);
  mkdirSync(folder, { recursive: true });
  const snap = async (name) => {
    await page.mouse.move(4, 4);
    await page.screenshot({ path: 'docs/images/' + name + '.png', animations: 'disabled' });
  };
  await page.addInitScript(() => {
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
        access: 'off',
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
              version: '0.6.0',
              prefs: { font: 16, typeface: 'Consolas' },
              tools: [],
              queue,
            };
          if (args.op === 'queue') return queue;
          if (args.op === 'remember') return recent;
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
          return 'offline-demo';
        }
        if (cmd === 'monitor' && args.enabled)
          setTimeout(
            () =>
              args.channel.onmessage({ cpu: 12, memory: 5, total: 16, disk: 42, capacity: 100 }),
            20,
          );
        if (cmd === 'files') {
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
  await page.locator('[data-entry]').first().waitFor();
  await page.locator('#readings').getByText('12%').waitFor();
  await snap('workspace');
  await page.locator('[data-act=approvals]').click();
  await page.locator('[data-act=approve]').waitFor();
  await snap('approval');
} finally {
  await browser.close();
}
