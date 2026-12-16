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
  closePanel,
  toast,
  run,
  address,
} from './common.js';
import { active, panes, selectTab } from './sessions.js';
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
let shown;
export function syncWorkspace() {
  const p = app.page === 'term' ? active() : null;
  const remote = p?.dev;
  const changed = p !== shown;
  if (changed && ['files', 'tunnels', 'tools'].includes(app.drawer)) closePanel();
  shown = p;
  const valid = remote && p.id && p.ready && sameTarget(remote, device(remote.id));
  watch(valid && app.prefs.metrics !== false ? p : null);
  const el = $('#instruments');
  el.hidden = !p;
  const tools =
    btn('search-term', 'Search', '搜索终端 Ctrl Shift F') +
    btn('split-cols', 'Columns2', '左右分屏') +
    btn('split-rows', 'Rows2', '上下分屏');
  if (!remote) {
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
    <div id="readings"></div><div class="line push session-tools">${tools}<i class="separator"></i>
    ${valid && app.tools?.some((t) => t.enabled && t.capability === 'docker.containers' && t.scopes.includes(remote.id)) ? btn('docker', 'Server', 'Docker 容器', 'Docker') : ''}
    ${btn('files', 'FolderOpen', 'SFTP 文件', '文件')}
    ${btn('tunnels', 'Network', '查看隧道', '隧道' + (p.tunnels.size ? ' ' + p.tunnels.size : ''))}
    ${btn('add-tunnel', 'Plus', '快速添加隧道')}</div>`;
  drawReadings(p);
  $('[data-act=files]', el).setAttribute('aria-pressed', String(app.drawer === 'files'));
  $('[data-act=add-tunnel]', el).disabled = !valid;
  if (!valid && p.state === 'offline' && ['files', 'tunnels', 'tools'].includes(app.drawer))
    closePanel();
  if (valid && !app.drawer && p.panel === undefined && app.prefs.autoFiles === true) {
    p.panel = 'files';
    run(() => openFiles(remote));
  } else if (valid && !app.drawer && p.panel === 'tunnels') showTunnels(p);
}
export function dismissPanel() {
  if (app.page === 'term' && active() && ['files', 'tunnels'].includes(app.drawer))
    active().panel = 'closed';
  closePanel();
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
