import { invoke, Channel } from '@tauri-apps/api/core';
import {
  $,
  app,
  device,
  icon,
  btn,
  esc,
  field,
  dialog,
  panel,
  updateDock,
  closePanel,
  toast,
  run,
  safeEndpoint,
  safeNotice,
  linkStrip,
} from './common.js';
import { active, panes, selectTab, newTab } from './sessions.js';
import { t } from './locale.js';
import { applyDock } from './commands.js';
import { dockerPanel } from './docker.js';
import { save } from './appearance.js';
import { openFiles } from './files.js';
import { editPolicy } from './security.js';

export const sameTarget = (a, b) =>
  a &&
  b &&
  a.id === b.id &&
  ['host', 'user', 'port', 'auth', 'key', 'jump'].every((k) => a[k] === b[k]);
export function focusExisting(key, dev) {
  const match = (p) =>
    !p.resource &&
    !p.closed &&
    p.state !== 'offline' &&
    (dev ? sameTarget(dev, p.dev) : !p.dev && p.wsl === (key === '@wsl'));
  const pane = [active(), ...panes().slice().reverse()].find((p) => p && match(p));
  if (!pane) return false;
  pane.tab.active = pane;
  selectTab(pane.tab);
  return true;
}
let watching;
function watch(p) {
  if (watching === p && (!p || p.watchId === p.id)) return;
  if (watching) {
    const { watchId } = watching;
    watching.channel = null;
    watching.sample = null;
    if (watchId)
      invoke('monitor', { id: watchId, enabled: false, channel: new Channel() }).catch(() => {});
  }
  watching = p;
  if (!p) return;
  const channel = new Channel();
  p.channel = channel;
  p.watchId = p.id;
  p.sample = null;
  p.cpuSamples = [];
  channel.onmessage = (value) => {
    if (p.channel !== channel || p !== watching || p.id !== p.watchId || !p.ready) return;
    if (Number.isFinite(value.cpu)) {
      p.cpuSamples.push(Math.max(0, Math.min(value.cpu, 100)));
      if (p.cpuSamples.length > 12) p.cpuSamples.shift();
    } else p.cpuSamples.length = 0;
    const now = performance.now();
    if (Number.isFinite(value.rx) && Number.isFinite(p.sample?.rx)) {
      const seconds = Math.max(0.01, (now - p.lastRead) / 1000);
      value.up = Math.max(0, (value.tx - p.sample.tx) / seconds);
      value.down = Math.max(0, (value.rx - p.sample.rx) / seconds);
    }
    p.lastRead = now;
    p.sample = value;
    if ($('.metric-card')) detailMetrics(p);
    drawReadings(p);
  };
  invoke('monitor', { id: p.id, enabled: true, channel }).catch(() =>
    channel.onmessage({ error: '暂时无法获取指标' }),
  );
}

