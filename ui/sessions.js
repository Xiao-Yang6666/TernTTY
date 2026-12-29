import './terminal.css';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { invoke, Channel } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { $, app, call, esc, btn, fail, toast, run, closePanel, confirmAction, copyText } from './common.js';
import { openFiles, followDirectory } from './files.js';
import { device, safeEndpoint, safeNotice } from './common.js';
import { drawLink, syncWorkspace, focusExisting, sameTarget } from './workspace.js';
import { render, renderBar, renderStatus, refreshHome, home } from './app.js';
import { attachCompletion } from './completion.js';
const sessions = $('#sessions');
export const panes = () => app.tabs.flatMap((tab) => tab.panes);
const ended = new Map();
let pendingOpens = 0;
export const active = () => app.current?.active;
import { applyTerminalStyle, terminalOptions } from './appearance.js';
import { installTermCoords } from './term-coords.js';
export function saveLayout() {
  run(() =>
    call(
      'layout',
      app.tabs
        .filter((tab) => !tab.panes.some((p) => p.resource))
        .map((tab) => ({
          ids: tab.panes.map((p) => p.dev?.id || (p.wsl ? '@wsl' : '')),
          direction: tab.direction,
          title: tab.title,
          pinned: tab.pinned,
          tmux: tab.panes.map((p) => p.tmux),
          active: tab.panes.indexOf(tab.active),
          selected: tab === app.current,
        })),
    ),
  );
}
export function refit(pane) {
  if (!pane || pane.fitFrame || pane.closed) return;
  pane.fitFrame = requestAnimationFrame(() => {
    pane.fitFrame = null;
    if (!pane.closed) fitVisible(pane);
  });
}
function fitVisible(pane) {
  if (!pane.el.isConnected || !pane.el.clientWidth || !pane.el.clientHeight) return;
  if (pane.pendingOptions) {
    pane.term.options = pane.pendingOptions;
    pane.pendingOptions = null;
    // The paused renderer flushes its resize on the first visible render.
    // Fit with those cell metrics before the next paint, preserving the prompt.
    pane.pendingFit ??= pane.term.onRender(() => {
      if (!pane.el.clientHeight) return;
      pane.pendingFit.dispose();
      pane.pendingFit = null;
      fitVisible(pane);
    });
    pane.term.refresh(0, pane.term.rows - 1);
  }
  if (pane.pendingFit) return;
  const size = pane.fit.proposeDimensions();
  if (size && (size.cols !== pane.term.cols || size.rows !== pane.term.rows)) pane.fit.fit();
}
export function refreshTerminal() {
  for (const p of panes()) {
    const options = terminalOptions(device(p.resource?.host.id || p.dev?.id));
    applyTerminalStyle(p.el, options);
    // xterm measures font metrics when options change. A display:none
    // ancestor would leave it using the previous cell dimensions on resume.
    if (!p.el.clientHeight) p.pendingOptions = options;
    else {
      p.pendingOptions = null;
      p.term.options = options;
    }
    if (p.mirror?.live) p.mirror.channel.postMessage({ appearance: options });
    refit(p);
  }
}
function unmirror(p) {
  const view = p.mirror;
  if (!view) return;
  view.channel.postMessage({ end: true });
  view.channel.close();
  delete p.mirror;
  refit(p);
  if (view.live && !p.closed && p.id) sendSize(p.id, p.term.cols, p.term.rows);
}
function sendSize(id, cols, rows) {
  invoke('resize', { id, cols, rows }).catch(() => {});
}
export async function detach(p) {
  if (!p?.id || p.closed) throw Error('请先连接终端');
  if (p.mirror) return invoke('terminal_view', { token: p.mirror.token });
  const token = crypto.randomUUID(),
    id = p.id;
  const channel = new BroadcastChannel('terminal-' + token);
  const view = (p.mirror = { token, channel });
  channel.onmessage = ({ data }) => {
    if (p.closed || p.id !== id || p.mirror !== view) return;
    if (data.ready) {
      const b = p.term.buffer.active;
      const screen = Array.from({ length: Math.min(500, b.length) }, (_, i) =>
        b
          .getLine(Math.max(0, b.length - 500) + i)
          .translateToString(true)
          .replace(/[\x00-\x1f\x7f]/g, ''),
      )
        .join('\r\n')
        .trimEnd();
      channel.postMessage({
        init: terminalOptions(device(p.resource?.host.id || p.dev?.id)),
        screen,
        title: p.resource?.name || (p.dev ? safeEndpoint(p.dev) || 'SSH' : p.wsl ? 'WSL' : '本地终端'),
      });
      view.live = true;
    } else if (data.leave) unmirror(p);
    else if (data.input) write(p, data.input);
    else if (data.paste) {
      if (
        /[\r\n]/.test(data.paste) &&
        device(p.resource?.host.id || p.dev?.id)?.environment === 'prod'
      )
        run(() => invoke('frame', { action: 'show' }));
      p.paste(data.paste);
    } else if (view.live && data.cols > 0 && data.cols <= 1000 && data.rows > 0 && data.rows <= 500)
      sendSize(id, data.cols, data.rows);
  };
  try {
    await invoke('terminal_view', { token });
  } catch (e) {
    unmirror(p);
    throw e;
  }
}
function links(pane) {
  const term = pane.term;
  term.registerLinkProvider({
    provideLinks(y, done) {
      const text = term.buffer.active.getLine(y - 1)?.translateToString(true) || '';
      const links = [];
      for (const match of text.matchAll(
        /https?:\/\/[^\s<>"']+|\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b|(?:^|(?<=\s))\/[^\s<>"']+/g,
      )) {
        const value = match[0].replace(/[),.;，。]+$/, '');
        const path = value.startsWith('/');
        if (path && !pane.dev) continue;
        const x = match.index + 1;
        links.push({
          text: value,
          range: { start: { x, y }, end: { x: x + value.length - 1, y } },
          activate: (e) => {
            if (!(e.ctrlKey || e.metaKey)) return;
            if (path) {
              if (pane !== active() || !sameTarget(pane.dev, device(pane.dev.id))) return;
              pane.panel = 'files';
              run(() =>
                openFiles(
                  pane.dev,
                  value.endsWith('/') ? value : value.slice(0, value.lastIndexOf('/')) || '/',
                ),
              );
            } else {
              const url = value.startsWith('http') ? value : 'http://' + value;
              confirmAction('在浏览器中打开', url, () => invoke('open_http', { url }));
            }
          },
        });
      }
      done(links);
    },
  });
}
const retryDelays = [3000, 7000, 15000];
const authFailed = (message) =>
  /permission denied|authentication (?:failed|refused)|host key|fingerprint|identification has changed|too many authentication|(?:incorrect|invalid) password|密码错误|认证失败|主机指纹/i.test(message);
