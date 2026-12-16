import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow, UserAttentionType } from '@tauri-apps/api/window';
import {
  $,
  app,
  device,
  esc,
  icon,
  panel,
  closePanel,
  toast,
  confirmAction,
  run,
  actionMenu,
} from './common.js';
import { active, panes } from './sessions.js';
import { currentDirectory } from './files.js';
import { sameTarget, showDocker, forgetDocker, syncWorkspace } from './workspace.js';
import { mergeHistory } from './history.js';
import './tools.css';
import { alertRow, result } from './tool-view.js';

const enabled = () => (app.tools || []).filter((t) => t.enabled);
const jobs = new Map();
let redraw, timer;
function read(key) {
  try {
    const values = JSON.parse(localStorage.getItem(key));
    if (Array.isArray(values)) return values;
  } catch {}
  return [];
}
const watched = new Set(read('tool-watch'));
let history = read('tool-alerts');
const jobKey = (tool, key) => tool.id + '/' + tool.revision + '/' + key;
function state(tool, key) {
  const id = jobKey(tool, key);
  if (!jobs.has(id)) jobs.set(id, { hours: 1, last: 0 });
  return jobs.get(id);
}
function targets(tool) {
  const map = new Map();
  if (tool.scopes.includes('local'))
    map.set('local', {
      key: 'local',
      name: app.platform === 'linux' ? '本机 · Linux' : '本机 · Windows',
      id: null,
    });
  if (tool.scopes.includes('window'))
    map.set('window', { key: 'window', name: '当前窗口', id: null });
  for (const p of panes()) {
    if (
      p.ready &&
      p.id &&
      !p.closed &&
      p.dev &&
      tool.scopes.includes(p.dev.id) &&
      sameTarget(p.dev, device(p.dev.id)) &&
      (!map.has(p.dev.id) || (tool.capability === 'docker.containers' && p === active()))
    )
      map.set(p.dev.id, { key: p.dev.id, name: p.dev.name, id: p.id });
  }
  return map;
}
const valid = (t, h) =>
  enabled().some((v) => v.id === t.id && v.revision === t.revision && v.scopes.includes(h.key)) &&
  targets(t).get(h.key)?.id === h.id;
const unread = () =>
  history.filter((row) => !row.read && enabled().some((t) => row.plugin === t.id)).length;
