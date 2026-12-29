import { t, locale, language } from './locale.js';
import { invoke } from '@tauri-apps/api/core';
import { backupPage, leaveBackup, refreshCredentialWizard } from './backup.js';
import { startUpdates, renderUpdates } from './updates.js';
import themes from './themes.json';
import { save as saveAppearance } from './appearance.js';
const windows = () => !app.platform || app.platform === 'windows';
import '@xterm/xterm/css/xterm.css';
import './style.css';
import './shell.css';
import { renderRail, resetTools, windowAlerts } from './tools.js';
import { extensionsPage, toggleExtensions, closeExtensions } from './extensions.js';
import { uiTheme, loadAppearance, appearancePage, renderWidgets } from './appearance.js';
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
  actionMenu,
  notices,
  modal,
  run,
  toast,
  closePanel,
  safeEndpoint,
  safeNotice,
  copyText,
} from './common.js';
import {
  active,
  detach,
  panes,
  write,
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
  reconcileReconnects,
} from './sessions.js';
import {
  setupSearch,
  hideMcpToken,
  securityContent,
  securityPage,
  securityAction,
  queuePanel,
  poll,
  approvalTtl,
  enableApprovalNotifications,
  openApprovals,
} from './security.js';
import { palette, toggleFocus, restoreTabs } from './commands.js';
import { tree, bindTree, addDevice, deviceAction, environmentBadge, deviceLink, rejectCredentials, hasCredentials, rememberRow } from './devices.js';
import { minimizeDocument, documentBusy, showPending } from './document.js';
import { showTransfers, paintTransfers, hasTransfers } from './transfers.js';
import { fileAction } from './files.js';
import { syncWorkspace, dismissPanel, workspaceAction } from './workspace.js';
const nameOf = (p) =>
  p?.resource?.name || p?.dev?.name || (p?.wsl ? 'WSL' : windows() ? 'PowerShell' : '本地终端');