const targetAvailable = (pane) =>
  !pane.dev || sameTarget(pane.dev, device(pane.dev.id));
const canRetry = (pane) =>
  (app.prefs.autoReconnect ?? true) &&
  pane.dev && !pane.resource && !pane.wsl && !pane.closed && targetAvailable(pane);

function retryStatus(pane, text = '') {
  const el = $('.retry-state', pane.el);
  el.hidden = !text;
  $('span', el).textContent = text;
  drawLink(pane);
}
function stopRetryClock(pane) {
  clearInterval(pane.retry);
  pane.retry = null;
}
function cancelRetry(pane) {
  if (!pane.retry && !pane.automatic) return;
  pane.generation++;
  stopRetryClock(pane);
  pane.automatic = false;
  retryStatus(pane);
  clearTimeout(pane.probe);
  if (pane.state === 'opening') invalidateOpening(pane);
}
function invalidateOpening(pane) {
  const id = pane.id;
  disconnected(pane);
  if (id) run(() => invoke('close_session', { id }));
}
export function reconcileReconnects() {
  for (const pane of panes()) {
    if (!canRetry(pane)) cancelRetry(pane);
    if (pane.state === 'opening' && !targetAvailable(pane)) invalidateOpening(pane);
  }
}
function retry(pane) {
  if (!canRetry(pane)) return;
  if (pane.attempts >= retryDelays.length) {
    $('.reopen .reason', pane.el).textContent = '自动重连已尝试三次，请手动重新连接。';
    return;
  }
  const generation = pane.generation;
  const until = Date.now() + retryDelays[pane.attempts];
  const tick = () => {
    if (pane.generation !== generation) return;
    if (!canRetry(pane)) return cancelRetry(pane);
    const seconds = Math.ceil((until - Date.now()) / 1000);
    if (seconds <= 0) {
      stopRetryClock(pane);
      pane.attempts++;
      connect(pane, { automatic: true });
    } else {
      retryStatus(pane, seconds + ' 秒后重连 · ' + (pane.attempts + 1) + '/3');
    }
  };
  pane.retry = setInterval(tick, 250);
  tick();
}
function disconnected(pane, code) {
  const reconnect =
    canRetry(pane) && code === 255 && (pane.ready || pane.automatic) && !pane.authFailed;
  if (pane.ready && Date.now() - pane.startedAt >= 30000) pane.attempts = 0;
  pane.generation++;
  pane.automatic = false;
  retryStatus(pane);
  clearTimeout(pane.stable);
  clearTimeout(pane.followTimer);
  pane.completion.hide();
  unmirror(pane);
  pane.id = null;
  pane.state = 'offline';
  pane.sample = null;
  pane.ready = false;
  pane.tunnels.clear();
  pane.docker = null;
  clearTimeout(pane.probe);
  syncWorkspace();
  pane.term.write('\r\n\x1b[38;5;246m连接已断开\x1b[0m\r\n');
  const hint = pane.authFailed
    ? '请核对用户名、登录方式或主机指纹，已停止重试。'
    : /timed out|unreachable/i.test(pane.diagnostic)
      ? '请检查网络、VPN 和端口。'
      : /refused/i.test(pane.diagnostic)
        ? '请确认设备端口与 SSH 服务状态。'
        : '';
  $('.reopen .reason', pane.el).textContent = hint;
  $('.reopen', pane.el).hidden = false;
  renderBar();
  renderStatus();
  refreshHome();
  if (reconnect) retry(pane);
}
export async function initSessions() {
  await listen('terminal-closed', ({ payload }) => {
    for (const p of panes()) if (p.mirror?.token === payload) unmirror(p);
  });
  await listen('session-end', ({ payload: { id, code } }) => {
    const pane = panes().find((p) => p.id === id);
    if (pane) disconnected(pane, code);
    else if (pendingOpens) {
      ended.set(id, code);
      if (ended.size > 100) ended.delete(ended.keys().next().value);
    }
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
  tab.panes.forEach(refit);
  requestAnimationFrame(() => {
    if (tab === app.current && app.page === 'term') tab.active?.term.focus();
  });
}
export function write(pane, text) {
  if (!pane?.id) return;
  const id = pane.id;
  pane.input = pane.input
    .then(() => (!pane.closed && pane.id === id ? invoke('input', { id, text }) : undefined))
    .catch(fail);
}
function markReady(pane) {
  if (pane.closed || !pane.id || pane.ready) return;
  pane.diagnostic = '';
  pane.ready = true;
  pane.automatic = false;
  retryStatus(pane);
  pane.startedAt = Date.now();
  const generation = pane.generation;
  pane.stable = setTimeout(() => {
    if (generation === pane.generation && pane.ready) pane.attempts = 0;
  }, 30000);
  pane.state = 'active';
  renderBar();
  renderStatus();
  refreshHome();
  syncWorkspace();
  if (pane.resource) return;
  run(async () => {
    app.recent = await call('remember', { id: pane.dev?.id || (pane.wsl ? '@wsl' : '@local') });
    refreshHome();
  });
}
// Inspect the displayed prompt only. Do not send commands to the interactive shell.
function checkReady(pane) {
  if (!pane.id || pane.ready || pane.closed || !pane.hasOutput || pane.authFailed) return;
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
    const generation = pane.generation;
    pane.probe = setTimeout(() => {
      if (generation !== pane.generation) return;
      pane.probe = null;
      if (pane.authFailed) return;
      const now = b
        .getLine(b.baseY + b.cursorY)
        ?.translateToString(true)
        .trim();
      if (now === line) markReady(pane);
      else checkReady(pane);
    }, 1400);
  }
}
async function connect(pane, { automatic = false } = {}) {
  stopRetryClock(pane);
  const generation = ++pane.generation;
  if (!targetAvailable(pane)) {
    retryStatus(pane);
    return toast('设备已更改，请从首页重新连接', true);
  }
  pane.automatic = automatic;
  pane.authFailed = false;
  pane.diagnostic = '';
  pane.cwd = '';
  const current = () => !pane.closed && generation === pane.generation;
  const output = new Channel();
  const decoder = new TextDecoder();
  output.onmessage = (bytes) => {
    if (!current()) return;
    const outputBytes = new Uint8Array(bytes);
    if (pane.dev && !pane.ready) {
      pane.diagnostic = (pane.diagnostic + decoder.decode(outputBytes, { stream: true })).slice(
        -2048,
      );
      if (authFailed(pane.diagnostic)) pane.authFailed = true;
    }
    pane.hasOutput = true;
    pane.term.write(outputBytes);
    if (pane.mirror?.live) pane.mirror.channel.postMessage({ output: outputBytes });
  };
  pane.probe = null;
  pane.hasOutput = false;
  pane.ready = false;
  pane.panel = undefined;
  pane.docker = null;
  pane.state = 'opening';
  $('.reopen', pane.el).hidden = true;
  retryStatus(pane, automatic ? '正在进行第 ' + pane.attempts + '/3 次重连…' : '');
  // The initial PTY request needs the visible dimensions synchronously.
  fitVisible(pane);
  const size = [pane.term.cols, pane.term.rows];
  let id, endedEarly, exitCode;
  pendingOpens++;
  try {
    id = pane.resource
      ? await invoke('resource_terminal', {
          target: pane.resource.target,
          size,
          output,
        })
      : await invoke('open_session', {
          device: pane.dev?.id || (pane.wsl ? '@wsl' : ''),
          size,
          tmux: pane.tmux ? { enabled: true, key: pane.tmuxKey } : false,
          output,
        });
    endedEarly = ended.has(id);
    exitCode = ended.get(id);
    ended.delete(id);
  } catch (error) {
    if (current()) {
      pane.diagnostic += String(error);
      pane.authFailed ||= authFailed(pane.diagnostic);
      pane.term.writeln(safeNotice(error, '连接失败'));
      disconnected(pane, automatic ? 255 : undefined);
    }
    return;
  } finally {
    if (--pendingOpens === 0) ended.clear();
  }
  if (!current() || !targetAvailable(pane) || (automatic && !canRetry(pane))) {
    if (current()) disconnected(pane);
    run(() => invoke('close_session', { id }));
    return;
  }
  pane.id = id;
  if (!endedEarly && (pane.term.cols !== size[0] || pane.term.rows !== size[1]))
    sendSize(id, pane.term.cols, pane.term.rows);
  if (endedEarly) {
    disconnected(pane, exitCode);
    return;
  }
  checkReady(pane);
  renderStatus();
}
export function openTarget(dev, key = '') {
  if (focusExisting(key, dev)) return;
  if (dev) {
    const existing = panes().find((p) => p.dev?.id === dev.id && p.state === 'offline');
    if (existing) {
      if (!sameTarget(existing.dev, dev)) {
        existing.files = null;
        existing.term.reset();
        existing.tmux = false;
      }
      existing.dev = dev;
      existing.tab.active = existing;
      selectTab(existing.tab);
      existing.attempts = 0;
      connect(existing);
      return;
    }
  }
  return newTab(dev, '', key === '@wsl');
}
export function newTab(dev, direction = '', wsl = false, options = {}) {
  let tab = direction && app.page === 'term' ? app.current : null;
  if (tab?.active?.resource && !dev && !wsl)
    options = { ...options, resource: tab.active.resource };
  if (tab && !!tab.active?.resource !== !!options.resource) tab = null;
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
  el.innerHTML = `<div class="pane-top"><span>${esc(options.resource?.name || (dev && (safeEndpoint(dev) || 'SSH')) || (wsl ? 'WSL' : app.platform && app.platform !== 'windows' ? '本地终端' : 'PowerShell'))}</span>${btn('remove-pane', 'X', '关闭分屏')}</div><div class="console"></div>
   <div class="find" hidden><input placeholder="搜索终端">${btn('prev-hit', 'ArrowUp', '上一个')}${btn('next-hit', 'ArrowDown', '下一个')}${btn('hide-find', 'X', '关闭搜索')}</div>
   <div class="reopen" hidden><small class="reason"></small>${btn('reconnect', 'RotateCw', '重新连接', '重新连接')}</div>
   <div class="retry-state line" hidden><span role="status"></span>${btn('stop-retry', null, '取消重连', '取消')}</div>`;
  tab.el.append(el);
  const appearance = terminalOptions(device(options.resource?.host.id || dev?.id) || dev);
  applyTerminalStyle(el, appearance);
  const term = new Terminal({
    ...appearance,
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
    resource: options.resource,
    tmux: !!dev && !!options.tmux,
    tmuxKey: Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join(''),
    attempts: 0,
    generation: 0,
    tunnels: new Map(),
    state: 'opening',
    input: Promise.resolve(),
    tab,
  };
  tab.active = pane;
  tab.panes.push(pane);
  selectTab(tab);
  term.open($('.console', el));
  pane.disposeCoords = installTermCoords(term, $('.console', el));
  if (dev)
    term.parser.registerOscHandler(7, (data) => {
      try {
        const url = new URL(data);
        const path = decodeURIComponent(url.pathname);
        if (
          url.protocol === 'file:' &&
          path.startsWith('/') &&
          !/[\x00-\x1f]/.test(path) &&
          path.length <= 4096
        )
          followDirectory(pane, path);
      } catch {}
      return true;
    });
  const paste = (text) => {
    if (!pane.id || pane.closed) return;
    const target = pane.id;
    const apply = () => {
      if (!pane.closed && pane.id === target) {
        term.paste(text);
        term.focus();
      }
    };
    if (
      (device(pane.resource?.host.id || pane.dev?.id)?.environment ?? pane.dev?.environment) ===
        'prod' &&
      /[\r\n]/.test(text)
    ) {
      return confirmAction(
        '生产环境 · 确认粘贴',
        (pane.resource?.name || safeEndpoint(pane.dev) || 'SSH') +
          ' · ' +
          text.split(/\r\n?|\n/).length +
          ' 行，换行可能立即执行命令。',
        apply,
      );
    }
    apply();
  };
  el.addEventListener(
    'paste',
    (e) => {
      if (!e.target.closest('.console') || !e.clipboardData) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      paste(e.clipboardData.getData('text/plain'));
    },
    true,
  );
  pane.paste = paste;
  links(pane);
  term.onWriteParsed(() => checkReady(pane));
  pane.completion = attachCompletion(pane, (text) => write(pane, text));
  pane.observer = new ResizeObserver(() => refit(pane));
  pane.observer.observe($('.console', el));
  el.onpointerdown = el.onfocusin = () => {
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
    if (term.hasSelection()) void copyText(term.getSelection());
    else run(async () => paste(await navigator.clipboard.readText()));
  };
  term.onData((data) => write(pane, data));
  term.onResize(({ cols, rows }) => {
    // Each view fits its own viewport. Only the detached window drives the PTY while open.
    if (pane.id && !pane.mirror?.live) sendSize(pane.id, cols, rows);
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
      void copyText(term.getSelection());
      return false;
    }
    if (key === 'v' && e.shiftKey) {
      e.preventDefault();
      run(async () => paste(await navigator.clipboard.readText()));
      return false;
    }
    return !(
      e.shiftKey &&
      Object.values(
        app.prefs.shortcuts || { f: 'f', w: 'w', t: 't', p: 'p', d: 'd', j: 'j', k: 'k' },
      ).includes(key)
    );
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
  pane.generation++;
  stopRetryClock(pane);
  clearTimeout(pane.stable);
  clearTimeout(pane.followTimer);
  pane.closed = true;
  unmirror(pane);
  clearTimeout(pane.probe);
  pane.completion.hide();
  if (pane.id) run(() => invoke('close_session', { id: pane.id }));
  pane.observer.disconnect();
  cancelAnimationFrame(pane.fitFrame);
  pane.pendingFit?.dispose();
  pane.disposeCoords?.();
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
    case 'stop-retry':
      cancelRetry(pane);
      break;
    case 'reconnect':
      if (pane.state !== 'offline') return;
      pane.attempts = 0;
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
      newTab(pane.dev, 'row', pane.wsl, { tmux: pane.tmux });
      break;
    case 'split-rows':
      newTab(pane.dev, 'column', pane.wsl, { tmux: pane.tmux });
      break;
  }
}
