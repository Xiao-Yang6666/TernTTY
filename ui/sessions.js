import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { invoke, Channel } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { $, app, call, esc, btn, fail, toast, run, closePanel, confirmAction } from './common.js';
import { syncWorkspace, focusExisting } from './workspace.js';
import { render, renderBar, renderStatus, refreshHome, home } from './app.js';
import { attachCompletion } from './completion.js';
const sessions = $('#sessions');
export const panes = () => app.tabs.flatMap((tab) => tab.panes);
const ended = new Set();
export const active = () => app.current?.active;
import { terminalOptions } from './appearance.js';
export function saveLayout() {
  run(() =>
    call(
      'layout',
      app.tabs.map((tab) => ({
        ids: tab.panes.map((p) => p.dev?.id || (p.wsl ? '@wsl' : '')),
        direction: tab.direction,
        title: tab.title,
      })),
    ),
  );
}
export function refit(pane) {
  if (!pane?.el.isConnected || !pane.el.clientWidth || !pane.el.clientHeight) return;
  pane.fit.fit();
}
export function refreshTerminal() {
  for (const p of panes()) {
    p.term.options = terminalOptions();
    refit(p);
  }
}
function disconnected(pane) {
  pane.completion.hide();
  pane.id = null;
  pane.state = 'offline';
  pane.ready = false;
  pane.tunnels.clear();
  pane.docker=null;
  clearTimeout(pane.probe);
  syncWorkspace();
  pane.term.write('\r\n\x1b[38;5;246m连接已断开\x1b[0m\r\n');
  $('.reopen', pane.el).hidden = false;
  renderBar();
  renderStatus();
  refreshHome();
}
export async function initSessions() {
  await listen('session-end', ({ payload: id }) => {
    const pane = panes().find((p) => p.id === id);
    if (pane) disconnected(pane);
    else if (ended.size < 100) ended.add(id);
  });
}
export function selectTab(tab) {
  if (!tab) return;
  if (app.page !== 'term' && app.drawer) closePanel();
  app.current = tab;
  app.page = 'term';
  for (const item of app.tabs) item.el.hidden = item !== tab;
  sessions.hidden = false;
  $('#home').hidden = true;
  renderBar();
  renderStatus();
  refreshHome();
  syncWorkspace();
  requestAnimationFrame(() => {
    tab.panes.forEach(refit);
    tab.active?.term.focus();
  });
}
export function write(pane, text) {
  if (!pane?.id) return;
  pane.input = pane.input.then(() => invoke('input', { id: pane.id, text })).catch(fail);
}
function markReady(pane) {
  if (pane.closed || !pane.id || pane.ready) return;
  pane.ready = true;
  pane.startedAt = Date.now();
  pane.state = 'active';
  renderBar();
  renderStatus();
  refreshHome();
  syncWorkspace();
  run(async () => {
    app.recent = await call('remember', { id: pane.dev?.id || (pane.wsl ? '@wsl' : '@local') });
    refreshHome();
  });
}
// Inspect the displayed prompt only. Do not send commands to the interactive shell.
function checkReady(pane) {
  if (!pane.id || pane.ready || pane.closed || !pane.hasOutput) return;
  if (!pane.dev) return markReady(pane);
  const b = pane.term.buffer.active;
  const line =
    b
      .getLine(b.baseY + b.cursorY)
      ?.translateToString(true)
      .trim() || '';
  if (
    !line ||
    /password|passphrase|verification code|yes\/no|密码|口令|permission denied|ssh: |connection (?:closed|refused|timed out)/i.test(
      line,
    )
  )
    return;
  if (/[#$%>❯➜➤λ»❱]$/u.test(line) || b.type === 'alternate') markReady(pane);
  else if (!/[:?：？]$/.test(line) && !pane.probe) {
    pane.probe = setTimeout(() => {
      pane.probe = null;
      const now = b
        .getLine(b.baseY + b.cursorY)
        ?.translateToString(true)
        .trim();
      if (now === line) markReady(pane);
      else checkReady(pane);
    }, 1400);
  }
}
async function connect(pane) {
  const output = new Channel();
  output.onmessage = (bytes) => {
    if (pane.closed || pane.output !== output || pane.state === 'offline') return;
    pane.hasOutput = true;
    pane.term.write(new Uint8Array(bytes));
  };
  pane.probe = null;
  pane.hasOutput = false;
  pane.ready = false;
  pane.panel = undefined;
  pane.output = output;
  pane.state = 'opening';
  $('.reopen', pane.el).hidden = true;
  refit(pane);
  try {
    const id = await invoke('open_session', {
      device: pane.dev?.id || (pane.wsl ? '@wsl' : ''),
      cols: pane.term.cols,
      rows: pane.term.rows,
      output,
    });
    if (pane.closed) {
      await invoke('close_session', { id });
      return;
    }
    pane.id = id;
    if (ended.delete(id)) {
      disconnected(pane);
      return;
    }
    checkReady(pane);
    await invoke('resize', { id, cols: pane.term.cols, rows: pane.term.rows });
    renderStatus();
  } catch (error) {
    pane.term.writeln(String(error));
    disconnected(pane);
  }
}
export function openTarget(dev, key = '') {
  if (focusExisting(key, dev)) return;
  if (dev) {
    const existing = panes().find((p) => p.dev?.id === dev.id && p.state === 'offline');
    if (existing) {
      existing.dev = dev;
      existing.tab.active = existing;
      selectTab(existing.tab);
      existing.term.reset();
      connect(existing);
      return;
    }
  }
  return newTab(dev, '', key === '@wsl');
}
export function newTab(dev, direction = '', wsl = false) {
  let tab = direction && app.page === 'term' ? app.current : null;
  if (tab?.panes.length >= 4) {
    toast('每组最多四个分屏');
    return;
  }
  if (!tab) {
    const el = document.createElement('div');
    el.className = 'tab';
    sessions.append(el);
    tab = { id: crypto.randomUUID(), el, panes: [], direction: 'row' };
    app.tabs.push(tab);
  }
  if (direction) tab.direction = direction;
  tab.el.style.flexDirection = tab.direction;
  const el = document.createElement('div');
  el.className = 'pane';
  el.innerHTML = `<div class="pane-top"><span>${esc(dev?.name || (wsl ? 'WSL' : app.platform && app.platform !== 'windows' ? '本地终端' : 'PowerShell'))}</span>${btn('remove-pane', 'X', '关闭分屏')}</div><div class="console"></div>
   <div class="find" hidden><input placeholder="搜索终端">${btn('prev-hit', 'ArrowUp', '上一个')}${btn('next-hit', 'ArrowDown', '下一个')}${btn('hide-find', 'X', '关闭搜索')}</div>
   <div class="reopen" hidden>${btn('reconnect', 'RotateCw', '重新连接', '重新连接')}</div>`;
  tab.el.append(el);
  const term = new Terminal({
    ...terminalOptions(),
    scrollback: 8000,
    allowProposedApi: false,
  });
  const fit = new FitAddon(),
    search = new SearchAddon();
  term.loadAddon(fit);
  term.loadAddon(search);
  const pane = {
    term,
    fit,
    el,
    search,
    dev,
    wsl,
    tunnels: new Map(),
    state: 'opening',
    input: Promise.resolve(),
    tab,
  };
  tab.active = pane;
  tab.panes.push(pane);
  selectTab(tab);
  term.open($('.console', el));
  term.onWriteParsed(() => checkReady(pane));
  pane.completion = attachCompletion(pane, (text) => write(pane, text));
  pane.observer = new ResizeObserver(() => refit(pane));
  pane.observer.observe($('.console', el));
  el.onpointerdown = () => {
    if (tab.active !== pane) {
      tab.active = pane;
      syncWorkspace();
      renderBar();
      renderStatus();
      refreshHome();
    }
  };
  el.oncontextmenu = (event) => {
    event.preventDefault();
    if (term.hasSelection()) run(() => navigator.clipboard.writeText(term.getSelection()));
    else run(async () => term.paste(await navigator.clipboard.readText()));
  };
  term.onData((data) => write(pane, data));
  term.onResize(({ cols, rows }) => {
    if (pane.id) invoke('resize', { id: pane.id, cols, rows }).catch(() => {});
    renderStatus();
  });
  term.attachCustomKeyEventHandler((e) => {
    if (pane.completion.onKey(e)) {
      e.preventDefault();
      e.stopPropagation();
      return false;
    }
    if (e.type !== 'keydown' || !e.ctrlKey) return true;
    const key = e.key.toLowerCase();
    if (key === 'c' && term.hasSelection()) {
      e.preventDefault();
      run(() => navigator.clipboard.writeText(term.getSelection()));
      return false;
    }
    if (key === 'v' && e.shiftKey) {
      e.preventDefault();
      run(async () => term.paste(await navigator.clipboard.readText()));
      return false;
    }
    return !(e.shiftKey && ['f', 'w', 't', 'p', 'd'].includes(key));
  });
  const finder = $('.find input', el);
  finder.oninput = () => {
    if (finder.value) search.findNext(finder.value, { incremental: true });
    else search.clearDecorations();
  };
  finder.onkeydown = (e) => {
    if (e.key === 'Enter') search.findNext(finder.value);
    if (e.key === 'Escape') hideSearch(pane);
  };
  saveLayout();
  connect(pane);
  return tab;
}
export function closePane(pane, confirmed = false) {
  if (!confirmed && pane?.tunnels.size) {
    confirmAction('关闭会话', '会话中的 ' + pane.tunnels.size + ' 条隧道也会停止。', () =>
      closePane(pane, true),
    );
    return;
  }
  if (!pane || pane.closed) return;
  pane.closed = true;
  clearTimeout(pane.probe);
  pane.completion.hide();
  if (pane.id) run(() => invoke('close_session', { id: pane.id }));
  pane.observer.disconnect();
  pane.term.dispose();
  pane.el.remove();
  const tab = pane.tab;
  tab.panes = tab.panes.filter((p) => p !== pane);
  if (tab.active === pane) tab.active = tab.panes.at(-1);
  if (!tab.panes.length) {
    tab.el.remove();
    app.tabs = app.tabs.filter((t) => t !== tab);
    if (tab === app.current) app.current = app.tabs.at(-1);
  }
  saveLayout();
  if (app.page === 'term') {
    if (app.current) selectTab(app.current);
    else home();
  } else render();
}
export function closeTab(tab) {
  if (!tab) return;
  const close = () => {
    for (const pane of [...tab.panes]) closePane(pane, true);
  };
  const tunnels = tab.panes.reduce((total, p) => total + p.tunnels.size, 0);
  if (tab.panes.length > 1 || tunnels)
    confirmAction(
      '关闭整个标签',
      '将关闭 ' +
        tab.panes.length +
        ' 个终端' +
        (tunnels ? '，并停止 ' + tunnels + ' 条隧道' : '') +
        '。',
      close,
    );
  else close();
}
export function showSearch() {
  const el = active()?.el;
  if (!el) return;
  $('.find', el).hidden = false;
  $('.find input', el).focus();
}
function hideSearch(pane) {
  $('.find', pane.el).hidden = true;
  pane.term.focus();
}
export function sessionAction(action, target) {
  const pane = panes().find((p) => p.el.contains(target)) || active();
  if (!pane) return;
  switch (action) {
    case 'complete':
      pane.completion.open();
      break;
    case 'remove-pane':
      closePane(pane);
      break;
    case 'reconnect':
      pane.term.reset();
      connect(pane);
      pane.term.focus();
      break;
    case 'hide-find':
      hideSearch(pane);
      break;
    case 'prev-hit':
      pane.search.findPrevious($('.find input', pane.el).value);
      break;
    case 'next-hit':
      pane.search.findNext($('.find input', pane.el).value);
      break;
    case 'search-term':
      showSearch();
      break;
    case 'split-cols':
      newTab(pane.dev, 'row', pane.wsl);
      break;
    case 'split-rows':
      newTab(pane.dev, 'column', pane.wsl);
      break;
  }
}
