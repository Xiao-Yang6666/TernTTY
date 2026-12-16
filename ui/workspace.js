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
  address,
} from './common.js';
import { active, panes, selectTab } from './sessions.js';
import { dockerPanel } from './docker.js';
import { save } from './appearance.js';
import { openFiles } from './files.js';

export const sameTarget = (a, b) =>
  a &&
  b &&
  a.id === b.id &&
  ['host', 'user', 'port', 'auth', 'key', 'jump'].every((k) => a[k] === b[k]);
export function focusExisting(key, dev) {
  const match = (p) =>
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
  if (watching === p) return;
  if (watching) {
    const { watchId } = watching;
    watching.channel = null;
    if (watchId)
      invoke('monitor', { id: watchId, enabled: false, channel: new Channel() }).catch(() => {});
  }
  watching = p;
  if (!p) return;
  const channel = new Channel();
  p.channel = channel;
  p.watchId = p.id;
  p.sample = null;
  channel.onmessage = (value) => {
    if (p.channel !== channel || p !== watching) return;
    p.sample = value;
    drawReadings(p);
  };
  invoke('monitor', { id: p.id, enabled: true, channel }).catch(() =>
    channel.onmessage({ error: '暂时无法获取指标' }),
  );
}

function drawReadings(p) {
  const el = $('#readings');
  if (!el || p !== active()) return;
  const m = p.sample;
  if (!p.ready || app.prefs.metrics === false) {
    el.innerHTML = '';
    return;
  }
  if (m?.error) {
    el.innerHTML = btn('metrics-retry', 'RefreshCw', m.error + ' · 点击重试', '指标不可用', 'text');
    return;
  }
  const unit = (k) => (k / 1048576).toFixed(1) + ' GB';
  const meter = (name, glyph, value, title) =>
    `<span title="${esc(title)}">${icon(glyph, 14)}${name}<b>${value == null ? '—' : value + '%'}</b><i><em style="width:${value || 0}%"></em></i></span>`;
  el.innerHTML =
    meter('CPU', 'Cpu', m?.cpu, '处理器占用') +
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
export function showDocker(tool, p, float = false) {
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
  if (!float && app.drawer === 'docker' && app.dockerTool === tool.id) return dismissPanel();
  p.panel = 'docker';
  app.drawer = 'docker';
  app.dockerTool = tool.id;
  panel('Docker', '');
  const previous = p.docker;
  if (
    !previous ||
    previous.tool !== tool.id ||
    previous.revision !== tool.revision ||
    previous.id !== p.id ||
    previous.access !== device(p.dev.id).access
  ) {
    const root = document.createElement('div');
    p.docker = {
      root,
      tool: tool.id,
      revision: tool.revision,
      id: p.id,
      access: device(p.dev.id).access,
    };
    p.docker.onAttach = dockerPanel(root, {
      tool,
      id: p.id,
      name: p.dev.name,
      access: device(p.dev.id).access,
    });
  }
  $('#drawer').append(p.docker.root);
  p.docker.onAttach();
  if (float) {
    $('#desk').classList.remove('maximized');
    $('#desk').classList.add('floating');
    updateDock();
    const rect = $('#dock-stack').getBoundingClientRect();
    clampFloat(rect.left, rect.top);
  }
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
          device(p.dev.id)?.access === p.docker.access &&
          sameTarget(p.dev, device(p.dev.id)),
      )
    ) {
      if (p === active() && app.drawer === 'docker') dismissPanel();
      p.docker = null;
    }
}
function clampFloat(left, top) {
  const box = $('#dock-stack');
  box.style.left = Math.max(0, Math.min(left, innerWidth - box.offsetWidth)) + 'px';
  box.style.top = Math.max(0, Math.min(top, innerHeight - box.offsetHeight)) + 'px';
}
window.addEventListener('resize', () => {
  if ($('#desk.floating:not(.maximized)')) {
    const box = $('#dock-stack').getBoundingClientRect();
    clampFloat(box.left, box.top);
  }
});
function initDock(dock) {
  const desk = $('#desk');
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
    const floating = desk.classList.contains('floating');
    if (!floating && e.target.id !== 'dock-grip') return;
    const right = desk.classList.contains('right');
    dock.setPointerCapture(e.pointerId);
    dock.onpointermove = (event) => {
      if (!dock.hasPointerCapture(event.pointerId)) return;
      if (floating)
        clampFloat(box.left + event.clientX - e.clientX, box.top + event.clientY - e.clientY);
      else if (right)
        desk.style.setProperty(
          '--dock-width',
          Math.max(406, Math.min(desk.clientWidth * 0.7, box.right - event.clientX)) + 'px',
        );
      else
        desk.style.setProperty(
          '--dock-height',
          Math.max(
            198,
            Math.min(desk.clientHeight * 0.7, box.bottom - event.clientY - dock.offsetHeight),
          ) + 'px',
        );
    };
    dock.onlostpointercapture = () => {
      dock.onpointermove = null;
    };
  };
}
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
    ? `<div id="dock-grip" title="拖动调整大小"></div>${controls}<span class="push" id="dock-device">${esc(remote.name)}</span>${move}<div data-dock-open>${btn('float-dock', 'PanelsTopLeft', '悬浮面板')}${btn('max-dock', 'Maximize2', '最大化面板')}${btn('dock-close', 'X', '收起面板')}</div>`
    : '';
  if (remote) {
    $('#dock [data-act=add-tunnel]').disabled = !valid;
    initDock(dock);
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
        (p.wsl ? 'WSL' : app.platform && app.platform !== 'windows' ? '本地终端' : 'PowerShell') +
        '</span><div class="push">' +
        tools +
        '</div>'
      : '';
    return;
  }
  el.innerHTML = `<span class="where"><i class="dot ${p.ready ? 'live' : ''}"></i>${esc(p.ready ? address(remote) : p.state === 'offline' ? '已断开' : '正在连接 · ' + remote.name)}</span>
    <div id="readings"></div><div class="line push session-tools">${tools}<span class="dock-shortcuts">${controls}${move}</span></div>`;
  drawReadings(p);
  updateDock();
  $('[data-act=add-tunnel]', el).disabled = !valid;
  if (
    !valid &&
    p.state === 'offline' &&
    ['files', 'tunnels', 'tools', 'docker'].includes(app.drawer)
  )
    closePanel();
  if (valid && !app.drawer && p.panel === undefined && app.prefs.autoFiles === true) {
    p.panel = 'files';
    run(() => openFiles(remote));
  } else if (valid && !app.drawer && p.panel === 'tunnels') showTunnels(p);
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
    '隧道 · ' + p.dev.name,
    `<div class="tunnel-list">
    <div class="line"><small>本地端口转发</small>${btn('add-tunnel', 'Plus', '添加隧道', '添加', 'push')}</div>
    ${
      [...p.tunnels.values()]
        .map(
          (t) => `<div class="forward" data-port="${t.local}">
      <div><strong>127.0.0.1:${t.local} ${icon('ArrowRight', 14)} ${esc(p.dev.name)}:${t.remote}</strong>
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
      const box = $('#dock-stack').getBoundingClientRect();
      clampFloat(box.left, box.top);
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
    (action === 'files' && app.drawer === 'files')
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
    `<p>将本机端口转发到 ${esc(p.dev.name)} 上的本地服务。</p>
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
