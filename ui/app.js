import { invoke } from '@tauri-apps/api/core';
import { backupPage, leaveBackup } from './backup.js';
import { startUpdates, renderUpdates } from './updates.js';
import themes from './themes.json';
import { save as saveAppearance } from './appearance.js';
const windows = () => !app.platform || app.platform === 'windows';
import '@xterm/xterm/css/xterm.css';
import './style.css';
import { renderRail, resetTools, windowAlerts } from './tools.js';
import { extensionsPage, toggleExtensions, closeExtensions } from './extensions.js';
import { loadAppearance, appearancePage, renderWidgets } from './appearance.js';
import { listen } from '@tauri-apps/api/event';
import {
  $,
  $$,
  app,
  call,
  icon,
  btn,
  esc,
  device,
  dialog,
  field,
  confirmAction,
  modal,
  run,
  toast,
  closePanel,
  address,
} from './common.js';
import {
  active,
  panes,
  newTab,
  openTarget,
  closeTab,
  closePane,
  saveLayout,
  initSessions,
  refreshTerminal,
  selectTab,
  sessionAction,
  showSearch,
} from './sessions.js';
import { securityContent, securityPage, securityAction, queuePanel, poll } from './security.js';
import { tree, bindTree, addDevice, deviceAction } from './devices.js';
import { minimizeDocument } from './document.js';
import { fileAction } from './files.js';
import { syncWorkspace, dismissPanel, workspaceAction } from './workspace.js';
const nameOf = (p) => p?.dev?.name || (p?.wsl ? 'WSL' : windows() ? 'PowerShell' : '本地终端');
export function refreshHome() {
  if (app.page === 'home' && $('#groups')) tree();
}
export function renderBar() {
  leaveBackup();
  const terminal = app.page === 'term';
  const tabScroll = $('#tabs')?.scrollLeft || 0;
  $('#bar').innerHTML = `<div id="tabs">
    <button class="tab-btn ${app.page === 'home' ? 'on' : ''}" data-act="home" title="首页">${icon('House')}首页</button>
    ${app.page === 'security' ? '<button class="tab-btn on" data-act="settings">' + icon('Settings') + '设置</button>' : ''}
    ${app.tabs
      .map(
        (
          tab,
        ) => `<div draggable="true" data-tab="${tab.id}" class="tab-btn ${terminal && tab === app.current ? 'on' : ''}">
      <button data-act="tab" title="${esc(tab.title || nameOf(tab.active))}"><i class="dot ${tab.active.ready ? 'live' : ''}"></i><span>${esc(tab.title || nameOf(tab.active))}</span>${tab.panes.length > 1 ? icon('Columns2', 13) : ''}</button>
      ${tab === app.current && terminal ? btn('rename-tab', 'Pencil', '重命名标签 F2') : ''}${btn('close-tab', 'X', '关闭标签')}</div>`,
      )
      .join('')}</div>
    ${btn('launch', 'Plus', '新建连接 Ctrl Shift T')}`;
  $('#tabs').scrollLeft = tabScroll;
  if (terminal) $('#tabs .on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  for (const el of $$('[data-tab]')) {
    el.ondragstart = (e) => e.dataTransfer.setData('text/plain', el.dataset.tab);
    el.ondragover = (e) => e.preventDefault();
    el.ondrop = (e) => {
      e.preventDefault();
      const source = app.tabs.find((tab) => tab.id === e.dataTransfer.getData('text/plain'));
      const target = app.tabs.find((tab) => tab.id === el.dataset.tab);
      if (!source || source === target) return;
      const index = app.tabs.indexOf(target);
      app.tabs.splice(app.tabs.indexOf(source), 1);
      app.tabs.splice(index, 0, source);
      saveLayout();
      renderBar();
    };
  }
}

