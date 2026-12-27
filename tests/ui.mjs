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
        seq = 0,
        backupSeq = 0,
        preview = null,
        devices = [
          {
            id: 'test',
            host: 'example.test',
            name: 'Linux',
            group: '',
            auth: 'config',
            access: 'read',
            ui_access: 'write',
            mode: 'ask',
            root: '',
            allow: [],
          },
        ];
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
      const listeners = new Map();
      const mock = (window.mock = {
        prefs: { approvalTtl: 45, autoUpdate: false },
        queue: [],
        folders: [],
        opens: [],
        closed: [],
        responses: [],
        backupCalls: [],
        credentialCalls: [],
        attention: 0,
        notices: [],
        marker: '已保留的重启错误 <b>marker</b>',
        windowVisible: false,
      });
      window.emit = (name, payload) => {
        for (const handler of listeners.get(name) || []) callbacks[handler]({ payload });
      };
      window.Notification = class {
        static permission = 'default';
        static async requestPermission() {
          mock.permissionRequests = (mock.permissionRequests || 0) + 1;
          return (this.permission = mock.notificationResult || 'denied');
        }
        constructor(title, options) {
          if (mock.notificationThrows) throw Error('system notifications unavailable');
          mock.notices.push(this);
          this.title = title;
          this.body = options.body;
        }
        close() { this.closed = true; }
      };
      window.configReads = 0;
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (text) => {
            if (mock.clipboardDenied) throw new DOMException('forbidden synthetic secret', 'NotAllowedError');
            window.copied = text;
          },
        },
      });
      window.__TAURI_INTERNALS__ = {
        metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
        transformCallback: (callback) => callbacks.push(callback) - 1,
        invoke: async (cmd, args) => {
          if (cmd === 'plugin:event|listen') {
            if (!listeners.has(args.event)) listeners.set(args.event, []);
            listeners.get(args.event).push(args.handler);
            if (args.event === 'plugin-alerts') window.sendAlerts = (revision) =>
              window.emit('plugin-alerts', {
                  plugin: 'tern.logs',
                  revision,
                  scope: 'local',
                  id: null,
                  alerts: [{ ...sample.alerts[0], title: '独立窗口提醒', ip: '192.0.2.2' }],
              });
            return args.handler;
          }
          if (cmd === 'plugin:window|is_visible') return mock.windowVisible;
          if (cmd === 'plugin:window|request_user_attention') mock.attention++;
          if (cmd === 'open_session') {
            const id = 'session-' + (mock.opens.length + 1);
            const behavior = mock.sshReplies?.shift() || {};
            mock.opens.push({ id, device: args.device, tmux: args.tmux });
            if (behavior.hold) await new Promise((resolve) => (mock.finishOpen = resolve));
            if (behavior.early != null) window.emit('session-end', { id, code: behavior.early });
            if (behavior.error) throw Error(behavior.error);
            if (!behavior.early) setTimeout(() => {
              args.output.onmessage([...new TextEncoder().encode('demo@fake:~$ ')]);
            }, 0);
            return id;
          }
          if (cmd === 'close_session') mock.closed.push(args.id);
          if (cmd === 'resize' && mock.resizeFails) throw Error('模拟尺寸同步失败');
          if (cmd === 'check_update') {
            if (!window.enableUpdateMock) return null;
            return { version: mock.releaseVersion || '0.7.1', current: '0.6.6', signed: true, install: true, notes: '<b>New</b>' };
          }
          if (cmd === 'update_status') {
            const marker = mock.marker;
            mock.marker = null;
            return { current: '0.6.6', restart_required: false, installed_version: null, relaunch_error: marker };
          }
          if (cmd === 'apply_update') {
            mock.updateApplies = (mock.updateApplies || 0) + 1;
            args.progress?.onmessage?.({ phase: 'downloading', downloaded: 512, total: 1024 });
            await new Promise((resolve, reject) => {
              mock.updateProgress = (phase) => args.progress.onmessage({ phase, downloaded: 1024, total: 1024 });
              mock.finishUpdate = resolve;
              mock.failUpdate = reject;
            });
            return { installed: true, restart_required: true, version: args.version, path: '' };
          }
          if (cmd === 'releases_page') mock.releasesOpened = (mock.releasesOpened || 0) + 1;
          if (cmd === 'restart_for_update') {
            window.restartedVersion = args.version;
            return;
          }
          if (cmd === 'startup') return args.enabled ?? false;
          if (cmd === 'backup_lock') {
            preview = null;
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
            mock.backupCalls.push({ op: r.op, mode: r.mode, challenge: r.challenge, confirm: r.confirm });
            if (r.session !== 'synthetic') throw Error('missing session');
            if (r.op === 'save') return { public: 'demo/test', challenge: 'a' };
            if (r.op === 'publish') {
              if (r.confirm !== 'demo/test') throw Error('输入不匹配');
              return { size: 400 };
            }
            if (r.op === 'open') {
              preview = { challenge: 'preview-' + ++backupSeq, mode: r.mode };
              const replace = r.mode === 'replace';
              return {
                challenge: preview.challenge,
                mode: mock.legacyReplace || !replace ? undefined : r.mode,
                summary: { devices: 3, groups: 1, plugins: 2, commands: 0, created: 1750000000 },
                localCounts: { devices: devices.length, groups: 0, plugins: 0 },
                added: 1,
                plugins: 0,
                conflicts: replace ? [] : [
                  {
                    key: 'd:test',
                    name: 'Demo',
                    local: { host: 'old.test', environment: 'dev', timeout: 12, ui_access: 'read' },
                    incoming: { host: 'new.test', environment: 'prod', timeout: 18, ui_access: 'write' },
                  },
                  { key: 'p:approvalTtl', name: 'approvalTtl', local: 120, incoming: 90 },
                ],
              };
            }
            if (r.op === 'cancel') {
              preview = null;
              return null;
            }
            if (r.op === 'merge') {
              if (!preview || r.challenge !== preview.challenge || r.mode !== preview.mode)
                throw Error('预览已过期');
              preview = null;
              if (mock.expirePreview) {
                mock.expirePreview = false;
                throw Error('预览已过期');
              }
              if (r.mode === 'replace') {
                if (r.confirm !== 'REPLACE' || r.choices) throw Error('无效全量还原确认');
                const base = devices[0];
                mock.folders = [{ id: 'restored', name: '恢复组', parent: '' }];
                devices = [
                  { ...base, id: 'missing', auth: 'password', saved: false, user: 'ops', port: 22, name: '待补 A', group: 'restored', environment: 'test' },
                  { ...base, id: 'broken', auth: 'key', saved: true, user: 'ops', port: 2222, name: '待补 B', group: 'restored', environment: 'prod' },
                  { ...base, id: 'later', auth: 'config', saved: true, name: '待补 C', group: 'restored' },
                ];
                return {
                  added: 3, updated: 0, mode: 'replace', snapshotName: 'restore.sqlite', warnings: [],
                  needCredentials: devices.map(({ id, name, host }) => ({
                    id, name, host, reason: id === 'missing' ? 'missing' : 'decryptFailed',
                  })),
                };
              }
              if (!r.choices['d:test']) throw Error('错选');
              return { added: 1, updated: 1 };
            }
          }
          if (cmd === 'control') {
            if (args.op === 'config') {
              window.configReads++;
              if (window.delayToken) await new Promise((resolve) => (window.finishToken = resolve));
              return { mcpServers: { terntty: { env: { SSH_AS_TOKEN: 'synthetic-token-only' } } } };
            }
            if (args.op === 'save') {
              const saved = args.data.device;
              devices = devices.map((d) => (d.id === saved.id ? saved : d));
              window.lastSavedDevice = saved;
              return saved;
            }
            if (args.op === 'save_credential') {
              const { id, device, password } = args.data;
              const latest = devices.find((d) => d.id === id);
              if (JSON.stringify(device) !== JSON.stringify(latest) || !password) throw Error('目标已变化');
              mock.credentialCalls.push(id);
              if (mock.credentialFailure) throw Error('敏感模拟信息 ' + password);
              latest.saved = true;
              return latest;
            }
            if (args.op === 'prefs') {
              if (mock.rejectPrefs) throw Error('模拟偏好保存失败');
              mock.prefs = { ...args.data };
            }
            if (args.op === 'remember') return [{ id: args.data.id, at: Math.floor(Date.now() / 1000) }];
            if (args.op === 'audit') return [{ ts: 1750000000, device: 'Demo', action: 'inspect', result: 'ok' }];
            if (args.op === 'show_approvals') {
              mock.openApprovals = args.data.id;
              window.emit('open-approvals', { id: args.data.id });
            }
            if (args.op === 'respond') {
              const { id, approve } = args.data;
              mock.responses.push({ id, approve });
              mock.queue = mock.queue.filter((item) => item.id !== id);
            }
            if (args.op === 'save_group' || args.op === 'remove_group') {
              mock.groupWrites = (mock.groupWrites || 0) + 1;
              throw Error('无效设备组');
            }
            if (args.op === 'snapshot')
              return {
                enabled: true,
                endpoint: 'http://127.0.0.1:17842/mcp',
                devices,
                tools,
                folders: mock.folders,
                version: '0.6.6',
                queue: mock.queue,
                prefs: { ...mock.prefs },
                platform: mock.platform || 'linux',
              };
            if (args.op === 'queue') return mock.queue;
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
            const { op, id, text, scopes, mcpScopes, terminalScopes } = args.changeSet;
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
                terminalScopes: terminalScopes || [],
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
  await page.clock.install();
  await page.goto(new URL('../dist/index.html', import.meta.url).href);
  const click = (sel) => page.locator(sel).first().click();
  const snap = async (name) => {
    if (process.env.TERN_PREVIEW)
      await page.screenshot({ path: process.env.TERN_PREVIEW + '/' + name + '.png' });
  };
  const toastContains = (text) => page.waitForFunction((text) =>
    !document.getElementById('toast').hidden && document.getElementById('toast').textContent.includes(text), text,
  );
  const setQueue = (items) => page.evaluate((items) => {
    window.mock.queue = items.map(({ ttl, ...item }) => ({
      order: 1, expires: Math.floor(Date.now() / 1000) + ttl,
      host: '<img src=x onerror=alert(1)>', device: '<b>合成设备</b>',
      access: 'all', mode: 'ask', summary: 'private command <i>',
      reason: '需要确认', action: { kind: 'write', path: '/tmp/<x>', content: 'private content <em>' },
      ...item,
    }));
    window.emit('queue-updated');
  }, items);
  const waitReady = () => page.locator('#tabs .on [data-act=tab] .dot.live').waitFor();
  const endLastSession = (code = 255) => page.evaluate((code) => {
    window.emit('session-end', { id: window.mock.opens.at(-1).id, code });
  }, code);
  const activePane = '#sessions .tab:not([hidden]) .pane';
  try {
    await click('[data-act=settings]');
    assert.equal(await page.isVisible('#plugin-rail'), false);
    assert.equal(await page.locator('#modal[open]').count(), 0);
    await page.evaluate(() => {
      window.mock.windowVisible = true;
      window.dispatchEvent(new Event('focus'));
    });
    await page.locator('#modal[open] h2', { hasText: '自动重启未能完成' }).waitFor();
    assert.match(await page.innerText('#modal'), /<b>marker<\/b>/);
    assert.equal(await page.locator('#modal b').count(), 0);
    await click('#modal [type=submit]');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.clock.runFor(100);
    assert.equal(await page.locator('#modal[open]').count(), 0);
    await page.fill('#setting-search', '秘钥');
    await page.press('#setting-search', 'Enter');
    await page.locator('#mcp-token').waitFor();
    assert.equal(await page.inputValue('#mcp-token'), '');
    assert.equal(await page.evaluate(() => window.configReads), 0);
    await snap('mcp-access');
    await click('[data-act=copy-token]');
    await page.waitForFunction(() => window.copied === 'synthetic-token-only');
    assert.equal(await page.inputValue('#mcp-token'), '');
    assert.doesNotMatch(await page.innerText('body'), /synthetic-token-only/);
    await click('[data-act=reveal-token]');
    assert.equal(await page.inputValue('#mcp-token'), 'synthetic-token-only');
    await click('[data-act=reveal-token]');
    assert.equal(await page.inputValue('#mcp-token'), '');
    await click('[data-act=reveal-token]');
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    assert.equal(await page.inputValue('#mcp-token'), '');
    await click('[data-act=reveal-token]');
    await page.clock.fastForward(20000);
    await page.waitForFunction(() => document.querySelector('#mcp-token').value === '', null, {
      timeout: 4500,
    });
    await page.evaluate(() => (window.delayToken = true));
    await click('[data-act=reveal-token]');
    await page.waitForFunction(() => !!window.finishToken);
    await page.evaluate(() => {
      window.dispatchEvent(new Event('blur'));
      window.finishToken();
      window.delayToken = false;
    });
    assert.equal(await page.inputValue('#mcp-token'), '');
    await click('[data-act=copy-stdio]');
    await page.waitForFunction(() => window.copied.startsWith('{'));
    assert.equal(
      await page.evaluate(() => JSON.parse(window.copied).mcpServers.terntty.env.SSH_AS_TOKEN),
      'synthetic-token-only',
    );
    await page.evaluate(() => { window.mock.clipboardDenied = true; });
    await click('[data-act=copy-token]');
    await toastContains('无法访问剪贴板');
    assert.equal(await page.inputValue('#mcp-token'), '');
    await click('[data-act=copy-http]');
    await toastContains('无法访问剪贴板');
    await click('[data-act=sec-audit]');
    await click('[data-act=export-log]');
    await toastContains('无法访问剪贴板');
    await click('[data-act=sec-general]');
    await click('#diagnostics');
    await click('#modal [type=submit]');
    await toastContains('无法访问剪贴板');
    assert.equal(await page.isVisible('#modal'), true);
    await click('#modal [data-act=cancel]');
    await page.evaluate(() => {
      window.mock.clipboardDenied = false;
      const reason = new Error('不得显示的模拟表单内容');
      for (const item of [reason, reason, '不可显示的配置']) {
        window.dispatchEvent(new PromiseRejectionEvent('unhandledrejection', {
          promise: Promise.resolve(), reason: item, cancelable: true,
        }));
      }
    });
    await toastContains('操作意外失败');
    await click('[data-act=notices]');
    assert.equal(await page.locator('#modal p', { hasText: '操作意外失败' }).count(), 1);
    assert.doesNotMatch(await page.innerText('#modal'), /不得显示|不可显示|forbidden synthetic secret/);
    await click('#modal [data-act=cancel]');
    await click('[data-act=sec-connect]');
    await click('[data-act=reveal-token]');
    await click('[data-act=rotate]');
    assert.equal(await page.inputValue('#mcp-token'), '');
    await click('#modal [data-act=cancel]');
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
    // Verify decoupled Page Manual Permissions vs MCP Agent Permissions
    await click('[data-act=home]');
    await click('[data-act=devices]');
    await page.locator('[data-id="test"] [data-act=policy]').click({ force: true });
    assert.match(await page.innerText('#modal'), /页面手动权限/);
    assert.match(await page.innerText('#modal'), /MCP 智能体权限/);
    assert.equal(await page.locator('#modal [name=ui_docker_control]').count(), 0);
    assert.equal(await page.isChecked('#modal [name=ui_access][value=write]'), true);
    assert.equal(await page.isChecked('#modal [name=access][value=read]'), true);
    await page.locator('#modal label:has([name=ui_access][value=all])').click();
    await page.locator('#modal label:has([name=access][value=off])').click();
    await click('#modal [type=submit]');
    const savedDev = await page.evaluate(() => window.lastSavedDevice);
    assert.equal(savedDev.ui_access, 'all');
    assert.equal(savedDev.access, 'off');
    assert.equal('ui_docker_control' in savedDev, false);
    await click('[data-act=settings]');
    await click('[data-act=sec-extensions]');
    await click('[data-use="tern.docker"]');
    await click('#modal [name=scope]');
    assert.equal(await page.isDisabled('#modal [name=terminalScope]'), false);
    assert.equal(await page.isDisabled('#modal [name=mcpScope]'), true);
    await click('#modal [data-act=cancel]');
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
    const ttl = '[name=approvalTtl]';
    assert.equal(await page.inputValue(ttl), '45');
    await page.selectOption(ttl, '120');
    await page.waitForFunction(() => window.mock.prefs.approvalTtl === 120);
    assert.match(await page.innerText('#approval-ttl-help'), /120 秒/);
    await page.evaluate(() => { window.mock.rejectPrefs = true; });
    await page.selectOption(ttl, '240');
    await toastContains('模拟偏好保存失败');
    assert.equal(await page.inputValue(ttl), '120');
    assert.match(await page.innerText('#approval-ttl-help'), /120 秒/);
    await page.evaluate(() => {
      window.mock.rejectPrefs = false;
      window.mock.attention = 0;
    });
    await click('#approval-notifications');
    await toastContains('系统通知不可用');
    assert.equal(await page.evaluate(() => window.mock.permissionRequests), 1);
    await setQueue([{ id: 'production', ttl: 17, environment: 'prod', risk: 'overwrite' }]);
    await page.waitForFunction(() => window.mock.attention === 1);
    assert.equal(await page.evaluate(() => window.mock.notices.length), 0);
    await click('[data-act=approvals]');
    const production = '#modal .approval[data-id=production]';
    await page.locator(production).waitFor();
    assert.equal(await page.innerText(production + ' .env'), '生产');
    assert.match(await page.innerText(production), /生产环境.*核对设备|核对设备、操作与影响/);
    assert.match(await page.innerText(production), /覆盖文件/);
    assert.equal(await page.locator(production + ' :is(img,b,i,em:not(.env))').count(), 0);
    assert.equal(await page.locator(production + ' .approval-prod-button').count(), 1);
    const countdown = page.locator(production + ' [data-expiry]');
    const initialTime = await countdown.innerText();
    const expires = await countdown.evaluate((el) => {
      el.dataset.smooth = 'true';
      return Number(el.dataset.expiry);
    });
    await page.clock.runFor(1100);
    assert.notEqual(await countdown.innerText(), initialTime);
    await page.clock.setSystemTime(new Date((expires - 15) * 1000));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    assert.equal(await page.innerText(production + ' [data-expiry].danger[data-smooth]'), '15 秒');
    await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, value: true }));
    await page.clock.setSystemTime(new Date(await page.evaluate(() => Date.now() + 20000)));
    await page.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    assert.equal(await page.innerText(production + ' [data-expiry]'), '已超时');
    assert.equal(await page.isDisabled(production + ' [data-act=reject]'), true);
    assert.equal(await page.isDisabled(production + ' [data-act=approve]'), true);
    await page.locator(production + ' [data-act=approve]').dispatchEvent('click');
    assert.equal(await page.evaluate(() => window.mock.responses.length), 0);
    await click('#modal [data-act=cancel]');
    await page.evaluate(() => window.emit('open-approvals', { id: 'production' }));
    await page.locator(production).waitFor();
    assert.equal(await page.locator(production + ':focus').count(), 0);
    await click('#modal [data-act=cancel]');
    await page.evaluate(() => { window.mock.notificationResult = 'granted'; });
    await click('#approval-notifications');
    await toastContains('已启用系统审批通知');
    await setQueue([{ id: 'fresh', ttl: 90, environment: 'test', risk: 'unexpected' }]);
    await page.waitForFunction(() => window.mock.notices.length === 1);
    const systemBody = await page.evaluate(() => window.mock.notices[0].body);
    assert.match(systemBody, /1 项请求 · 测试 · 风险未知/);
    assert.doesNotMatch(systemBody, /private|合成设备|img/);
    await click('#diagnostics');
    await page.evaluate(() => window.mock.notices[0].onclick());
    await toastContains('待审批列表随后打开');
    assert.match(await page.innerText('#modal h2'), /诊断信息/);
    await click('#modal [data-act=cancel]');
    await page.locator('#modal .approval[data-id=fresh]:focus').waitFor();
    assert.equal(await page.evaluate(() => window.mock.openApprovals), 'fresh');
    await page.locator('#modal [data-act=reject]').evaluate((el) => { el.click(); el.click(); });
    await page.locator('#modal .queue .empty').waitFor();
    assert.deepEqual(await page.evaluate(() => window.mock.responses), [{ id: 'fresh', approve: false }]);
    await setQueue([{ id: 'fresh', ttl: 90, environment: 'dev', risk: 'query' }]);
    await page.locator('#modal .approval[data-id=fresh] .env', { hasText: '开发' }).waitFor();
    assert.equal(await page.evaluate(() => window.mock.notices.length), 1);
    await page.evaluate(() => { window.mock.notificationThrows = true; });
    await setQueue([{ id: 'failed-notice', ttl: 90, environment: 'dev', risk: 'query' }]);
    await page.waitForFunction(() => window.mock.attention === 3);
    await click('#modal [data-act=cancel]');
    await setQueue([]);

    await page.evaluate(() => (window.enableUpdateMock = true));
    await click('#update-check');
    await page.locator('#modal h2').waitFor();
    assert.match(await page.innerText('#modal'), /发现新版本/);
    assert.equal(await page.locator('#modal b').count(), 0);
    await click('#modal .actions [data-act=cancel]');
    assert.equal(await page.isVisible('#update-hint'), false);
    await click('#update-view');
    await click('#modal [type=submit]');
    await page.locator('.ota-progress-label', { hasText: '正在下载更新包' }).waitFor();
    await page.evaluate(() => window.mock.failUpdate('安装目录不可写，请下载 Setup.exe 手动升级'));
    await page.locator('#modal[open] h2', { hasText: '更新未能完成' }).waitFor();
    assert.match(await page.innerText('#modal'), /安装目录不可写.*Setup\.exe/);
    await click('#modal [type=submit]');
    await page.waitForFunction(() => window.mock.releasesOpened === 1);
    await page.locator('#modal[open]').waitFor({ state: 'hidden' });
    await click('#update-view');
    await page.locator('#modal[open] h2', { hasText: '更新未能完成' }).waitFor();
    assert.equal(await page.evaluate(() => window.mock.updateApplies), 1);
    await click('#modal [data-act=cancel]');
    await page.evaluate(() => { window.mock.releaseVersion = '0.7.2'; });
    await click('#update-check');
    await page.locator('#modal[open] h2', { hasText: '发现新版本' }).waitFor();
    await click('#modal [type=submit]');
    await page.waitForFunction(() => window.mock.updateApplies === 2);
    for (const [phase, label] of [
      ['downloading', '正在下载更新包'],
      ['verifying', '正在校验签名'],
      ['applying', '正在自动替换'],
    ]) {
      await page.locator('.ota-progress-label', { hasText: label }).waitFor();
      await click('#modal [type=submit]');
      assert.equal(await page.isDisabled('#update-hint'), false);
      await click('#update-hint');
      await page.locator('.ota-progress-label', { hasText: label }).waitFor();
      assert.equal(await page.evaluate(() => window.mock.updateApplies), 2);
      if (phase === 'downloading') await page.evaluate(() => window.mock.updateProgress('verifying'));
      if (phase === 'verifying') await page.evaluate(() => window.mock.updateProgress('applying'));
    }
    await page.evaluate(() => window.mock.finishUpdate());
    await page.waitForFunction(() => /更新已完成，是否立即重启？/.test(document.querySelector('#modal')?.innerText || ''));
    await click('#modal .actions [data-act=cancel]');
    assert.match(await page.innerText('#update-hint'), /重启以完成升级/);
    await click('#update-hint');
    assert.match(await page.innerText('#modal'), /断开/);
    await click('#modal [type=submit]');
    assert.equal(await page.evaluate(() => window.restartedVersion), '0.7.2');

    assert.equal(await page.isChecked('[name=autoReconnect]'), true);
    await click('[data-act=home]');
    await click('[data-act=devices]');
    await click('[data-id=test] [data-act=connect]');
    await waitReady();
    assert.equal(await page.evaluate(() => window.mock.opens[0].tmux), false);
    await page.evaluate(() => window.emit('open-approvals', null));
    await page.locator('#drawer .queue').waitFor();
    await click('#drawer [data-act=close-panel]');
    await page.evaluate(() => { window.mock.resizeFails = true; });
    await click('[data-act=palette]');
    await page.fill('#command-query', 'tmux');
    await click('#command-list button');
    await waitReady();
    const tmuxKey = await page.evaluate(() => window.mock.opens[1].tmux.key);
    assert.match(tmuxKey, /^[a-f0-9]{32}$/);
    await page.evaluate(() => {
      window.mock.resizeFails = false;
      window.mock.sshReplies = [
        { hold: true, error: 'connection timed out' }, { error: 'unreachable' }, { error: 'refused' },
      ];
    });
    await endLastSession();
    await page.locator(activePane + ' .retry-state', { hasText: /3 秒后重连.*1\/3/ }).waitFor();
    await page.clock.fastForward(3000);
    await page.locator(activePane + ' .retry-state', { hasText: /正在进行第 1\/3/ }).waitFor();
    assert.equal(await page.isVisible(activePane + ' .reopen'), false);
    await page.evaluate(() => window.mock.finishOpen());
    await page.locator(activePane + ' .retry-state', { hasText: /7 秒后重连.*2\/3/ }).waitFor();
    await page.clock.fastForward(7000);
    await page.locator(activePane + ' .retry-state', { hasText: /15 秒后重连.*3\/3/ }).waitFor();
    await page.clock.fastForward(15000);
    await page.locator(activePane + ' .reason', { hasText: '请手动重新连接' }).waitFor();
    await page.clock.fastForward(30000);
    assert.deepEqual(
      await page.evaluate(() => window.mock.opens.slice(1).map((o) => o.tmux)),
      Array.from({ length: 4 }, () => ({ enabled: true, key: tmuxKey })),
    );

    await click(activePane + ' [data-act=reconnect]');
    await waitReady();
    await page.evaluate(() => {
      window.mock.finishOpen = null;
      window.mock.sshReplies = [{ hold: true }];
    });
    await endLastSession();
    await page.clock.fastForward(3000);
    await page.waitForFunction(() => !!window.mock.finishOpen);
    const cancelled = await page.evaluate(() => window.mock.opens.at(-1).id);
    await click(activePane + ' [data-act=stop-retry]');
    await page.evaluate(() => window.mock.finishOpen());
    await page.waitForFunction((cancelled) => window.mock.closed.includes(cancelled), cancelled);
    assert.equal(await page.isVisible(activePane + ' .reopen'), true);
    await click(activePane + ' [data-act=reconnect]');
    await waitReady();
    assert.equal(await page.evaluate(() => window.mock.opens.at(-1).tmux.key), tmuxKey);

    await page.locator('#tabs .on [data-act=tab]').click({ button: 'right' });
    await click('[data-copy-tab]');
    await waitReady();
    const copyKey = await page.evaluate(() => window.mock.opens.at(-1).tmux.key);
    assert.match(copyKey, /^[a-f0-9]{32}$/);
    assert.notEqual(copyKey, tmuxKey);
    await click('[data-act=split-cols]');
    await waitReady();
    const splitKey = await page.evaluate(() => window.mock.opens.at(-1).tmux.key);
    assert.match(splitKey, /^[a-f0-9]{32}$/);
    assert.notEqual(splitKey, copyKey);
    assert.notEqual(splitKey, tmuxKey);
    await click('#tabs .on [data-act=close-tab]');
    await click('#modal [type=submit]');
    await page.locator('#tabs .on [data-act=tab]').waitFor();

    const countBeforeDisabled = await page.evaluate(() => window.mock.opens.length);
    await page.evaluate(() => window.emit('session-end', { id: window.mock.opens[0].id, code: 255 }));
    await click('[data-act=settings]');
    await page.uncheck('[name=autoReconnect]');
    await page.waitForFunction(() => window.mock.prefs.autoReconnect === false);
    await page.clock.fastForward(3500);
    await click('#tabs [data-act=tab]');
    assert.equal(await page.isVisible(activePane + ' .retry-state'), false);
    assert.equal(await page.evaluate(() => window.mock.opens.length), countBeforeDisabled);
    await click(activePane + ' [data-act=reconnect]');
    await waitReady();
    await endLastSession();
    await page.clock.fastForward(3500);
    assert.equal(await page.isVisible(activePane + ' .retry-state'), false);
    assert.equal(await page.evaluate(() => window.mock.opens.length), countBeforeDisabled + 1);
    await click('[data-act=settings]');
    assert.equal(await page.isChecked('[name=autoReconnect]'), false);
    await page.check('[name=autoReconnect]');
    await page.waitForFunction(() => window.mock.prefs.autoReconnect === true);
    await click('[data-act=home]');
    await click('[data-act=devices]');
    await page.locator('[data-id=test] [data-act=duplicate]').click({ force: true });
    await waitReady();
    await page.evaluate(() => { window.mock.sshReplies = [{ error: 'Host key verification failed' }]; });
    await endLastSession();
    await page.clock.fastForward(3000);
    await page.locator(activePane + ' .reason', { hasText: '主机指纹，已停止重试' }).waitFor();
    const countAfterAuthFailure = await page.evaluate(() => window.mock.opens.length);
    await page.clock.fastForward(16000);
    assert.equal(await page.evaluate(() => window.mock.opens.length), countAfterAuthFailure);
    await click('[data-act=home]');
    await click('[data-act=devices]');
    await page.evaluate(() => { window.mock.sshReplies = [{ early: 255 }]; });
    await page.locator('[data-id=test] [data-act=duplicate]').click({ force: true });
    await page.locator(activePane + ' .reopen').waitFor();
    assert.equal(await page.isVisible(activePane + ' .retry-state'), false);
    while (await page.locator('#tabs [data-act=close-tab]').count()) {
      await click('#tabs [data-act=close-tab]');
    }
    await click('[data-act=settings]');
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
    const reviewText = await page.innerText('#backup-review');
    for (const label of ['审批等待时间', '环境', '连接超时', '页面操作级别'])
      assert.ok(reviewText.includes(label), label);
    await click('[data-all=backup]');
    await snap('merge');
    await click('#modal [type=submit]');
    await page.locator('#unlock').waitFor();
    await click('#unlock');
    await click('[data-act=sec-general]');
    await click('[data-act=sec-backup]');
    await page.locator('#unlock').waitFor();

    const replacePreview = async () => {
      await click('.bk-tabs [data-mode="1"]');
      await page.selectOption('[name=restoreMode]', 'replace');
      await page.fill('#backup-form [name=password]', 'test-password');
      await click('#backup-form [type=submit]');
    };
    await click('[data-act=home]');
    await click('[data-act=local]');
    await waitReady();
    await click('[data-act=settings]');
    await click('[data-act=sec-backup]');
    await click('#unlock');
    await replacePreview();
    const fullRestore = '#modal[open] .replace-review';
    await page.locator(fullRestore).waitFor();
    assert.match(await page.innerText(fullRestore), /登录密码和私钥口令会清除/);
    assert.match(await page.innerText(fullRestore), /关闭|只读/);
    assert.match(await page.innerText(fullRestore), /安全快照/);
    assert.equal(await page.locator(fullRestore + ' table tbody tr').count(), 3);
    assert.equal(await page.inputValue('#backup-form [name=password]'), '');
    assert.equal(await page.evaluate(() => window.mock.backupCalls.filter((o) => o.op === 'merge' && o.mode === 'replace').length), 0);
    await page.fill('#modal [name=replaceConfirm]', 'REPLACE');
    await click('#modal [type=submit]');
    await page.locator('#modal .form-error', { hasText: '关闭活动或正在重连的终端' }).waitFor();
    const cancelCount = await page.evaluate(() => window.mock.backupCalls.filter((o) => o.op === 'cancel').length);
    await click('#modal .actions [data-act=cancel]');
    await page.waitForFunction((n) => window.mock.backupCalls.filter((o) => o.op === 'cancel').length === n + 1, cancelCount);
    await click('#tabs [data-act=close-tab]');
    await page.evaluate(() => { window.mock.legacyReplace = true; });
    await replacePreview();
    await toastContains('无法按所选方式恢复');
    assert.equal(await page.isVisible('#modal'), false);
    await page.evaluate(() => {
      window.mock.legacyReplace = false;
      window.mock.expirePreview = true;
    });
    await replacePreview();
    await page.fill('#modal [name=replaceConfirm]', 'replace');
    await click('#modal [type=submit]');
    await page.locator('#modal .form-error', { hasText: '完全一致的 REPLACE' }).waitFor();
    assert.equal(await page.evaluate(() => window.mock.backupCalls.filter((o) => o.op === 'merge' && o.mode === 'replace').length), 0);
    await page.fill('#modal [name=replaceConfirm]', 'REPLACE');
    await click('#modal [type=submit]');
    await toastContains('预览已过期');
    await page.evaluate(() => { window.mock.platform = 'windows'; });
    await replacePreview();
    await page.fill('#modal [name=replaceConfirm]', 'REPLACE');
    await page.locator('#modal form').evaluate((form) => { form.requestSubmit(); form.requestSubmit(); });
    await page.locator('#credential-wizard').waitFor();
    await page.locator('#unlock').waitFor();
    const restoreCalls = await page.evaluate(() => window.mock.backupCalls.filter((o) => o.op === 'merge' && o.mode === 'replace'));
    assert.equal(restoreCalls.length, 2);
    assert.notEqual(restoreCalls[0].challenge, restoreCalls[1].challenge);
    assert.equal(restoreCalls[1].confirm, 'REPLACE');
    assert.match(await page.innerText('#modal h2'), /3 台设备待补密码/);
    assert.match(await page.innerText('#credential-wizard'), /第 1 \/ 3 台/);
    assert.match(await page.innerText('#credential-wizard'), /恢复组 · ops@example\.test:22/);
    await click('[data-act=wizard-skip]');
    assert.match(await page.innerText('#credential-wizard'), /第 2 \/ 3 台/);
    assert.match(await page.innerText('#credential-wizard'), /私钥口令/);
    assert.match(await page.innerText('#credential-wizard'), /本机无法解密/);
    await page.evaluate(() => { window.mock.credentialFailure = true; });
    await page.fill('#credential-wizard [name=password]', 'synthetic-credential');
    await page.press('#credential-wizard [name=password]', 'Enter');
    await page.locator('#modal .form-error', { hasText: '无法保存凭据' }).waitFor();
    assert.doesNotMatch(await page.innerText('#modal'), /敏感模拟信息|synthetic-credential/);
    await page.evaluate(() => { window.mock.credentialFailure = false; });
    await page.press('#credential-wizard [name=password]', 'Enter');
    await page.locator('#credential-wizard [role=status]', { hasText: '第 3 / 3 台' }).waitFor();
    assert.equal(await page.inputValue('#credential-wizard [name=password]'), '');
    assert.match(await page.innerText('#credential-wizard'), /SSH 配置登录密码或口令/);
    await page.fill('#credential-wizard [name=password]', 'remove-on-blur');
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    assert.equal(await page.locator('#credential-wizard').count(), 0);
    assert.deepEqual(await page.evaluate(() => window.mock.credentialCalls), ['broken', 'broken']);
    await click('[data-act=home]');
    await click('[data-act=devices]');
    await page.locator('[data-id=missing] .credential-needed').waitFor();
    await page.locator('[data-id=later] .credential-needed').waitFor();
    assert.equal(await page.locator('[data-id=broken] .credential-needed').count(), 0);
    await click('[data-id=later] .credential-needed');
    assert.match(await page.innerText('#modal h2'), /编辑设备/);
    await click('#modal [data-act=cancel]');
    await page.evaluate(() => {
      window.mock.folders = [];
      const row = document.querySelector('.folder-line[data-folder=restored]');
      row.dataset.folder = '已消失的组';
      row.querySelector('[data-act=edit-group]').click();
    });
    await toastContains('设备组已不存在，列表已刷新');
    assert.equal(await page.locator('.folder-line').count(), 0);
    assert.equal(await page.evaluate(() => window.mock.groupWrites || 0), 0);
    await page.evaluate(() => {
      const stale = document.createElement('button');
      stale.dataset.folder = 'restored';
      stale.dataset.act = 'remove-group';
      document.getElementById('groups').append(stale);
      stale.click();
    });
    await page.locator('[data-act=remove-group]').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => window.mock.groupWrites || 0), 0);
    await page.evaluate(() => { window.mock.notificationThrows = false; });
    const browserNotices = await page.evaluate(() => window.mock.notices.length);
    await setQueue([{ id: 'native', ttl: 90, environment: 'prod', risk: 'service' }]);
    await toastContains('有新的智能体操作等待审批');
    assert.equal(await page.evaluate(() => window.mock.notices.length), browserNotices);
    await page.evaluate(() => window.emit('open-approvals', { id: 'native' }));
    await page.locator('#modal .approval[data-id=native]:focus').waitFor();
    await click('#modal [data-act=cancel]');

    assert.deepEqual(errors, []);
    console.log('Bundled UI passed');
  } catch (error) {
    console.error(errors, await page.locator('#toast').textContent(),
      await page.locator('#modal[open]').allTextContents(), await page.locator('#update-hint').textContent());
    throw error;
  }
} finally {
  await browser.close();
}
