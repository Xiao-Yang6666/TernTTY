import { invoke } from '@tauri-apps/api/core';
import { $, applyWorkbench, esc, confirmAction, modal, toast } from './common.js';
import { validatePack, contrast } from './extension-api.js';
import themes from './themes.json';
import './style.css';
import './appearance.css';
import './settings.css';
import './tools.css';
import { dockerPanel } from './docker.js';
import { result } from './tool-view.js';

const root = $('#plugin-window');
function applyTheme(theme, auto, highContrast, scale) {
  const pack =
    typeof theme === 'object' && theme
      ? validatePack(theme)
      : themes.find((t) => t.id === theme) || themes[0];
  const el = document.documentElement;
  if (pack.kind !== 'theme') return;
  applyWorkbench(pack, !!highContrast);
  const zoom = [90, 100, 110, 125, 150].includes(scale) ? scale / 100 : 1;
  el.style.zoom = String(zoom);
  el.style.setProperty('--scale', zoom);
  for (const [key, value] of Object.entries(pack.ui)) el.style.setProperty('--' + key, value);
  el.style.setProperty(
    '--ink',
    contrast(pack.ui.accent, '#101319') > contrast(pack.ui.accent, '#ffffff') ? '#101319' : '#fff',
  );
  invoke('window_style', { light: auto ? null : pack.mode === 'light' }).catch(() => {});
}
function standard(ctx) {
  const { tool, id, name } = ctx;
  const periodic = tool.capability === 'events.read';
  const state = {};
  root.innerHTML = `<header class="heading"><h2>${esc(tool.name)}</h2><small>${esc(name)}</small></header>
 <div id="tool-panel">
 <div class="line">${periodic ? '<select id="tool-hours" aria-label="时间范围"><option value="1">近 1 小时</option><option value="24">近 24 小时</option></select>' : ''}
 <button id="tool-run" class="btn primary push">${esc(tool.action)}</button></div>
 <div id="window-result"></div></div>`;
  const output = $('#window-result'),
    button = $('#tool-run');
  const draw = () => {
    output.setAttribute('aria-busy', String(!!state.busy));
    output.innerHTML =
      (state.error ? `<p class="tool-warn">${esc(state.error)}</p>` : '') + result(tool, state);
    const path = $('#scan-path');
    if (path) {
      path.oninput = () => (state.path = path.value);
      $('#scan-start').onclick = () => {
        const value = path.value.trim();
        if (!value.startsWith('/') || value === '/') return toast('请指定具体的绝对路径', true);
        confirmAction(
          '确认扫描文件',
          name + ' · ' + value + '。会占用设备 CPU 和磁盘，扫描结果交给 ' + tool.name + ' 分析。',
          () => {
            void execute(value);
          },
        );
      };
    }
  };
  async function execute(path = null) {
    if (state.busy) return;
    const hours = Number($('#tool-hours')?.value || 1);
    if (periodic) $('#tool-hours').disabled = true;
    button.disabled = state.busy = true;
    button.textContent = '运行中…';
    state.error = null;
    draw();
    try {
      const total =
        tool.capability === 'sessions.count' ? (await invoke('plugin_context')).total : undefined;
      state.view = await invoke('run_plugin', {
        request: { plugin: tool.id, revision: tool.revision, id, hours, path, total },
      });
      state.at = state.view.at || Math.floor(Date.now() / 1000);
      state.range = hours;
      state.resultPath = path;
    } catch (e) {
      state.error = String(e);
    } finally {
      if (periodic) $('#tool-hours').disabled = false;
      button.disabled = state.busy = false;
      button.textContent = tool.action;
      draw();
    }
  }
  button.onclick = () => execute();
  if (periodic) $('#tool-hours').onchange = () => execute();
  if (tool.capability === 'sessions.count') void execute();
  else draw();
}
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-act=cancel]')) modal.close();
});
async function start() {
  const ctx = await invoke('plugin_context');
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const sync = () =>
    applyTheme(
      ctx.followSystem
        ? dark.matches
          ? ctx.darkTheme || 'tern.lagoon'
          : ctx.lightTheme || 'tern.paper'
        : ctx.theme,
      ctx.followSystem,
      ctx.highContrast,
      ctx.scale,
    );
  if (ctx.followSystem) dark.addEventListener('change', sync);
  sync();
  if (globalThis.BroadcastChannel) {
    const channel = new BroadcastChannel('tern-appearance');
    channel.onmessage = ({ data }) => {
      if (!data?.theme) return;
      dark.removeEventListener('change', sync);
      applyTheme(data.theme, data.followSystem, data.highContrast, data.scale);
    };
    channel.postMessage('ready');
  }
  if (ctx.tool.capability === 'docker.containers') dockerPanel(root, ctx);
  else standard(ctx);
}
start().catch((e) => {
  root.textContent = String(e);
  root.className = 'empty';
});