export function renderStatus() {
  const p = app.page === 'term' && active();
  const live = panes().filter((p) => p.ready).length;
  renderRail();
  $('#status').innerHTML = `${
    p
      ? `<span>${icon('Terminal', 13)}${p.ready ? (p.dev ? 'SSH' : nameOf(p)) : p.state === 'offline' ? '已断开' : '正在连接'}</span><span>${p.term.cols} × ${p.term.rows}</span><span>UTF-8</span>${btn('complete', 'ListFilter', '命令补全 Alt /', '补全', 'text')}`
      : `<span>TernTTY · v${app.version}</span><span>${app.devices.length} 台设备 · ${live} 个活跃会话</span>`
  }
    <span id="widgets" hidden></span><i class="push"></i><button id="update-hint" hidden></button><button data-act="security"><i class="dot ${app.enabled && !app.error ? 'live' : ''}"></i>MCP ${app.error ? '异常' : app.enabled ? '运行中' : '已暂停'}</button>
    <button data-act="approvals">${icon('Bell', 14)}待审批 ${app.queue.length}</button>
    ${btn('settings', 'Settings', '设置')}`;
  renderWidgets();
  renderUpdates();
}
function launcher() {
  modal.className = 'launcher';
  modal.setAttribute('aria-label', '新建连接');
  modal.innerHTML = `<div class="heading"><h2>新建连接</h2>${btn('cancel', 'X', '关闭')}</div>
    <div class="pick-body"><div class="searchbox">${icon('Search')}<input id="pick-search" autofocus autocomplete="off" placeholder="搜索设备、分组或输入 user@host:port" aria-label="查找连接"></div>
    <div class="pick-actions">
      <button data-pick="local">${icon('SquareTerminal')}${windows() ? 'PowerShell' : '本地终端'}</button>
      ${windows() ? `<button data-pick="wsl">${icon('Terminal')}WSL</button>` : ''}
      <button data-pick="add">${icon('Server')}新建 SSH</button>
    </div>
    <small id="pick-heading"></small><div id="pick-list"></div></div>`;
  const search = $('#pick-search'),
    list = $('#pick-list');
  function draw() {
    const q = search.value.trim().toLowerCase();
    const recent = (app.recent || []).map((item) => device(item.id)).filter(Boolean);
    const matches = q
      ? app.devices.filter((d) =>
          [d.name, app.folders.find((g) => g.id === d.group)?.name, address(d)].some((s) =>
            s?.toLowerCase().includes(q),
          ),
        )
      : recent.length
        ? recent
        : app.devices;
    $('#pick-heading').textContent = q ? '搜索结果' : recent.length ? '最近连接' : '全部设备';
    list.innerHTML =
      matches
        .map((d) => {
          const live = panes().some(
            (p) => !p.closed && p.state !== 'offline' && p.dev?.id === d.id,
          );
          return `<button data-pick="device" data-id="${esc(d.id)}"><i class="dot ${live ? 'live' : ''}"></i><span>${esc(d.name)}</span><small>${esc(address(d))}</small>${live ? '<small class="push">返回会话</small>' : ''}</button>`;
        })
        .join('') ||
      (q
        ? `<button data-pick="quick">${icon('ArrowUpRight')}连接 <span>${esc(search.value.trim())}</span></button>`
        : '<p>暂无连接记录，可以先添加 SSH 设备。</p>');
  }
  search.oninput = draw;
  const handle = (e) => {
    const button = e.target.closest('[data-pick]');
    if (!button) return;
    const kind = button.dataset.pick;
    modal.close();
    if (kind === 'device') {
      const d = device(button.dataset.id);
      if (d) openTarget(d);
    } else if (kind === 'quick') quickConnect(search.value.trim());
    else if (kind === 'add') addDevice('', true);
    else newTab(null, '', kind === 'wsl');
  };
  $('.pick-body').onclick = handle;
  $('.pick-body').onkeydown = (e) => {
    if (e.key === 'Enter' && e.target === search) {
      e.preventDefault();
      $('button', list)?.click();
    }
    if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const items = [search, ...$$('button', list)];
    items[
      (items.indexOf(e.target) + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
    ].focus();
  };
  draw();
  modal.addEventListener('close', () => modal.removeAttribute('aria-label'), { once: true });
  modal.showModal();
  search.focus();
}
function workspace() {
  return `<div class="launch">
    <div class="wordmark"><img src="terntty.png" alt=""><h1>TernTTY</h1></div>
    <form id="quick" class="searchbox">${icon('Search', 18)}
    <input id="search-dev" placeholder="搜索设备、分组或输入 user@host:port" aria-label="搜索或连接" autocomplete="off" spellcheck="false">
    <kbd>Ctrl K</kbd><button title="连接" aria-label="连接">${icon('CornerDownLeft')}</button></form>
    <div class="launch-actions">${btn('add', 'Server', '添加 SSH 设备', '新建 SSH')}
      ${btn('local', 'SquareTerminal', '新建本地终端', windows() ? 'PowerShell' : '本地终端')}
      ${windows() ? btn('wsl', 'Terminal', '新建 WSL 终端', 'WSL') : ''}</div>
    <div class="list-head">
      <button data-act="recent">最近连接</button>
      <button data-act="devices">全部设备 <small>${app.devices.length}</small></button>
      ${btn('stars', 'Star', '仅显示收藏', '', 'push')}${btn('new-group', 'FolderPlus', '新建设备组')}
    </div>
    <div id="groups"></div>
  </div>`;
}
function quickConnect(value) {
  const dev = app.devices.find((d) => [d.name, d.host, address(d)].includes(value));
  if (dev) {
    openTarget(dev);
    return;
  }
  const match = /^(?:([^@\s]+)@)?([\w.-]+)(?::(\d+))?$/.exec(value);
  if (!match) {
    toast('请输入 SSH 别名或 user@host:port', true);
    return;
  }
  addDevice('', true, {
    name: match[2],
    host: match[2],
    port: Number(match[3] || 22),
    user: match[1] || '',
    group: '',
    auth: 'password',
    key: '',
    jump: '',
  });
}

function preferences() {
  const check = (key, title, help, defaultOn = true) =>
    `<label class="pref"><span>${title}<small>${help}</small></span><input type="checkbox" name="${key}" ${(app.prefs[key] ?? defaultOn) ? 'checked' : ''}></label>`;
  $('#security-content').innerHTML = `<div class="prefs">
    <h3>软件更新</h3><div class="pref"><span>TernTTY v${esc(app.version)}<small id="update-state"></small></span><button class="btn" id="update-check">检查更新</button><button class="btn primary" id="update-view" hidden></button></div>
    ${check('autoUpdate', '自动检查更新', '启动后和每隔 24 小时检查应用，在插件中心检查官方插件。不会自动安装。')}
    <h3>启动</h3>
    <label class="pref"><span>登录系统时启动 TernTTY<small>在后台运行，不自动连接 SSH 设备。</small></span><input name="autostart" type="checkbox" disabled></label>
    <label class="pref"><span>启动时开启 MCP<small>下次启动时生效。当前服务可在 MCP 接入中单独启停。</small></span><input name="mcpStart" type="checkbox" ${app.mcpStart ? 'checked' : ''}></label>
    <div class="pref"><span>新手引导<small>选择外观、创建连接或恢复备份。</small></span><button class="btn" id="guide">重新查看</button></div>
    <h3>终端</h3>
    ${check('completion', '命令补全', '输入时显示建议，Alt + / 可随时唤起')}
    ${check('restore', '恢复会话', '启动时重新打开上次的标签和分屏', false)}
    <h3>SSH 工作区</h3>
    ${check('dockRight', '文件和隧道放在右侧', '默认在终端下方，也可通过面板位置按钮随时切换', false)}
    ${check('autoFiles', '自动打开文件', '默认关闭，点击「文件」时加载 SFTP 目录', false)}
    ${check('metrics', '设备性能', '在当前 SSH 会话中每 5 秒读取 Linux 处理器、内存和磁盘用量')}
    <div class="pref"><span>最近连接<small>保留最近 12 个连接，清空记录不会删除设备。</small></span>${btn('clear-recent', 'Trash2', '清空最近连接', '清空')}</div>
    <small>设置自动保存 · 关闭窗口后保留会话，退出托盘程序将断开连接。</small>
  </div>`;
  renderUpdates();
  $('#guide').onclick = welcome;
  const startup = $('[name=autostart]');
  run(async () => {
    startup.checked = await invoke('startup', { enabled: null });
    startup.disabled = false;
  });
  $('.prefs').onchange = (e) =>
    run(async () => {
      const el = e.target;
      const key = el.name;
      const value =
        el.type === 'checkbox' ? el.checked : Math.max(10, Math.min(28, Number(el.value)));
      if (key === 'autostart' || key === 'mcpStart') {
        el.disabled = true;
        try {
          if (key === 'autostart') el.checked = await invoke('startup', { enabled: value });
          else {
            await call('mcp_start', { enabled: value });
            app.mcpStart = value;
          }
        } catch (e) {
          el.checked = !value;
          throw e;
        } finally {
          el.disabled = false;
        }
        return;
      }
      if (key === 'font') el.value = value;
      const prev = app.prefs[key];
      app.prefs[key] = value;
      try {
        await call('prefs', app.prefs);
      } catch (error) {
        app.prefs[key] = prev;
        preferences();
        throw error;
      }
      refreshTerminal();
    });
}
function commands() {
  $('#security-content').innerHTML = `<form id="snippets" class="formsection">
  <p>每行一条常用命令。输入前几个字符或按 Alt + / 补全，再按回车执行。</p>
  <small>命令以明文保存在这台电脑上，请勿填写密码或令牌。</small>
  <label>${windows() ? 'SSH 与 WSL' : 'SSH 与本地终端'}<textarea name="shell" spellcheck="false" placeholder="例如 git status">${esc((app.prefs.shell || []).join('\n'))}</textarea></label>
  <label ${windows() ? '' : 'hidden'}>PowerShell<textarea name="powershell" spellcheck="false" placeholder="例如 Get-Location">${esc((app.prefs.powershell || []).join('\n'))}</textarea></label>
  <div class="line"><button type="submit" class="btn primary push">保存命令</button></div></form>`;
  $('#snippets').onsubmit = (e) => {
    e.preventDefault();
    const data = new FormData(e.target);
    run(async () => {
      const prefs = { ...app.prefs };
      for (const key of ['shell', 'powershell']) {
        const items = [
          ...new Set(
            data
              .get(key)
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean),
          ),
        ];
        if (
          items.length > 100 ||
          items.some((line) => line.length > 500 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(line))
        )
          throw Error('每类最多 100 条，每条最多 500 字且不能包含控制符');
        prefs[key] = items;
      }
      await call('prefs', prefs);
      app.prefs = prefs;
      toast('常用命令已保存');
    });
  };
}
function rename(tab) {
  if (!tab) return;
  dialog(
    '重命名标签',
    field('标签名称', 'title', tab.title || '', nameOf(tab.active)),
    '保存',
    (form) => {
      tab.title = form.get('title').trim().slice(0, 40);
      renderBar();
      saveLayout();
    },
  );
  const input = $('[name=title]', modal);
  input.maxLength = 40;
  input.select();
}
export function render() {
  closeExtensions(false);
  renderBar();
  renderStatus();
  const terminal = app.page === 'term';
  $('#sessions').hidden = !terminal;
  $('#home').hidden = terminal;
  syncWorkspace();
  if (terminal) return;
  $('#home').innerHTML = app.page === 'home' ? workspace() : securityPage();
  if (app.page === 'security') {
    if (app.security === 'general') preferences();
    else if (app.security === 'backup') backupPage();
    else if (app.security === 'appearance') appearancePage();
    else if (app.security === 'extensions') extensionsPage();
    else if (app.security === 'commands') commands();
    else run(securityContent);
    return;
  }
  bindTree();
  tree();
  $('#quick').onsubmit = (e) => {
    e.preventDefault();
    const value = $('#search-dev').value.trim();
    if (value && app.devices.some((d) => [d.name, d.host, address(d)].includes(value)))
      return quickConnect(value);
    const first = $('#groups [data-act=connect],#groups [data-act=resume]');
    if (first) first.click();
    else if (value) quickConnect(value);
  };
}
export async function reload() {
  const snapshot = await call('snapshot');
  Object.assign(app, snapshot);
  app.prefs ||= {};
  loadAppearance();
  resetTools();
  app.recent ??= [
    ...new Set(
      (app.layout || [])
        .flatMap((tab) => tab.ids)
        .filter(Boolean)
        .reverse(),
    ),
  ].map((id) => ({ id }));
  render();
}
export function home(focus = false) {
  closePanel();
  app.page = 'home';
  app.listMode = app.recent?.some((item) => device(item.id) || item.id.startsWith('@'))
    ? 'recent'
    : 'devices';
  app.starsOnly = false;
  render();
  $('#home').scrollTop = 0;
  if (focus) $('#search-dev').focus();
}
async function act(target) {
  const action = target.dataset.act;
  if (
    ['home', 'settings', 'security', 'tab', 'launch', 'plugins'].includes(action) &&
    $('#document-window:not([hidden])')
  )
    minimizeDocument();
  const id = target.closest('[data-id]')?.dataset.id;
  const dev = device(id);
  const tab = app.tabs.find((t) => t.id === target.closest('[data-tab]')?.dataset.tab);

  if (action.startsWith('fs-')) return fileAction(action, target);
  if (
    action.startsWith('sec-') ||
    ['toggle', 'rotate', 'copy-stdio', 'copy-http', 'approve', 'reject'].includes(action)
  )
    return securityAction(action, id);
  switch (action) {
    case 'rename-tab':
      rename(tab);
      break;
    case 'clear-recent':
      confirmAction(
        '清空最近连接',
        '只清空最近连接的列表，已添加的设备和运行中的会话都会保留。',
        async () => {
          await call('clear_recent');
          app.recent = [];
          toast('已清空最近连接');
        },
      );
      break;
    case 'cancel':
      modal.close();
      break;
    case 'home':
      home();
      break;

    case 'launch':
      launcher();
      break;
    case 'recent':
    case 'devices':
      app.listMode = action;
      app.starsOnly = false;
      $('#search-dev').value = '';
      tree();
      break;
    case 'settings':
    case 'security':
      app.security = action === 'settings' ? 'general' : 'connect';
      app.page = 'security';
      closePanel();
      render();
      $('#home').scrollTop = 0;
      break;
    case 'local':
    case 'wsl':
      newTab(null, '', action === 'wsl');
      break;
    case 'resume':
      openTarget(null, target.dataset.key);
      break;
    case 'duplicate':
      newTab(dev);
      break;
    case 'connect':
      if (dev) openTarget(dev);
      break;
    case 'files':
    case 'docker':
    case 'float-dock':
    case 'max-dock':
    case 'move-dock':
    case 'metrics-retry':
    case 'tunnels':
    case 'add-tunnel':
    case 'stop-tunnel':
      return workspaceAction(action, target);
    case 'add':
    case 'edit':
    case 'new-group':
    case 'edit-group':
    case 'subgroup':
    case 'remove-group':
    case 'fold':
    case 'favorite':
    case 'move':
    case 'policy':
    case 'remove-device':
    case 'stars':
    case 'reset-filter':
      await deviceAction(action, target, dev);
      break;
    case 'plugins':
      toggleExtensions();
      break;
    case 'approvals':
      app.drawer === 'queue' ? closePanel() : queuePanel();
      break;
    case 'dock-close':
    case 'close-panel':
      dismissPanel();
      break;
    case 'tab':
      selectTab(tab);
      break;
    case 'close-tab':
      closeTab(tab);
      break;
    default:
      sessionAction(action, target);
  }
}
document.addEventListener('click', (e) => {
  const target = e.target.closest('[data-act]');
  if (target) run(() => act(target));
});
document.addEventListener(
  'keydown',
  (e) => {
    if (modal.open || $('.action-menu')) return;
    const key = e.key.toLowerCase();
    if (e.target.closest('#document-window')) return;
    if ($('#extension-float')) {
      if (key === 'escape') {
        e.preventDefault();
        e.stopPropagation();
        closeExtensions();
        return;
      }
      if (e.target.closest('#extension-float')) return;
    }
    if (key === 'escape' && $('.suggestions:not([hidden])')) return;
    if (key === 'escape' && app.drawer && !e.target.closest('.xterm-helper-textarea')) {
      e.preventDefault();
      e.stopPropagation();
      dismissPanel();
      return;
    }
    if (key === 'f2' && app.page === 'term' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      rename(app.current);
      return;
    }
    if (!e.ctrlKey) return;
    if (key === 'k' && !e.shiftKey && app.page !== 'term') {
      e.preventDefault();
      home(true);
      return;
    }
    if (!e.shiftKey) return;
    const action = {
      p: () => home(true),
      t: launcher,
      k: () => home(true),
      w: () => app.page === 'term' && closePane(active()),
      f: () => app.page === 'term' && showSearch(),
      d: () => app.page === 'term' && newTab(active().dev, 'row', active().wsl),
    }[key];
    if (action) {
      e.preventDefault();
      action();
    }
  },
  true,
);
run(async () => {
  await initSessions();
  await reload();
  startUpdates();

  home();
  await listen('plugin-alerts', ({ payload }) => windowAlerts(payload));
  await listen('queue-updated', () => run(poll));
  if (app.firstRun) welcome();
  if (!app.firstRun && !app.background && app.prefs.restore && Array.isArray(app.layout)) {
    for (const tab of app.layout) {
      let count = 0;
      for (const id of tab.ids) {
        if (id && id !== '@wsl' && !device(id)) continue;
        const opened = newTab(device(id), count++ ? tab.direction : '', id === '@wsl');
        if (opened && tab.title) {
          opened.title = tab.title;
          renderBar();
          saveLayout();
        }
      }
    }
  }
  setInterval(() => run(poll), 3000);
  run(poll);
});
function welcome() {
  dialog(
    '欢迎使用 TernTTY',
    `<section class="welcome">
 <p>先选一个喜欢的配色。你随时可以在设置里切换。</p>
 <div class="welcome-grid">${themes
   .map(
     (t) => `<label style="background:${t.ui.panel};color:${t.ui.text};--tone:${t.ui.accent}">
 <input type="radio" name="theme" value="${t.id}" ${t.id === app.prefs.theme ? 'checked' : ''}>
 <strong>${esc(t.name)}</strong><code>❯ <i>ssh</i> demo</code></label>`,
   )
   .join('')}</div>
 <h3>接下来想做什么？</h3>
 <div class="welcome-actions">${[
   ['device', 'Server', '添加设备'],
   ['local', 'SquareTerminal', '本地终端'],
   ['restore', 'FolderSync', '恢复备份'],
   ['home', 'House', '先看看'],
 ]
   .map(
     ([id, g, l]) =>
       `<label><input type="radio" name="next" value="${id}" ${id === 'device' ? 'checked' : ''}>${icon(g)}${l}</label>`,
   )
   .join('')}</div>
 <small>设备默认不对智能体开放。你可在设置中独立配置开机启动、MCP 和自动备份。</small></section>`,
    '开始使用',
    async (data) => {
      const theme = data.get('theme');
      if (theme && theme !== app.prefs.theme)
        await saveAppearance({ theme, terminalTheme: 'match' });
      await finish();
      const next = data.get('next');
      if (next === 'restore') {
        app.page = 'security';
        app.security = 'backup';
        render();
      } else if (next === 'device') {
        modal.close();
        setTimeout(() => addDevice(), 0);
      } else if (next === 'local') newTab(null, '', false);
      else home();
    },
    true,
  );
  async function finish() {
    if (app.firstRun) {
      await call('welcome_done');
      app.firstRun = false;
    }
  }
  modal.addEventListener('close', () => run(finish), { once: true });
  $('.actions [data-act=cancel]', modal).textContent = '跳过';
}