async function initFrame() {
  if (!['windows', 'macos'].includes(app.platform)) return;
  if (!(await invoke('frame', { action: 'init' }))) return;
  document.documentElement.dataset.frame = app.platform;
  const bar = $('#bar');
  bar.onmousedown = (e) => {
    if (e.button === 0 && !e.target.closest('button,[data-tab]')) {
      e.preventDefault();
      run(() => invoke('frame', { action: e.detail === 2 ? 'maximize' : 'drag' }));
    }
  };
  renderBar();
}
export function refreshHome() {
  if (app.page === 'home' && $('#groups')) tree();
}
export function renderBar() {
  leaveBackup();
  const terminal = app.page === 'term';
  const origin = document.activeElement.closest('#tabs [data-tab]');
  const previousAction = document.activeElement.dataset.act;
  const tabScroll = $('#tabs')?.scrollLeft || 0;
  $('#bar').innerHTML = `<div id="tabs">
    <button class="tab-btn ${app.page === 'home' ? 'on' : ''}" data-act="home" title="首页">${icon('House')}${t('首页')}</button>
    ${app.page === 'security' ? '<button class="tab-btn on" data-act="settings">' + icon('Settings') + t('设置') + '</button>' : ''}
    ${app.tabs
      .map(
        (
          tab,
        ) => `<div draggable="true" data-tab="${tab.id}" class="tab-btn ${terminal && tab === app.current ? 'on' : ''}">
      <button data-act="tab" title="${esc(tab.active.dev ? safeEndpoint(tab.active.dev) : safeNotice(tab.title || nameOf(tab.active)))}">${tab.pinned ? icon('Star', 12) : ''}<i class="dot ${tab.active.ready ? 'live' : ''}"></i><span>${esc(safeNotice(tab.title || nameOf(tab.active)))}</span>${environmentBadge(device(tab.active.dev?.id))}${tab.panes.length > 1 ? icon('Columns2', 13) : ''}</button>
      ${tab === app.current && terminal ? btn('rename-tab', 'Pencil', '重命名标签 F2') : ''}${btn('close-tab', 'X', '关闭标签')}</div>`,
      )
      .join('')}</div>
    ${btn('launch', 'Plus', '新建连接 Ctrl Shift T')}${document.documentElement.dataset.frame === 'windows' ? '<div class="caption push">' + btn('frame-minimize', 'Minus', '最小化') + btn('frame-maximize', 'Square', '最大化或还原') + btn('frame-close', 'X', '关闭到托盘') + '</div>' : ''}`;
  $('#tabs').scrollLeft = tabScroll;
  if (origin && !modal.open) {
    const row = $$('[data-tab]').find((el) => el.dataset.tab === origin.dataset.tab);
    const button = row && $('[data-act="' + previousAction + '"]', row);
    (button || $('#tabs .on [data-act=tab]') || $('#tabs [data-act=home]'))?.focus();
  }
  if (terminal) $('#tabs .on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  for (const el of $$('[data-tab]')) {
    el.oncontextmenu = (e) => {
      e.preventDefault();
      const tab = app.tabs.find((t) => t.id === el.dataset.tab),
        p = tab.active;
      const others = app.tabs.filter((t) => t !== tab && !t.pinned);
      actionMenu($('[data-act=tab]', el), [
        [
          'copy-tab',
          '复制当前终端',
          'Copy',
          () => newTab(p.dev, '', p.wsl, { tmux: p.tmux, resource: p.resource }),
        ],
        [
          'pin-tab',
          tab.pinned ? '取消固定' : '固定标签',
          'Star',
          () => {
            tab.pinned = !tab.pinned;
            app.tabs.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
            saveLayout();
            renderBar();
          },
        ],
        ['detach', '在独立窗口操作', 'ExternalLink', () => detach(p), !p.id],
        ['title', '重命名标签', 'Pencil', () => rename(tab)],
        [
          'others',
          '关闭其他未固定标签',
          'X',
          () =>
            confirmAction('关闭其他标签', '将关闭 ' + others.length + ' 个标签及其隧道。', () => {
              for (const t of others) for (const pane of [...t.panes]) closePane(pane, true);
              selectTab(tab);
            }),
          !others.length,
        ],
        [
          'broadcast',
          '向多个终端发送…',
          'Terminal',
          broadcast,
          panes().filter((p) => p.ready && p.dev).length < 2,
        ],
      ]);
    };
    el.ondblclick = (e) => {
      if (e.target.closest('[data-act=tab]')) toggleFocus();
    };
    el.ondragstart = (e) => e.dataTransfer.setData('text/plain', el.dataset.tab);
    el.ondragend = (e) => {
      if (
        e.dataTransfer.dropEffect === 'none' &&
        (e.clientX < 0 || e.clientY < 0 || e.clientX > innerWidth || e.clientY > innerHeight)
      )
        run(() => detach(app.tabs.find((t) => t.id === el.dataset.tab)?.active));
    };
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

function broadcast() {
  const targets = panes()
    .filter((p) => p.ready && p.dev)
    .map((p) => ({ p, id: p.id, prod: device(p.dev.id)?.environment === 'prod' }));
  dialog(
    '向多个终端发送',
    targets
      .map(
        ({ p, prod }, i) =>
          '<label class="check"><input type="checkbox" name="target" value="' +
          i +
          '">' +
          esc(p.dev.name) +
          ' · ' +
          esc(p.tab.title || safeEndpoint(p.dev)) +
          (prod ? ' · 生产' : '') +
          '</label>',
      )
      .join('') +
      '<label>发送一行并回车<input name="line" autocomplete="off" required></label><small>仅发送本次输入，不同步后续键盘输入。请确认各终端都在等待命令。</small>',
    '发送',
    (form) => {
      const chosen = form.getAll('target').map((i) => targets[i]),
        line = form.get('line');
      if (!chosen.length || !line.trim() || /[\x00-\x1f\x7f]/.test(line))
        throw Error('请选择终端并输入一行文本');
      const submit = () => {
        if (chosen.some(({ p, id }) => p.closed || !p.ready || p.id !== id))
          throw Error('会话已改变，请重新选择');
        for (const { p } of chosen) write(p, line + '\r');
      };
      if (chosen.some((x) => x.prod))
        confirmAction(
          '确认发送到生产环境',
          chosen.map((x) => x.p.dev.name).join('、') + ' · ' + line,
          submit,
        );
      else submit();
    },
  );
}
window.addEventListener('container-alert', (e) => toast(e.detail, true));
export function renderStatus() {
  const p = app.page === 'term' && active();
  const live = panes().filter((p) => p.ready).length;
  renderRail();
  const count = (n) => '<span class="status-count">' + n + '</span>';
  const focused = document.activeElement.closest('#status [data-act]')?.dataset.act;
  $('#status').innerHTML = `${
    p
      ? `<span>${icon('Terminal', 13)}${p.ready ? (p.dev ? 'SSH' : esc(nameOf(p))) : p.state === 'offline' ? '已断开' : '正在连接'}</span><span>${p.term.cols} × ${p.term.rows}</span><span>UTF-8</span>${btn('complete', 'ListFilter', '命令补全 Alt /', '补全', 'text')}`
      : `<span class="version">TernTTY ${app.version}</span><span>${locale() === 'en' ? count(app.devices.length) + ' hosts · ' + count(live) + ' active' : count(app.devices.length) + ' 台设备 · ' + count(live) + ' 个活跃会话'}</span>`
  }
    <span id="widgets" hidden></span><i class="push"></i>${btn('notices', 'History', '通知中心')}${btn('palette', 'Command', '命令面板 Ctrl Shift P')}${btn('transfers', 'FolderSync', '传输任务')}<button id="update-hint" hidden></button><button data-act="security"><i class="dot ${app.enabled && !app.error ? 'live' : ''}"></i>MCP ${app.error ? '异常' : app.enabled ? t('运行中') : t('暂停')}</button>
    <button data-act="approvals">${icon('Bell', 14)}${t('待审批')}<b>${app.queue.length || ''}</b></button>
    ${btn('settings', 'Settings', '设置')}`;
  paintTransfers();
  renderWidgets();
  renderUpdates();
  if (focused) $('#status [data-act="' + focused + '"]')?.focus({ preventScroll: true });
}
function launcher() {
  modal.className = 'launcher';
  modal.setAttribute('aria-label', t('新建连接'));
  modal.innerHTML = `<div class="heading"><h2>${t('新建连接')}</h2>${btn('cancel', 'X', '关闭')}</div>
    <div class="pick-body"><div class="searchbox">${icon('Search')}<input maxlength="512" id="pick-search" autofocus autocomplete="off" placeholder="${t('搜索设备、分组或输入 user@host:port')}" aria-label="查找连接"></div>
    <div class="pick-actions">
      <button data-pick="local">${icon('SquareTerminal')}${windows() ? 'PowerShell' : '本地终端'}</button>
      ${windows() ? `<button data-pick="wsl">${icon('Terminal')}WSL</button>` : ''}
      <button data-pick="add">${icon('Server')}${t('新建 SSH')}</button>
    </div>
    <small id="pick-heading"></small><div id="pick-list"></div></div>`;
  const search = $('#pick-search'),
    list = $('#pick-list');
  function draw() {
    if (rejectCredentials(search)) {
      list.replaceChildren();
      $('#pick-heading').textContent = t('请勿在连接地址中包含密码');
      return;
    }
    const q = search.value.trim().toLowerCase();
    const recent = (app.recent || []).map((item) => device(item.id)).filter(Boolean);
    const matches = q
      ? app.devices.filter((d) =>
          [d.name, app.folders.find((g) => g.id === d.group)?.name, safeEndpoint(d)].some((s) =>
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
          const endpoint = safeEndpoint(d);
          return `<button data-pick="device" data-id="${esc(d.id)}" title="${esc(endpoint)}">
            <span>${esc(safeNotice(d.name, endpoint))}</span>${environmentBadge(d)}
            <small class="tw-mono" translate="no">${esc(endpoint)}</small>${deviceLink(d)}</button>`;
        })
        .join('') ||
      (q
        ? `<button data-pick="quick">${icon('ArrowUpRight')}${t('连接')} <span>${esc(safeEndpoint(search.value.trim()))}</span></button>`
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
    if (e.isComposing) return;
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
// Keep the original 21 flight paths. The theme supplies the ink at paint time.
const flightLines = Array.from(
  { length: 21 },
  (_, i) =>
    `<path d="M0 ${49 + i * 0.7} C100 ${47 - i * 1.6} 142 ${98 - i * 1.1} 238 ${46 - i * 0.75} S340 ${4 + i * 4} 460 ${31 + i * 1.6}"/>`,
).join('');
function workspace() {
  return `<div class="launch">
    <div class="wordmark">
      <img src="terntty.png" width="40" height="40" alt="">
      <h1 translate="no">TernTTY</h1>
      <svg class="flight" aria-hidden="true" viewBox="0 0 460 92" preserveAspectRatio="none">
        <defs>
          <linearGradient id="flight-ink" gradientUnits="userSpaceOnUse" x2="460">
            <stop stop-color="var(--tw-status-info)"/>
            <stop offset=".45" stop-color="var(--tw-accent-text)"/>
            <stop offset="1" stop-color="var(--tw-accent)"/>
          </linearGradient>
        </defs>
        <g id="flight-lines" stroke="url(#flight-ink)">${flightLines}</g>
        <use href="#flight-lines"/>
      </svg>
    </div>
    <form id="quick" class="searchbox">${icon('Search', 18)}
    <input maxlength="512" id="search-dev" placeholder="${t('搜索设备、分组或输入 user@host:port')}" aria-label="搜索或连接" autocomplete="off" spellcheck="false">
    <kbd>${app.platform === 'macos' ? '⌘ K' : 'Ctrl K'}</kbd><button title="连接" aria-label="连接">${icon('CornerDownLeft')}</button></form>
    <div class="launch-actions">${btn('add', 'Server', '添加 SSH 设备', '新建 SSH', 'primary')}
      ${btn('local', 'SquareTerminal', '新建本地终端', windows() ? 'PowerShell' : '本地终端')}
      ${windows() ? btn('wsl', 'Terminal', '新建 WSL 终端', 'WSL') : ''}</div>
    <div class="list-head">
      <div class="device-switch"><button data-act="recent">${t('最近连接')}</button>
      <button data-act="devices">${t('全部设备')} <small>${app.devices.length}</small></button></div>
      ${btn('spaces', 'FolderOpen', '工作空间', '', 'push')}
      ${btn('stars', 'Star', '仅显示收藏', '', '')}${btn('new-group', 'FolderPlus', '新建设备组')}
    </div>
    <div id="groups"></div>
  </div>`;
}
function quickConnect(value) {
  if (hasCredentials(value)) return toast(t('请勿在连接地址中包含密码'), true);
  const dev = app.devices.find((d) => [d.name, d.host, safeEndpoint(d)].includes(value));
  if (dev) {
    openTarget(dev);
    return;
  }
  const match = /^(?:([^:@\s]+)@)?([\w.-]+)(?::(\d+))?$/.exec(value);
  if (!match || !safeEndpoint(value)) {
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
  const ttl = approvalTtl();
  const ttlChoices = [...new Set([30, 60, 90, 120, 180, 240, 300, ttl])].sort((a, b) => a - b);
  const check = (key, title, help, defaultOn = true) =>
    `<label class="pref"><span>${t(title)}<small>${help}</small></span><input type="checkbox" name="${key}" ${(app.prefs[key] ?? defaultOn) ? 'checked' : ''}></label>`;
  $('#security-content').innerHTML = `<div class="prefs general-prefs">
    <label class="pref"><span>语言 · Language<small>英文预览仅覆盖主要操作，部分说明和插件仍显示中文。</small></span><select name="language"><option value="zh-CN">简体中文</option><option value="en" ${locale() === 'en' ? 'selected' : ''}>English · Preview</option></select></label>
    <label class="pref"><span>${t('界面缩放')}</span><select name="scale">${[90, 100, 110, 125, 150].map((n) => '<option value="' + n + '" ' + (n === (app.prefs.scale || 100) ? 'selected' : '') + '>' + n + '%</option>').join('')}</select></label>
    ${check('highContrast', '高对比度', '提高次要文字、边界和键盘焦点的可见性', false)}
    <div class="pref"><span>帮助与反馈<small>仅复制版本、平台、会话数量和功能状态，可先预览。</small></span><div class="pref-actions"><button class="btn" id="diagnostics">诊断信息</button><button class="btn" id="shortcuts">${t('快捷键')}</button></div></div>
    <h3>${t('软件更新')}</h3><div class="pref"><span>TernTTY v${esc(app.version)}<small id="update-state"></small></span><div class="pref-actions"><button class="btn" id="update-check">${t('检查更新')}</button><button class="btn primary" id="update-view" hidden></button></div></div>
    ${check('autoUpdate', '自动检查更新', '启动后和每隔 24 小时检查应用，在插件中心检查官方插件。不会自动安装。')}
    <h3>${t('启动')}</h3>
    <label class="pref"><span>${t('登录系统时启动 TernTTY')}<small>在后台运行，不自动连接 SSH 设备。</small></span><input name="autostart" type="checkbox" disabled></label>
    <label class="pref"><span>${t('启动时开启 MCP')}<small>下次启动时生效。当前服务可在 MCP 接入中单独启停。</small></span><input name="mcpStart" type="checkbox" ${app.mcpStart ? 'checked' : ''}></label>
    <div class="pref"><span>${t('新手引导')}<small>选择外观、创建连接或恢复备份。</small></span><button class="btn" id="guide">${t('重新查看')}</button></div>
    <h3>${t('终端')}</h3>
    ${check('completion', '命令补全', '输入时显示建议，Alt + / 可随时唤起')}
    ${check('autoReconnect', '网络断开后重连', '已登录的 SSH 会话意外断开后最多尝试三次，认证失败时停止')}
    ${check('restore', '恢复会话', '启动时重新打开上次的标签和分屏', false)}
    <h3>${t('SSH 工作区')}</h3>
    ${check('dockRight', '文件和隧道放在右侧', '默认在终端下方，也可通过面板位置按钮随时切换', false)}
    ${check('autoFiles', '自动打开文件', '默认关闭，点击「文件」时加载 SFTP 目录', false)}
    ${check('metrics', '设备性能', '在当前 SSH 会话中每 5 秒读取 Linux 处理器、内存和磁盘用量')}
    <div class="pref"><span>最近连接<small>保留最近 12 个连接，清空记录不会删除设备。</small></span>${btn('clear-recent', 'Trash2', '清空最近连接', '清空')}</div>
    <h3>MCP 审批</h3>
    <label class="pref"><span>审批等待时间<small id="approval-ttl-help">后续请求将在 ${ttl} 秒后超时。</small></span><select name="approvalTtl" aria-describedby="approval-ttl-help">${ttlChoices.map((n) => `<option value="${n}" ${n === ttl ? 'selected' : ''}>${n} 秒</option>`).join('')}</select></label>
    <div class="pref"><span>审批通知<small>有新的 MCP 请求时显示系统通知。</small></span><button type="button" class="btn" id="approval-notifications">启用审批通知</button></div>
    <small>设置自动保存 · 关闭窗口后保留会话，退出托盘程序将断开连接。</small>
  </div>`;
  renderUpdates();
  $('#approval-notifications').onclick = () => run(enableApprovalNotifications);
  $('#diagnostics').onclick = () => {
    const info = JSON.stringify(
      {
        version: app.version,
        platform: app.platform,
        language: locale(),
        sessions: panes().length,
        connected: panes().filter((p) => p.ready).length,
        tools: app.tools?.length,
        mcp: !!app.enabled,
        pendingTransfers: hasTransfers(),
        unsaved: documentBusy(),
      },
      null,
      2,
    );
    dialog('诊断信息预览', '<pre>' + esc(info) + '</pre>', '复制', () =>
      copyText(info, '已复制诊断信息'),
    );
  };
  $('#shortcuts').onclick = () => {
    const keys = {
      p: '命令面板',
      j: '专注模式',
      t: '新建连接',
      k: '返回首页',
      w: '关闭终端',
      f: '终端搜索',
      d: '左右分屏',
    };
    dialog(
      '自定义快捷键',
      '<small>Ctrl / ⌘ + Shift + 字母，清空后恢复默认</small>' +
        Object.entries(keys)
          .map(
            ([key, label]) =>
              '<label class="pref">' +
              t(label) +
              '<input style="width:72px" maxlength="1" name="' +
              key +
              '" value="' +
              esc(app.prefs.shortcuts?.[key] || key) +
              '"></label>',
          )
          .join(''),
      '保存',
      async (f) => {
        const shortcuts = Object.fromEntries(
          Object.keys(keys).map((k) => [k, f.get(k).toLowerCase() || k]),
        );
        const letters = Object.values(shortcuts);
        if (
          letters.some((x) => !/[a-z]/.test(x) || ['c', 'v'].includes(x)) ||
          new Set(letters).size !== letters.length
        )
          throw Error('请选择不重复的英文字母，C 和 V 保留给剪贴板');
        await saveAppearance({ shortcuts });
        renderBar();
        renderStatus();
        syncWorkspace();
      },
    );
  };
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
      if (key === 'scale' || key === 'highContrast')
        return saveAppearance({ [key]: key === 'scale' ? Number(el.value) : el.checked });
      if (key === 'language') {
        await saveAppearance({ language: el.value });
        language(el.value);
        render();
        return;
      }
      if (key === 'approvalTtl') {
        const previous = approvalTtl();
        const value = Number(el.value);
        const help = $('#approval-ttl-help');
        el.disabled = true;
        try {
          if (!Number.isInteger(value) || value < 30 || value > 300)
            throw Error('审批等待时间应在 30 到 300 秒之间');
          await call('prefs', { ...app.prefs, approvalTtl: value });
          app.prefs.approvalTtl = value;
          help.textContent = '后续请求将在 ' + value + ' 秒后超时。';
        } catch (error) {
          el.value = previous;
          throw error;
        } finally {
          el.disabled = false;
        }
        return;
      }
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
      const previous = app.prefs[key];
      if (key !== 'autoReconnect') app.prefs[key] = value;
      try {
        await call('prefs', { ...app.prefs, [key]: value });
        app.prefs[key] = value;
      } catch (error) {
        app.prefs[key] = previous;
        preferences();
        throw error;
      }
      if (key === 'autoReconnect') reconcileReconnects();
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
  const keyboardTab = document.activeElement.closest('#tabs, .action-menu');
  dialog(
    '重命名标签',
    field('标签名称', 'title', tab.title || '', nameOf(tab.active)),
    '保存',
    (form) => {
      tab.title = form.get('title').trim().slice(0, 40);
      modal.close();
      renderBar();
      saveLayout();
      if (keyboardTab)
        $('#tabs [data-tab="' + CSS.escape(tab.id) + '"] [data-act=tab]')?.focus();
      return false;
    },
  );
  const input = $('[name=title]', modal);
  input.maxLength = 40;
  input.select();
}
export function render() {
  hideMcpToken();
  closeExtensions(false);
  renderBar();
  renderStatus();
  const terminal = app.page === 'term';
  $('#sessions').hidden = !terminal;
  $('#home').hidden = terminal;
  syncWorkspace();
  if (terminal) return;
  const restoreRow = rememberRow();
  $('#home').innerHTML = app.page === 'home' ? workspace() : securityPage();
  if (app.page === 'security') {
    setupSearch();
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
  restoreRow?.();
  $('#quick').onsubmit = (e) => {
    e.preventDefault();
    const input = $('#search-dev');
    if (rejectCredentials(input)) return;
    const value = input.value.trim();
    if (!value) return;
    if (app.devices.some((d) => [d.name, d.host, safeEndpoint(d)].includes(value)))
      return quickConnect(value);
    const first = $('#groups [data-act=connect],#groups [data-act=resume]');
    if (first) first.click();
    else quickConnect(value);
  };
}
export async function reload() {
  const snapshot = await call('snapshot');
  // Only the queue poll owns approval state and notification deduplication.
  const { queue: _queue, ...state } = snapshot;
  Object.assign(app, state);
  app.prefs ||= {};
  const legacy = {};
  if (!app.prefs.language) legacy.language = locale();
  const readLegacy = (key) => {
    try {
      const values = JSON.parse(localStorage.getItem(key));
      return Array.isArray(values) ? values : [];
    } catch {
      return [];
    }
  };
  if (!app.prefs.workspaces) legacy.workspaces = readLegacy('workspaces');
  for (const key of ['directories', 'docker-stars']) {
    if (app.prefs[key]) continue;
    legacy[key] = Object.fromEntries(
      app.devices
        .map(({ id }) => [id, readLegacy(key + ':' + id)])
        .filter(([, values]) => values.length),
    );
  }
  if (Object.keys(legacy).length) {
    Object.assign(app.prefs, legacy);
    await call('prefs', app.prefs);
  }
  language(app.prefs.language);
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
  reconcileReconnects();
  refreshCredentialWizard();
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

  if (action.startsWith('frame-')) return invoke('frame', { action: action.slice(6) });
  if (action.startsWith('fs-')) return fileAction(action, target);
  if (
    action.startsWith('sec-') ||
    ['toggle', 'rotate', 'reveal-token', 'copy-token', 'copy-stdio', 'copy-http', 'approve', 'reject'].includes(action)
  )
    return securityAction(action, id);
  switch (action) {
    case 'notices':
      return dialog(
        '通知中心',
        notices
          .map(
            (n) =>
              '<p class="break ' +
              (n.failed ? 'danger' : '') +
              '"><small>' +
              new Date(n.at).toLocaleTimeString() +
              '</small> ' +
              esc(n.message) +
              '</p>',
          )
          .join('') || '<p>本次运行暂无通知</p>',
        '清空',
        () => {
          notices.length = 0;
        },
      );
    case 'palette':
      return palette();
    case 'spaces':
      return palette('spaces');
    case 'transfers':
      return showTransfers();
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
    case 'device-more':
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
      if (app.drawer === 'queue') closePanel();
      else if (modal.matches('.home-queue[open]')) modal.close();
      else await openApprovals();
      break;
    case 'dock-close':
    case 'close-panel':
      dismissPanel();
      break;
    case 'tab':
      selectTab(tab);
      break;
    case 'close-tab': {
      const fromKeyboard = target.matches(':focus-visible');
      const index = app.tabs.indexOf(tab);
      const neighbor = app.tabs[index + 1] || app.tabs[index - 1];
      closeTab(tab);
      // selectTab schedules terminal focus on the next frame. Keep keyboard
      // navigation in the strip only when the close originated there.
      const restore = () => {
        if (!fromKeyboard || app.tabs.includes(tab)) return;
        requestAnimationFrame(() => {
          if (modal.open || !document.activeElement.matches('body, #tabs button, .xterm-helper-textarea')) return;
          const row = $$('[data-tab]').find((el) => el.dataset.tab === neighbor?.id);
          (row ? $('[data-act=tab]', row) : $('#tabs [data-act=home]'))?.focus();
        });
      };
      if (modal.open) modal.addEventListener('close', restore, { once: true });
      else restore();
      break;
    }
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
    if (e.isComposing || modal.open || $('.action-menu')) return;
    const key = e.key.toLowerCase();
    if (
      key === 'escape' &&
      document.body.classList.contains('focused') &&
      !e.target.closest('.find') &&
      !$('.suggestions:not([hidden])')
    ) {
      e.preventDefault();
      e.stopPropagation();
      toggleFocus();
      return;
    }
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
    if (!e.ctrlKey && !(app.platform === 'macos' && e.metaKey && (e.shiftKey || key === 'k' || key === ',')))
      return;
    if (key === ',' && !e.shiftKey) {
      e.preventDefault();
      app.security = 'general';
      app.page = 'security';
      closePanel();
      render();
      $('#home').scrollTop = 0;
      return;
    }
    if (key === 'k' && !e.shiftKey && app.page !== 'term') {
      e.preventDefault();
      home(true);
      return;
    }
    if (!e.shiftKey) return;
    const shortcuts = {
      p: () => palette(),
      j: toggleFocus,
      t: launcher,
      k: () => home(true),
      w: () => app.page === 'term' && closePane(active()),
      f: () => app.page === 'term' && showSearch(),
      d: () => app.page === 'term' && newTab(active().dev, 'row', active().wsl),
    };
    const binding = Object.keys(shortcuts).find((k) => (app.prefs.shortcuts?.[k] || k) === key);
    const action = shortcuts[binding];
    if (action) {
      e.preventDefault();
      e.stopPropagation();
      action();
    }
  },
  true,
);
run(async () => {
  await initSessions();
  await reload();
  run(initFrame);
  startUpdates();

  home();
  let pending = false;
  window.addEventListener('work-change', () => {
    const value = hasTransfers() || documentBusy();
    if (value === pending) return;
    pending = value;
    run(() => invoke('work_pending', { pending: value }));
  });
  await listen('quit-request', () =>
    run(async () => {
      if (!documentBusy() && !hasTransfers() && !modal.open) return invoke('quit_confirmed');

      if (modal.open) return toast('请先完成或取消当前操作');
      const docs = documentBusy();
      dialog(
        '退出前还有未完成的工作',
        docs
          ? '有未保存或正在读写的文档，请处理后再退出。'
          : '传输仍在进行，请等待完成或在任务中心取消。',
        docs ? '返回文档' : '查看传输',
        () => {
          if (docs) showPending();
          else if (!$('#transfer-center')) showTransfers();
        },
      );
    }),
  );
  await listen('plugin-alerts', ({ payload }) => windowAlerts(payload));
  await listen('queue-updated', () => run(poll));
  await listen('open-approvals', ({ payload }) =>
    run(() => openApprovals(payload && typeof payload === 'object' ? payload.id : payload)),
  );
  if (app.firstRun) welcome();
  if (!app.firstRun && !app.background && app.prefs.restore && Array.isArray(app.layout)) {
    await restoreTabs(app.layout);
  }
  setInterval(() => run(poll), 3000);
  run(poll);
});
function welcome() {
  dialog(
    '欢迎使用 TernTTY',
    `<section class="welcome">
 <p>${app.prefs.followSystem ? '当前跟随系统外观。选择其他配色后将固定使用该主题。' : '先选一个喜欢的配色，之后可以在设置中切换为跟随系统。'}</p>
 <div class="welcome-grid">${themes
   .map(
     (t) => `<label style="background:${t.ui.panel};color:${t.ui.text};--tone:${t.ui.accent}">
 <input type="radio" name="theme" value="${t.id}" ${t.id === uiTheme().id ? 'checked' : ''}>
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
      if (theme && theme !== uiTheme().id) await saveAppearance({ theme, terminalTheme: 'match' });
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
      if (app.prefs.followSystem) await saveAppearance({ followSystem: true });
      await call('welcome_done');
      app.firstRun = false;
    }
  }
  modal.addEventListener('close', () => run(finish), { once: true });
  $('.actions [data-act=cancel]', modal).textContent = '跳过';
}