// Keep the graph on a fixed 0–100% scale. Switching connections starts a fresh series.
function cpuGraph(series) {
  const points = series
    .map((n, i) => [(i * 44) / (series.length - 1), 15 - n * 0.14].join(','))
    .join(' ');
  return (
    '<svg aria-hidden="true" class="trend" viewBox="0 0 44 16"><polygon points="0,16 ' +
    points +
    ' 44,16" fill="currentColor" opacity=".13"/><polyline points="' +
    points +
    '" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round" fill="none"/></svg>'
  );
}
function detailMetrics(p) {
  const el = $('.metric-card'),
    m = p.sample;
  if (!el || !m) return;
  const gb = (k) => Number.isFinite(k) ? (k / 1048576).toFixed(1) : '—';
  const speed = (v) => (Number.isFinite(v) ? (v / 1048576).toFixed(2) + ' MiB/s' : '—');
  const uptime = Number.isFinite(m.uptime)
    ? Math.floor(m.uptime / 86400) + ' 天 ' + Math.floor((m.uptime % 86400) / 3600) + ' 小时'
    : '—';
  el.innerHTML = `<strong>${esc(m.os || safeEndpoint(p.dev) || 'SSH')}</strong><small>已运行 ${uptime}</small><span>CPU</span><b>${p.cpuSamples?.length > 1 ? cpuGraph(p.cpuSamples) : ''} ${Number.isFinite(m.cpu) ? m.cpu : '—'}%</b><span>内存</span><b>${gb(m.memory)} / ${gb(m.total)} GiB</b><span>根分区</span><b>${gb(m.disk)} / ${gb(m.capacity)} GiB</b><span>网络</span><b>↑ ${speed(m.up)}　↓ ${speed(m.down)}</b><span>SSH 往返</span><b>${Number.isFinite(m.latency) && m.latency > 0 ? Math.max(1, Math.round(m.latency)) + ' ms' : '—'}</b>`;
}
export function drawLink(p) {
  if (p !== active() || !p?.dev || app.page !== 'term') return;
  const slot = $('#ssh-link');
  if (!slot) return;
  const state = p.ready
    ? 'online'
    : p.retry || p.automatic
      ? 'retrying'
      : p.state === 'offline' ? 'offline' : 'connecting';
  const html = linkStrip({ state, latency: p.sample?.error ? null : p.sample?.latency, t });
  if (slot.reading !== html) {
    slot.reading = html;
    slot.innerHTML = html;
  }
}
function drawReadings(p) {
  const el = $('#readings');
  if (!el || p !== active()) return;
  drawLink(p);
  const m = p.sample;
  if (!p.ready || app.prefs.metrics === false) {
    el.innerHTML = '';
    return;
  }
  if (m?.error) {
    $('.metric-card')?.remove();
    el.removeAttribute('tabindex');
    el.removeAttribute('role');
    el.onclick = el.onkeydown = null;
    el.innerHTML = btn('metrics-retry', 'RefreshCw', '指标不可用 · 点击重试', '指标不可用', 'text');
    return;
  }
  el.tabIndex = 0;
  el.setAttribute('role', 'button');
  el.title = '性能详情';
  el.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      el.click();
    }
  };
  el.onclick = () => {
    if ($('.metric-card')) return $('.metric-card').remove();
    if (!p.sample || p.sample.error) return;
    const card = document.createElement('div');
    card.className = 'metric-card';
    card.setAttribute('role', 'region');
    card.setAttribute('aria-label', el.title);
    $('#instruments').append(card);
    detailMetrics(p);
    const box = el.getBoundingClientRect();
    const scale = box.width / el.offsetWidth || 1;
    card.style.left = Math.max(4, Math.min(innerWidth / scale - card.offsetWidth - 4, box.left / scale)) + 'px';
    card.style.top = box.bottom / scale + 4 + 'px';
  };
  const unit = (k) => Number.isFinite(k) ? (k / 1048576).toFixed(1) + ' GB' : '—';
  const meter = (name, glyph, value, title, samples = []) => {
    const percent = Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : null;
    const trend = samples.length > 1;
    const detail = trend
      ? title + ' · 最近 ' + samples.length + ' 次采样 · 峰值 ' + Math.max(...samples) + '%'
      : title;
    const chart = trend
      ? cpuGraph(samples)
      : '<i><em style="width:' + (percent || 0) + '%"></em></i>';
    return (
      '<span title="' +
      esc(detail) +
      '">' +
      icon(glyph, 14) +
      name +
      '<b>' +
      (percent == null ? '—' : percent + '%') +
      '</b>' +
      chart +
      '</span>'
    );
  };
  el.innerHTML =
    meter('CPU', 'Cpu', m?.cpu, '处理器占用', p.cpuSamples) +
    meter(
      '内存',
      'MemoryStick',
      m ? Math.round((m.memory * 100) / m.total) : null,
      m ? unit(m.memory) + ' / ' + unit(m.total) : '内存占用',
    ) +
    meter(
      '磁盘',
      'HardDrive',
      m ? Math.round((m.disk * 100) / m.capacity) : null,
      m ? '根分区 · ' + unit(m.disk) + ' / ' + unit(m.capacity) : '根分区',
    );
}
function dockerFor(p) {
  return app.tools?.find(
    (t) => t.enabled && t.capability === 'docker.containers' && t.scopes.includes(p.dev.id),
  );
}
export function showDocker(tool, p) {
  if (
    !p?.ready ||
    !p.id ||
    !tool?.enabled ||
    !tool.scopes.includes(p.dev.id) ||
    !sameTarget(p.dev, device(p.dev.id))
  )
    return toast('请先连接已授权的设备', true);
  if (app.page !== 'term' || p !== active()) {
    p.tab.active = p;
    selectTab(p.tab);
  }
  if (app.drawer === 'docker' && app.dockerTool === tool.id) return dismissPanel();
  p.panel = 'docker';
  app.drawer = 'docker';
  app.dockerTool = tool.id;
  panel('Docker', '');
  const currentDev = device(p.dev.id);
  const uiAccess = currentDev.ui_access || 'write';
  const previous = p.docker;
  if (
    !previous ||
    previous.tool !== tool.id ||
    previous.revision !== tool.revision ||
    previous.id !== p.id ||
    previous.uiAccess !== uiAccess
  ) {
    const root = document.createElement('div');
    p.docker = {
      root,
      tool: tool.id,
      revision: tool.revision,
      id: p.id,
      uiAccess,
    };
    const dirs = new Map(),
      parent = p.id;
    p.docker.onAttach = dockerPanel(root, {
      workspace: (kind, c) => {
        if (active() !== p || p.id !== parent || !p.ready) return toast('请重新连接设备', true);
        const target = { plugin: tool.id, revision: tool.revision, parent, id: c.id };
        const name = 'Docker · ' + safeNotice(c.name, '容器') + ' @ ' + (safeEndpoint(p.dev) || 'SSH');
        if (kind === 'terminal') {
          const existing = panes().find(
            (x) =>
              x.resource?.target.parent === parent &&
              x.resource.target.id === c.id &&
              x.resource.target.revision === tool.revision &&
              x.resource.target.plugin === tool.id &&
              x.state !== 'offline',
          );
          if (existing) {
            existing.tab.active = existing;
            return selectTab(existing.tab);
          }
          return newTab(null, '', false, { resource: { target, name, host: p.dev } });
        }
        if (!dirs.has(c.id))
          dirs.set(c.id, {
            ...p.dev,
            ui_access: device(p.dev.id)?.ui_access || 'write',
            id: [parent, tool.id, tool.revision, c.id].join(':'),
            name,
            hostDevice: p.dev,
            resource: target,
            back: () => showDocker(tool, p),
          });
        const virtual = dirs.get(c.id);
        p.panel = 'docker';
        return run(() => openFiles(virtual, virtual.files?.path || '/'));
      },
      tool,
      id: p.id,
      name: safeEndpoint(p.dev) || 'SSH',
      deviceId: p.dev.id,
      stars: () => app.prefs['docker-stars']?.[p.dev.id] || [],
      saveStars: (items) =>
        run(() => save({ 'docker-stars': { ...app.prefs['docker-stars'], [p.dev.id]: items } })),
      restore: p.restoreDocker,
      uiAccess,
      onEditPolicy: () => {
        const d = device(p.dev.id);
        if (d) editPolicy(d);
      },
    });
  }
  p.restoreDocker = null;
  $('#drawer').append(p.docker.root);
  p.docker.onAttach();
  app.cancelPanel = p.docker.onAttach.detach;
  p.term.focus();
}
export function forgetDocker() {
  for (const p of panes())
    if (
      p.docker &&
      !app.tools?.some(
        (t) =>
          t.id === p.docker.tool &&
          t.enabled &&
          t.revision === p.docker.revision &&
          t.scopes.includes(p.dev.id) &&
          (device(p.dev.id)?.ui_access || 'write') === p.docker.uiAccess &&
          sameTarget(p.dev, device(p.dev.id)),
      )
    ) {
      if (p === active() && app.drawer === 'docker') dismissPanel();
      p.docker = null;
    }
}
function clampFloat(left, top) {
  const box = $('#dock-stack');
  const scale = box.getBoundingClientRect().width / box.offsetWidth || 1;
  box.style.left = Math.max(0, Math.min(left, innerWidth / scale - box.offsetWidth)) + 'px';
  box.style.top =
    Math.max(0, Math.min(top, $('#dock').getBoundingClientRect().top / scale - box.offsetHeight)) + 'px';
}
function keepPanelVisible() {
  if ($('#desk.floating:not(.maximized)')) {
    const box = $('#dock-stack');
    clampFloat(box.offsetLeft, box.offsetTop);
  }
}
window.addEventListener('resize', keepPanelVisible);
new ResizeObserver(() => {
  keepPanelVisible();
  const desk = $('#desk');
  if (!desk.classList.contains('docked')) return;
  const right = desk.classList.contains('right');
  const grip = $(right ? '#side-grip' : '#dock-grip');
  const fraction = right ? $('#dock-stack').offsetWidth / desk.clientWidth
    : $('#drawer').offsetHeight / desk.clientHeight;
  if (grip && Number.isFinite(fraction)) grip.setAttribute('aria-valuenow', Math.round(fraction * 100));
  $('.file-divider')?.setAttribute('aria-orientation', right ? 'horizontal' : 'vertical');
}).observe($('#dock-stack'));
function initGrip(grip) {
  const desk = $('#desk'), stack = $('#dock-stack');
  const right = grip.id === 'side-grip', floating = grip.id === 'float-grip';
  const key = right ? '--dock-width' : '--dock-height';
  grip.tabIndex = 0;
  grip.setAttribute('role', floating ? 'button' : 'separator');
  grip.setAttribute('aria-controls', 'drawer');
  grip.setAttribute('aria-label', floating ? '方向键移动面板，回车复位' : '方向键调整大小，回车复位');
  if (!floating) grip.setAttribute('aria-orientation', right ? 'vertical' : 'horizontal');
  const reset = () => {
    if (floating) {
      stack.style.left = stack.style.top = '';
    } else {
      desk.style.removeProperty(key);
      localStorage.removeItem(key);
    }
  };
  grip.ondblclick = reset;
  grip.onkeydown = (e) => {
    const step = e.shiftKey ? 48 : 16;
    const x = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
    const y = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
    if (e.key === 'Enter' || e.key === 'Home' || (floating && e.key === ' ')) reset();
    else if (floating && (x || y)) clampFloat(stack.offsetLeft + x, stack.offsetTop + y);
    else if (!floating && (right ? x : y)) {
      const value = right
        ? Math.max(406, Math.min(desk.clientWidth * 0.7, stack.offsetWidth - x))
        : Math.max(198, Math.min(desk.clientHeight * 0.7, $('#drawer').offsetHeight - y));
      desk.style.setProperty(key, value + 'px');
      localStorage.setItem(key, value);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };
}
function initDock(dock) {
  if (!dock.dataset.initialized) {
    dock.dataset.initialized = '1';
    if (dock.id === 'dock') {
      for (const key of ['--dock-width', '--dock-height']) {
        const size = Number(localStorage.getItem(key));
        if (size >= 198 && size < 8192) $('#desk').style.setProperty(key, size + 'px');
      }
    }
  }
  const desk = $('#desk');
  initGrip(dock.id === 'dock' ? $('#dock-grip') : dock);
  dock.onmousedown = (e) => {
    if (e.button === 0) e.preventDefault();
  };
  dock.onpointerdown = (e) => {
    if (
      !app.drawer ||
      e.button !== 0 ||
      desk.classList.contains('maximized') ||
      e.target.closest('button')
    )
      return;
    const box = $('#dock-stack').getBoundingClientRect();
    const scale = desk.getBoundingClientRect().width / desk.offsetWidth;
    const floating = desk.classList.contains('floating');
    if (!['dock-grip', 'float-grip', 'side-grip'].includes(e.target.id)) return;
    const right = desk.classList.contains('right');
    dock.setPointerCapture(e.pointerId);
    dock.onpointermove = (event) => {
      if (!dock.hasPointerCapture(event.pointerId)) return;
      if (floating)
        clampFloat((box.left + event.clientX - e.clientX) / scale, (box.top + event.clientY - e.clientY) / scale);
      else if (right)
        desk.style.setProperty(
          '--dock-width',
          Math.max(406, Math.min(desk.clientWidth * 0.7, (box.right - event.clientX) / scale)) + 'px',
        );
      else
        desk.style.setProperty(
          '--dock-height',
          Math.max(
            198,
            Math.min(desk.clientHeight * 0.7, (box.bottom - event.clientY) / scale - dock.offsetHeight),
          ) + 'px',
        );
    };
    dock.onlostpointercapture = () => {
      dock.onpointermove = null;
      for (const key of ['--dock-width', '--dock-height']) {
        const value = parseFloat(desk.style.getPropertyValue(key));
        if (value) localStorage.setItem(key, value);
      }
    };
  };
}
document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('#readings,.metric-card')) $('.metric-card')?.remove();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !$('.metric-card') || $('dialog[open], .action-menu')) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  $('.metric-card').remove();
  $('#readings')?.focus();
}, true);
let shown;
export function syncWorkspace() {
  const p = app.page === 'term' ? active() : null;
  const remote = p?.dev;
  const changed = p !== shown;
  if (changed && ['files', 'tunnels', 'tools', 'docker'].includes(app.drawer)) closePanel();
  shown = p;
  const valid = remote && p.id && p.ready && sameTarget(remote, device(remote.id));
  watch(valid && app.prefs.metrics !== false ? p : null);
  const dock = $('#dock');
  const docker = valid && dockerFor(p);
  const controls = remote
    ? btn('files', 'FolderOpen', 'SFTP 文件', '文件') +
      btn('tunnels', 'Network', '查看隧道', '隧道' + (p.tunnels.size ? ' ' + p.tunnels.size : '')) +
      (docker ? btn('docker', 'Boxes', 'Docker 容器', 'Docker') : '') +
      btn('add-tunnel', 'Plus', '快速添加隧道')
    : '';
  const move = app.prefs.dockRight
    ? btn('move-dock', 'PanelBottomOpen', '将面板移到底部')
    : btn('move-dock', 'PanelRightOpen', '将面板移到右侧');
  dock.innerHTML = remote
    ? `<div id="dock-grip" title="拖动调整大小"></div>${controls}<span class="push" id="dock-device">${esc(safeEndpoint(remote) || 'SSH')}</span>${move}<div data-dock-open>${btn('float-dock', 'PanelsTopLeft', '悬浮面板')}${btn('max-dock', 'Maximize2', '最大化面板')}${btn('dock-close', 'X', '收起面板')}</div>`
    : '';
  if (remote) {
    $('#dock [data-act=add-tunnel]').disabled = !valid;
    initDock(dock);
    initDock($('#side-grip'));
    initDock($('#float-grip'));
  }
  const el = $('#instruments');
  el.hidden = !p;
  const tools =
    btn('search-term', 'Search', '搜索终端 Ctrl Shift F') +
    btn('split-cols', 'Columns2', '左右分屏') +
    btn('split-rows', 'Rows2', '上下分屏');
  if (!remote) {
    updateDock();
    el.innerHTML = p
      ? '<span class="where">' +
        (p.resource
          ? esc(p.resource.name)
          : p.wsl
            ? 'WSL'
            : app.platform && app.platform !== 'windows'
              ? '本地终端'
              : 'PowerShell') +
        '</span><div class="push">' +
        tools +
        '</div>'
      : '';
    return;
  }
  const endpoint = esc(safeEndpoint(remote) || 'SSH');
  el.innerHTML = `<span class="where tw-mono" translate="no" title="${endpoint}">${endpoint}</span>
    <span id="ssh-link"></span>
    <div id="readings"></div><div class="line push session-tools">${tools}</div>`;
  drawReadings(p);
  updateDock();
  if (
    !valid &&
    p.state === 'offline' &&
    ['files', 'tunnels', 'tools', 'docker'].includes(app.drawer)
  )
    closePanel();
  if (valid && !app.drawer && p.restorePanel) {
    const panel = p.restorePanel;
    delete p.restorePanel;
    if (panel === 'files')
      run(() =>
        openFiles(remote).finally(() => {
          if (active() === p) applyDock(p);
        }),
      );
    if (panel === 'docker' && docker) showDocker(docker, p);
    if (panel === 'tunnels') showTunnels(p);
    if (app.drawer) applyDock(p);
    return;
  }
  if (valid && !app.drawer && p.panel === undefined && app.prefs.autoFiles === true) {
    p.panel = 'files';
    run(() => openFiles(remote));
  } else if (valid && !app.drawer && p.panel === 'docker' && docker && changed)
    showDocker(docker, p);
  else if (valid && !app.drawer && p.panel === 'tunnels') showTunnels(p);
}
export function dismissPanel() {
  if (app.page === 'term' && active() && ['files', 'tunnels', 'docker'].includes(app.drawer))
    active().panel = 'closed';
  closePanel();
  if (app.page === 'term') active()?.term.focus();
}
function showTunnels(p) {
  p.panel = 'tunnels';
  app.drawer = 'tunnels';
  panel(
    '隧道 · ' + (safeEndpoint(p.dev) || 'SSH'),
    `<div class="tunnel-list">
    <div class="line"><small>本地端口转发</small>${btn('add-tunnel', 'Plus', '添加隧道', '添加', 'push')}</div>
    ${
      [...p.tunnels.values()]
        .map(
          (t) => `<div class="forward" data-port="${t.local}">
      <div><strong class="tw-mono" translate="no"><span>127.0.0.1:${t.local}</span>${icon('ArrowRight', 14)}<span title="${esc(safeEndpoint({ ...p.dev, port: t.remote }) || 'SSH')}">${esc(safeEndpoint({ ...p.dev, port: null }) || 'SSH')}</span><span>:${t.remote}</span></strong>
      <small>${t.failed ? '最近一次连接失败，请检查目标服务' : t.connections ? '连接数 ' + t.connections : '本机监听中'}</small></div>
      ${btn('stop-tunnel', 'Square', '停止隧道')}</div>`,
        )
        .join('') || `<div class="empty">${icon('Cable', 24)}暂无隧道</div>`
    }
    <small>仅本机可访问。关闭此 SSH 会话会停止全部隧道。</small></div>`,
  );
}
export async function workspaceAction(action, target) {
  const p = active();
  if (!p?.dev || app.page !== 'term') return;
  if (action === 'docker') return showDocker(dockerFor(p), p);
  if (action === 'float-dock' || action === 'max-dock') {
    const desk = $('#desk');
    if (action === 'float-dock') {
      desk.classList.remove('maximized');
      desk.classList.toggle('floating');
    } else desk.classList.toggle('maximized');
    updateDock();
    if ($('#desk.floating:not(.maximized)')) {
      keepPanelVisible();
    }
    p.term.focus();
    return;
  }
  if (action === 'move-dock') {
    $('#desk').classList.remove('floating', 'maximized');
    try {
      await save({ dockRight: !app.prefs.dockRight });
    } finally {
      syncWorkspace();
    }
    if (app.page === 'term' && active() === p) p.term.focus();
    return;
  }
  if (action === 'metrics-retry') {
    watch(null);
    syncWorkspace();
    return;
  }
  if (action === 'stop-tunnel') {
    const local = Number(target.closest('[data-port]').dataset.port);
    const t = p.tunnels.get(local);
    if (!t) return;
    await invoke('tunnel', { id: p.id, local, remote: null, channel: new Channel() });
    p.tunnels.delete(local);
    if (active() === p && app.drawer === 'tunnels') {
      showTunnels(p);
      syncWorkspace();
    }
    return;
  }
  if (
    (action === 'tunnels' && app.drawer === 'tunnels') ||
    (action === 'files' && app.drawer === 'files' && !$('.resource-bar'))
  ) {
    dismissPanel();
    return;
  }
  if (!sameTarget(p.dev, device(p.dev.id))) return toast('设备信息已变更，请重新连接', true);
  if (action === 'files') {
    p.panel = 'files';
    return openFiles(p.dev);
  }
  if (!p.ready || !p.id) return toast('请等待 SSH 登录完成');
  if (action === 'tunnels') {
    showTunnels(p);
    return;
  }
  const id = p.id;
  dialog(
    '添加本地隧道',
    `<p>将本机端口转发到 ${esc(safeEndpoint(p.dev) || 'SSH')} 上的本地服务。</p>
    <div class="pair">${field('本机端口', 'local', '', '例如 8080', 'number', true)}
    ${field('设备端口', 'remote', '', '例如 80', 'number', true)}</div>
    <small>两端均使用 127.0.0.1，隧道只在当前会话有效。</small>`,
    '开启隧道',
    async (form) => {
      const local = Number(form.get('local')),
        remote = Number(form.get('remote'));
      if (p.id !== id || !p.ready) throw Error('会话已断开');
      const channel = new Channel();
      const t = { local, remote, channel };
      channel.onmessage = (state) => {
        if (p.tunnels.get(local) !== t) return;
        if (state.stopped) {
          p.tunnels.delete(local);
          toast('本地监听已停止', true);
        } else Object.assign(t, state);
        if (p === active() && app.drawer === 'tunnels') showTunnels(p);
      };
      await invoke('tunnel', { id, local, remote, channel });
      if (p.id !== id) return;
      p.tunnels.set(local, t);
      if (active() === p && app.page === 'term') {
        showTunnels(p);
        syncWorkspace();
      }
    },
  );
  for (const input of document.querySelectorAll('#modal input')) {
    input.min = '1';
    input.max = '65535';
  }
  $('#modal input').focus();
}