let panelId;
function preferredTarget(tool) {
  const available = targets(tool);
  const selected = app.page === 'term' ? active()?.dev?.id : null;
  return (
    available.get(selected) ||
    available.get('window') ||
    (!selected && available.size === 1 ? available.values().next().value : null)
  );
}
const standalone = (t) => t.capability !== 'docker.containers' && t.presentation === 'window';
export function toolGlyph(t) {
  return (
    {
      'docker.containers': 'Boxes',
      'events.read': 'ShieldCheck',
      'files.clamav': 'ScanLine',
      'sessions.count': 'ChartColumn',
    }[t.capability] || 'PlugZap'
  );
}
function dockDocker(tool, h, float = false) {
  if (!h || !valid(tool, h)) throw Error('请先连接已授权的设备');
  return showDocker(
    tool,
    panes().find((p) => p.id === h.id),
    float,
  );
}
function popOut(tool, h) {
  if (!h || !valid(tool, h)) throw Error('请先连接已授权的设备');
  return invoke('open_plugin_window', { plugin: tool.id, revision: tool.revision, id: h.id });
}
export function renderRail() {
  const rail = $('#plugin-rail');
  rail.onmousedown = (event) => {
    if (event.button === 0 && app.page === 'term') event.preventDefault();
  };
  const tools = enabled();
  rail.hidden = !tools.length;
  if (!tools.length) {
    delete rail.dataset.state;
    rail.replaceChildren();
    return;
  }
  const html = tools
    .map((t) => {
      const count = history.filter((a) => a.plugin === t.id && !a.read).length;
      const title =
        t.name + (standalone(t) ? ' · 独立窗口' : '') + (count ? ' · ' + count + ' 条未读' : '');
      return `<button data-tool="${esc(t.id)}" aria-label="${esc(title)}" title="${esc(title)}" aria-pressed="${panelId === t.id || (app.drawer === 'docker' && app.dockerTool === t.id)}">${icon(toolGlyph(t), 21)}${count ? `<b>${count}</b>` : ''}</button>`;
    })
    .join('');
  if (rail.dataset.state === html) return;
  rail.dataset.state = html;
  rail.innerHTML = `<div>${html}</div><button data-act="plugins" title="管理插件" aria-label="管理插件">${icon('Puzzle', 20)}</button>`;
  for (const b of rail.querySelectorAll('[data-tool]')) {
    const id = b.dataset.tool;
    b.onclick = () => run(() => (panelId === id ? closePanel() : toolsPanel(id)));
    b.oncontextmenu = (e) => {
      e.preventDefault();
      const tool = enabled().find((t) => t.id === id);
      if (!tool) return;
      const h = preferredTarget(tool);
      actionMenu(b, [
        tool.capability === 'docker.containers'
          ? ['detach', '在悬浮面板打开', 'PanelsTopLeft', () => dockDocker(tool, h, true), !h]
          : ['detach', '在独立窗口打开', 'ExternalLink', () => popOut(tool, h), !h],
        [
          'panel',
          tool.capability === 'docker.containers' ? '选择设备' : '在侧面板打开',
          'PanelRightOpen',
          () => toolsPanel(id, true),
        ],
        ['manage', '管理插件', 'Settings2', () => $('[data-act=plugins]', rail).click()],
      ]);
    };
  }
}
function migrateAlerts() {
  const legacy = read('guard-events');
  if (!legacy.length) return;
  const pending = [];
  for (const entry of legacy) {
    if (!entry?.saved || entry.saved <= Date.now() - 7 * 86400000) continue;
    const plugin = entry.source === 'ClamAV' ? 'tern.clam' : 'tern.logs';
    if (app.tools?.some((t) => t.id === plugin)) history.push({ ...entry, plugin });
    else pending.push(entry);
  }
  history = history.sort((a, b) => b.saved - a.saved).slice(0, 50);
  try {
    localStorage.setItem('tool-alerts', JSON.stringify(history));
    localStorage.setItem('guard-events', JSON.stringify(pending));
  } catch {
    toast('无法迁移旧版提醒', true);
  }
}
function persist() {
  renderRail();
  invoke('plugin_badge', { count: unread() }).catch(() => {});
  try {
    localStorage.setItem('tool-alerts', JSON.stringify(history));
    localStorage.setItem('tool-watch', JSON.stringify([...watched]));
  } catch {
    toast('无法保存插件记录', true);
  }
}
export function resetTools() {
  forgetDocker();
  if (app.page === 'term') syncWorkspace();
  clearInterval(timer);
  migrateAlerts();
  const live = new Set(enabled().flatMap((p) => p.scopes.map((key) => jobKey(p, key))));
  for (const id of watched) if (!live.has(id)) watched.delete(id);
  for (const key of jobs.keys()) if (!live.has(key)) jobs.delete(key);
  history = history.filter(
    (row) => row?.saved > Date.now() - 7 * 86400000 && app.tools?.some((t) => t.id === row.plugin),
  );
  persist();
  if (enabled().length) {
    tick();
    timer = setInterval(tick, 15000);
  }
  if (app.drawer === 'tools') closePanel();
}
function tick() {
  const before = history.length;
  history = history.filter((row) => row.saved > Date.now() - 7 * 86400000);
  if (history.length !== before) {
    persist();
    redraw?.();
  }
  for (const t of enabled().filter((t) => t.capability === 'events.read')) {
    for (const h of targets(t).values()) {
      const s = state(t, h.key);
      if (watched.has(jobKey(t, h.key)) && Date.now() - s.last >= 300000) {
        if ([...jobs.values()].filter((job) => job.busy).length >= 3) return;
        void execute(t, h);
      }
    }
  }
}
function record(t, h, items) {
  if (!items.length) return;
  const next = mergeHistory(
    history,
    t.id + '/' + h.key,
    h.name,
    items.map((item) => ({ ...item, plugin: t.id })),
  );
  history = next.history;
  persist();
  if (next.added.length) {
    toast(t.name + ' · ' + h.name + ' · ' + next.added[0].title, true);
    getCurrentWindow()
      .requestUserAttention(UserAttentionType.Critical)
      .catch(() => {});
  }
}
export function windowAlerts({ plugin, revision, scope, id, alerts }) {
  const tool = enabled().find((t) => t.id === plugin && t.revision === revision);
  const target = tool && targets(tool).get(scope);
  if (!target || target.id !== id) return;
  record(tool, target, alerts);
  redraw?.();
}
async function execute(t, h, path = null) {
  const s = state(t, h.key);
  if (s.busy || !valid(t, h)) return;
  const key = jobKey(t, h.key);
  s.busy = true;
  s.last = Date.now();
  s.error = null;
  redraw?.();
  try {
    const view = await invoke('run_plugin', {
      request: {
        plugin: t.id,
        revision: t.revision,
        id: h.id,
        hours: s.hours,
        path,
        total: panes().length,
      },
    });
    if (!valid(t, h)) return;
    const items = [...(view.alerts || [])];
    if (watched.has(key) && view.coverage) {
      if (!view.coverage.length || s.view?.coverage?.some((name) => !view.coverage.includes(name)))
        items.push({
          title: '日志覆盖不足',
          at: view.at || Math.floor(Date.now() / 1000),
          source: '定时检查',
          detail: '请核实相关日志是否可读。',
        });
    }
    s.view = view;
    s.resultPath = path;
    s.at = view.at || Math.floor(Date.now() / 1000);
    s.range = s.hours;
    record(t, h, items);
  } catch (error) {
    if (!valid(t, h)) return;
    s.error = String(error);
    if (watched.has(key))
      record(t, h, [
        {
          title: '定时检查失败',
          at: Math.floor(Date.now() / 1000),
          source: '定时检查',
          detail: '请确认连接与访问权限。',
        },
      ]);
  } finally {
    s.busy = false;
    redraw?.();
  }
}
export function toolsPanel(preferred, forcePanel = false) {
  const tool = enabled().find((t) => t.id === preferred);
  if (!tool) return;
  const target = preferredTarget(tool);
  let selected = target?.key;
  if (tool.capability === 'docker.containers' && target && !forcePanel)
    return dockDocker(tool, target);
  if (standalone(tool) && target && !forcePanel) return popOut(tool, target);
  app.drawer = 'tools';
  const docker = tool.capability === 'docker.containers';
  panel(tool.name, '<div id="tool-panel"></div>');
  $('#drawer [data-act=close-panel]').insertAdjacentHTML(
    'beforebegin',
    `${docker ? '' : `<button class="icon" id="detach-tool" title="在独立窗口打开" aria-label="在独立窗口打开">${icon('ExternalLink')}</button>`}<button class="icon" data-act="plugins" title="管理插件" aria-label="管理插件">${icon('Settings2')}</button>`,
  );

  panelId = tool.id;
  renderRail();
  let signature;
  const draw = () => {
    const available = targets(tool);
    signature = JSON.stringify([...available.values()]);
    const h = available.get(selected) || available.values().next().value;
    selected = h?.key;
    const s = h && state(tool, h.key);
    const root = $('#tool-panel');
    const pos = root.scrollTop;
    const focus =
      $('#scan-path') === document.activeElement ? document.activeElement.selectionStart : null;
    const open = [...root.querySelectorAll('details')].map((d) => d.open);
    const periodic = tool.capability === 'events.read';
    const log = history.filter((a) => a.plugin === tool.id);
    root.innerHTML = `${
      h
        ? `<div class="line tool-controls"><select id="tool-host" aria-label="检查目标">${[...available.values()].map((v) => `<option value="${esc(v.key)}" ${v.key === selected ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}</select>
 ${periodic ? `<select id="tool-hours" aria-label="时间范围" ${s.busy ? 'disabled' : ''}><option value="1">近 1 小时</option><option value="24" ${s.hours === 24 ? 'selected' : ''}>近 24 小时</option></select>` : ''}</div>
 <div class="line tool-controls">${periodic ? `<label class="check"><input type="checkbox" id="tool-watch" ${watched.has(jobKey(tool, h.key)) ? 'checked' : ''}>每 5 分钟检查</label>` : ''}
 <button class="btn primary push" id="tool-run" ${s.busy ? 'disabled' : ''}>${s.busy ? '运行中…' : esc(tool.action)}</button></div>
 ${periodic ? '<small>仅在应用运行且目标可用时定时检查。</small>' : ''}
 ${s.error ? `<p class="tool-warn">${esc(s.error)}${s.view ? ' · 下方为上次结果' : ''}</p>` : ''}
 ${result(tool, s, tool.capability === 'files.clamav' ? currentDirectory(h.key) : '')}`
        : `<section><strong>暂无可用目标</strong><p>请先连接已授权的 SSH 设备，或在插件中心修改设备授权。</p><button class="btn" data-act="plugins">管理插件</button></section>`
    }
 ${log.length ? `<section><div class="line"><strong>最近提醒 · 全部目标</strong><button class="push" id="tool-read">全部已读</button></div><small>本机保存最多 50 条，保留 7 天，可能包含 IP。</small>${log.map(alertRow).join('')}<button id="tool-clear">清空记录</button></section>` : ''}`;
    [...root.querySelectorAll('details')].forEach((d, i) => (d.open = !!open[i]));
    root.scrollTop = pos;
    const pick = tool;
    const detach = () =>
      run(async () => {
        await popOut(tool, h);
        if (panelId === tool.id) closePanel();
      });
    if (!docker) {
      $('#detach-tool').disabled = !h;
      $('#detach-tool').onclick = detach;
    }
    if (log.length) {
      $('#tool-read').onclick = () => {
        for (const a of log) a.read = true;
        persist();
        draw();
      };
      $('#tool-clear').onclick = () =>
        confirmAction('清空插件提醒', '只清空本机中该插件的提醒。', () => {
          history = history.filter((a) => a.plugin !== pick.id);
          persist();
          redraw?.();
        });
    }
    if (!h) return;
    $('#tool-host').onchange = (e) => {
      selected = e.target.value;
      root.replaceChildren();
      draw();
    };
    $('#tool-run').onclick = () => (docker ? run(() => dockDocker(pick, h)) : execute(pick, h));
    if (periodic) {
      $('#tool-hours').onchange = (e) => {
        s.hours = Number(e.target.value);
        void execute(pick, h);
      };
      $('#tool-watch').onchange = (e) => {
        const key = jobKey(pick, h.key);
        if (e.target.checked) {
          watched.add(key);
          void execute(pick, h);
        } else watched.delete(key);
        persist();
      };
    }
    if ($('#scan-start')) {
      $('#scan-path').oninput = (e) => (s.path = e.target.value);
      if (focus != null) {
        $('#scan-path').focus();
        $('#scan-path').setSelectionRange(focus, focus);
      }
      $('#scan-start').onclick = () => {
        const path = $('#scan-path').value.trim();
        if (!path.startsWith('/') || path === '/') return toast('请指定具体的绝对路径', true);
        confirmAction(
          '确认扫描文件',
          h.name +
            ' · ' +
            path +
            '。会占用设备 CPU 和磁盘，扫描结果将交给 ' +
            pick.name +
            ' 分析，文件不会被下载、删除或隔离。',
          () => {
            if (!valid(pick, h) || s.busy) throw Error('请重新选择已连接的设备');
            void execute(pick, h, path);
          },
        );
      };
    }
  };
  redraw = draw;
  const handle = setInterval(() => {
    if (signature !== JSON.stringify([...targets(tool).values()])) draw();
  }, 1500);
  app.cancelPanel = () => {
    clearInterval(handle);
    panelId = null;
    renderRail();
    redraw = null;
  };
  draw();
  if (tool.capability === 'sessions.count' && targets(tool).has('window'))
    void execute(tool, targets(tool).get('window'));
}
