// Exercise the bundled frontend with synthetic IPC. Never connect to a real device.
import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 960, height: 700 } });
  page.setDefaultTimeout(4500);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.addInitScript(
    ({ pack, files }) => {
      let tools = [],
        seq = 0;
      const sample = {
        headline: '需核实的信号 · 1',
        at: 1760000000,
        alerts: [
          {
            title: '多次失败后登录成功',
            ip: '192.0.2.1',
            detail: '192.0.2.1 · 7 次',
            source: 'SSH',
            at: 1760000000,
            priority: 2,
          },
        ],
        rows: [['Windows', '未读取']],
        notes: ['<b>原样显示</b>'],
      };
      const callbacks = [];
      window.__TAURI_INTERNALS__ = {
        metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
        transformCallback: (callback) => callbacks.push(callback) - 1,
        invoke: async (cmd, args) => {
          if (cmd === 'plugin:event|listen' && args.event === 'plugin-alerts') {
            window.sendAlerts = (revision) =>
              callbacks[args.handler]({
                payload: {
                  plugin: 'tern.logs',
                  revision,
                  scope: 'local',
                  id: null,
                  alerts: [{ ...sample.alerts[0], title: '独立窗口提醒', ip: '192.0.2.2' }],
                },
              });
            return 1;
          }
          if (cmd === 'check_update')
            return { version: '0.7.1', signed: true, install: true, notes: '<b>New</b>' };
          if (cmd === 'download_update') return '';
          if (cmd === 'install_update') throw Error('unexpected install');
          if (cmd === 'startup') return args.enabled ?? false;
          if (cmd === 'backup_lock') {
            window.unlockDone?.({ session: 'stale', ttl: 300 });
            return;
          }
          if (cmd === 'backup_unlock' && window.simulateLock) {
            window.simulateLock = false;
            args.progress.onmessage('lock-screen');
            return new Promise((resolve) => (window.unlockDone = resolve));
          }
          if (cmd === 'backup_unlock') return { session: 'synthetic', ttl: 300 };
          if (cmd === 'backup_action') {
            const r = args.request;
            if (r.session !== 'synthetic') throw Error('missing session');
            if (r.op === 'save') return { public: 'demo/test', challenge: 'a' };
            if (r.op === 'publish') {
              if (r.confirm !== 'demo/test') throw Error('输入不匹配');
              return { size: 400 };
            }
            if (r.op === 'open')
              return {
                summary: { devices: 2, groups: 1, commands: 0, created: 1750000000 },
                added: 1,
                plugins: 0,
                conflicts: [
                  {
                    key: 'd:test',
                    name: 'Demo',
                    local: { host: 'old.test' },
                    incoming: { host: 'new.test' },
                  },
                ],
              };
            if (r.op === 'merge') {
              if (!r.choices['d:test']) throw Error('错选');
              return { added: 1, updated: 1 };
            }
          }
          if (cmd === 'control') {
            if (args.op === 'snapshot')
              return {
                devices: [
                  {
                    id: 'test',
                    host: 'example.test',
                    name: 'Linux',
                    group: '',
                    auth: 'config',
                    access: 'read',
                  },
                ],
                tools,
                folders: [],
                version: '0.6.6',
                queue: [],
                prefs: {},
              };
            if (args.op === 'queue') return [];
          }
          if (cmd === 'plugin_catalog')
            return args.repo
              ? window.newDocker
                ? files
                    .filter((f) => f.includes('tern.docker'))
                    .map((f) => f.replace('1.2.1', '1.2.2'))
                : []
              : files;
          if (cmd === 'plugin_info')
            return {
              ...JSON.parse(JSON.parse(args.text).payload).manifest,
              official: true,
              fingerprint: 'verified',
            };
          if (cmd === 'plugin_manage') {
            const { op, id, text, scopes, mcpScopes } = args.changeSet;
            const item = tools.find((t) => t.id === id);
            const p = text ? JSON.parse(JSON.parse(text).payload).manifest : item;
            tools = tools.filter((t) => t.id !== id);
            if (op !== 'remove')
              tools.push({
                ...p,
                revision: String(++seq),
                enabled: op !== 'disable' && scopes.length > 0,
                scopes,
                mcpScopes,
                official: true,
                fingerprint: 'verified',
              });
            return tools;
          }
          if (cmd === 'open_plugin_window') {
            window.opened = args;
            return;
          }
          if (cmd === 'run_plugin') return sample;
          if (cmd === 'import_pack') return pack;
          return null;
        },
      };
    },
    {
      pack: readFileSync('extensions/sakura.json', 'utf8'),
      files: [
        'logs.tern',
        'clam.tern',
        'overview.tern',
        'docker.tern',
        'sakura.json',
        'utc.json',
      ].map((n) => readFileSync('extensions/' + n, 'utf8')),
    },
  );
  await page.goto(new URL('../dist/index.html', import.meta.url).href);
  const click = (sel) => page.locator(sel).first().click();
  const snap = async (name) => {
    if (process.env.TERN_PREVIEW)
      await page.screenshot({ path: process.env.TERN_PREVIEW + '/' + name + '.png' });
  };
  try {
    await click('[data-act=settings]');
    assert.equal(await page.isVisible('#plugin-rail'), false);
    await click('[data-act=sec-extensions]');
    await page.locator('[data-install="tern.logs"]').waitFor();
    await snap('discover');
    await click('[data-install="tern.logs"]');
    assert.equal(await page.locator('#modal input:checked').count(), 0);
    await click('#modal [value="local"]');
    await snap('authorize');
    await click('#modal [type=submit]');
    await click('[data-tool="tern.logs"]');
    await click('#tool-run');
    await page.locator('#tool-panel .tool-event').first().waitFor();
    assert.match(await page.innerText('#tool-panel'), /多次失败后登录成功/);
    assert.match(await page.innerText('#tool-panel'), /未读取/);
    assert.match(await page.innerText('#tool-panel'), /<b>原样显示<\/b>/);
    await click('#tool-run');
    assert.equal(await page.innerText('[data-tool="tern.logs"] b'), '1');
    await snap('result');
    await click('#tool-read');
    assert.equal(await page.locator('[data-tool="tern.logs"] b').count(), 0);
    await click('#detach-tool');
    assert.equal(await page.evaluate(() => window.opened.plugin), 'tern.logs');
    assert.equal(await page.isVisible('#drawer'), false);
    await page.evaluate(() => window.sendAlerts('stale'));
    assert.equal(await page.locator('[data-tool="tern.logs"] b').count(), 0);
    await page.evaluate(() => window.sendAlerts(window.opened.revision));
    assert.equal(await page.innerText('[data-tool="tern.logs"] b'), '1');
    await click('[data-act=plugins]');
    await click('[data-page=discover]');
    assert.equal(await page.locator('[data-install="tern.logs"]').count(), 0);
    await click('[data-install="sample.overview"]');
    await click('#modal [type=submit]');
    await page.locator('[data-tool="sample.overview"]').click({ button: 'right' });
    await click('[data-detach]');
    assert.equal(await page.evaluate(() => window.opened.plugin), 'sample.overview');
    await click('[data-more="sample.overview"]');
    assert.equal(await page.locator('[data-permissions="sample.overview"]').count(), 0);
    await snap('plugin-menu');
    await page.keyboard.press('Escape');
    await click('[data-more="tern.logs"]');
    await click('[data-use="tern.logs"]');
    assert.equal(await page.locator('[data-tool="tern.logs"]').count(), 0);
    await click('[data-more="tern.logs"]');
    await click('[data-remove="tern.logs"]');
    await click('#modal [type=submit]');
    await click('[data-page=discover]');
    await click('[data-install="tern.docker"]');
    assert.equal(await page.isDisabled('[name=mcpScope]'), true);
    await click('#modal [name=scope]');
    assert.equal(await page.isChecked('[name=mcpScope]'), false);
    await click('[name=mcpScope]');
    await snap('mcp-permission');
    await click('#modal [type=submit]');
    await page.evaluate(() => (window.newDocker = true));
    await click('#plugin-refresh');
    await click('[data-update="tern.docker"]');
    assert.match(await page.innerText('#modal'), /1\.2\.2/);
    assert.equal(await page.isChecked('#modal [name=scope]'), false);
    await click('#modal [data-act=cancel]');
    await click('[data-more="tern.docker"]');
    await click('[data-permissions="tern.docker"]');
    assert.equal(await page.isChecked('[name=mcpScope]'), true);
    await click('#modal [name=scope]');
    assert.equal(await page.isChecked('[name=mcpScope]'), false);
    await click('#modal [type=submit]');
    await click('[data-page=discover]');
    await click('[data-install="tern.clam"]');
    assert.equal(await page.locator('#modal [value="local"]').count(), 0);
    await click('#modal [value=test]');
    await click('#modal [type=submit]');
    await click('[data-open="tern.clam"]');
    assert.match(await page.innerText('#tool-panel'), /暂无可用目标/);
    await click('[data-act=plugins]');
    await click('[data-act=sec-appearance]');
    assert.equal(await page.locator('[data-theme]').count(), 6);
    await page.locator('[data-theme]').nth(4).click();
    assert.equal(await page.locator('html').getAttribute('data-mode'), 'light');
    await snap('appearance');
    await click('#import-theme');
    await click('#modal [type=submit]');
    await page.locator('[data-theme]').nth(6).waitFor();
    await click('[data-act=sec-extensions]');
    await click('[data-use="tern.clock"]');
    await page.locator('#widgets').waitFor();
    await snap('extensions');
    await click('[data-more="community.sakura"]');
    await click('[data-remove="community.sakura"]');
    await click('#modal [type=submit]');
    await click('[data-act=sec-appearance]');
    assert.equal(await page.locator('[data-theme]').count(), 6);
    assert.equal(
      await page.locator('[data-theme][aria-pressed=true]').getAttribute('data-theme'),
      'tern.lagoon',
    );
    await click('[data-act=sec-general]');
    assert.equal(await page.isChecked('[name=autoFiles]'), false);
    await click('#update-check');
    await click('#update-view');
    assert.equal(await page.locator('#modal b').count(), 0);
    await click('#modal .actions [data-act=cancel]');
    assert.equal(await page.isVisible('#update-hint'), false);
    await click('#update-view');
    await click('#modal [type=submit]');
    await click('#update-hint');
    assert.match(await page.innerText('#modal'), /断开/);
    await click('#modal [data-act=cancel]');
    await click('#guide');
    await snap('guide');
    await click('#modal [value=restore]');
    await click('#modal [type=submit]');
    assert.equal(await page.locator('#backup-form').count(), 0);
    await page.evaluate(() => (window.simulateLock = true));
    await click('#unlock');
    assert.match(await page.innerText('.backup-lock'), /Win \+ L/);
    await click('#unlock');
    assert.equal(await page.locator('#backup-form').count(), 0);
    await click('#unlock');
    await page.locator('#backup-form').waitFor();
    await snap('backup');
    await page.selectOption('[name=provider]', 'github');
    await page.fill('[name=password]', 'test-password');
    await page.fill('[name=repeat]', 'test-password');
    await click('#backup-form [type=submit]');
    await page.fill('#modal [name=repo]', 'demo/other');
    await click('#modal [type=submit]');
    await page.locator('#modal .form-error').waitFor();
    await page.fill('#modal [name=repo]', 'demo/test');
    await click('#modal [type=submit]');
    await click('[data-mode="2"]');
    await snap('schedule');
    await click('[data-mode="1"]');
    await page.selectOption('[name=provider]', 'local');
    await page.fill('[name=password]', 'test-password');
    await click('#backup-form [type=submit]');
    await click('[data-all=backup]');
    await snap('merge');
    await click('#modal [type=submit]');
    await page.locator('#unlock').waitFor();
    await click('#unlock');
    await click('[data-act=sec-general]');
    await click('[data-act=sec-backup]');
    await page.locator('#unlock').waitFor();
    assert.deepEqual(errors, []);
    console.log('Bundled UI passed');
  } catch (error) {
    console.error(errors, await page.locator('#toast').textContent());
    throw error;
  }
} finally {
  await browser.close();
}
