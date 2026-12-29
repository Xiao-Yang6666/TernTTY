import { t } from './locale.js';
import {
  $,
  $$,
  app,
  esc,
  icon,
  btn,
  modal,
  run,
  toast,
  device,
  safeEndpoint,
  safeNotice,
  field,
  dialog,
  confirmAction,
  updateDock,
  shortcutTitle,
  closePanel,
} from './common.js';
import { active, newTab, openTarget, selectTab, saveLayout } from './sessions.js';
import { save } from './appearance.js';
import { fileState } from './file-panes.js';
import { syncWorkspace } from './workspace.js';
import { minimizeDocument } from './document.js';
import './commands.css';

const spaces = () => app.prefs.workspaces || [];
const store = (items) => save({ workspaces: items });
export function toggleFocus() {
  if (app.page !== 'term') return;
  const on = document.body.classList.toggle('focused');
  if (on) {
    minimizeDocument();
    closePanel();
  }
  active()?.term.focus();
  if (on) toast(shortcutTitle('专注模式 · 按 Esc 或 Ctrl Shift J 退出'));
  else if ($('#toast').textContent.startsWith('专注模式')) $('#toast').hidden = true;
}
export function saveSpace() {
  if (!app.tabs.length) return toast('请先打开会话');
  dialog(
    '保存工作空间',
    field('名称', 'name', '', '例如 圆和项目', 'text', true) +
      '<small>保存标签、分屏、设备引用、远程目录和容器标签。恢复时会连接设备，日志、编辑草稿和隧道不会保存。</small>',
    '保存',
    async (form) => {
      const name = form.get('name').trim();
      if (!name || name.length > 48 || /[\x00-\x1f]/.test(name))
        throw Error('请输入 1 到 48 个字符的名称');
      if (spaces().length >= 200 || app.tabs.length > 100)
        throw Error('最多 200 个工作空间，每个最多 100 个标签');
      if (spaces().some((x) => x.name === name)) throw Error('已有同名工作空间，请换个名称');
      const desk = $('#desk'),
        box = $('#dock-stack');
      const tabs = app.tabs
        .filter((t) => !t.panes.some((p) => p.resource))
        .map((t) => ({
          direction: t.direction,
          title: t.title,
          pinned: t.pinned,
          selected: t === app.current,
          active: t.panes.indexOf(t.active),
          panes: t.panes.map((p) => ({
            id: p.dev?.id || (p.wsl ? '@wsl' : ''),
            tmux: p.tmux,
            path: p.files?.path,
            split: p.files?.split,
            grid: p.files?.grid,
            panel: p.panel,
            docker: p.docker?.onAttach.snapshot?.() || p.restoreDocker,
          })),
        }));
      const size = ['--dock-width', '--dock-height'].map((k) => desk.style.getPropertyValue(k));
      await store([
        {
          name,
          tabs,
          size,
          right: !!app.prefs.dockRight,
          float: desk.classList.contains('floating'),
          max: desk.classList.contains('maximized'),
          box: [box.style.left, box.style.top, box.style.width, box.style.height],
        },
        ...spaces(),
      ]);
      toast('已保存 · ' + name);
    },
  );
}
export async function restoreTabs(tabs, named = false) {
  let selected,
    missing = 0;
  const order = [];
  for (const t of tabs) {
    const items = t.panes || t.ids.map((id, i) => ({ id, tmux: t.tmux?.[i] }));
    let tab;
    const reusable =
      named &&
      app.tabs.find(
        (x) =>
          !x.spaceUsed &&
          x.panes.length === items.length &&
          x.panes.every(
            (p, i) =>
              !p.resource &&
              p.state !== 'offline' &&
              (p.dev?.id || (p.wsl ? '@wsl' : '')) === items[i].id &&
              !!items[i].tmux === p.tmux,
          ),
      );
    for (const [i, item] of items.entries()) {
      const { id } = item;
      if (
        (id && id !== '@wsl' && !device(id)) ||
        (id === '@wsl' && app.platform && app.platform !== 'windows')
      ) {
        missing++;
        continue;
      }
      tab = reusable || newTab(device(id), tab ? t.direction : '', id === '@wsl', item);
      if (!tab) continue;
      const p = reusable ? tab.panes[i] : tab.active;
      if (named && p.dev) {
        const state = (p.files ??= fileStateFor(p));
        for (const k of ['path', 'split', 'grid']) if (item[k] != null) state[k] = item[k];
        p.restoreDocker = item.docker;
        if (p.docker && item.docker) p.docker = null;
        p.panel = item.panel || 'closed';
        p.restorePanel = item.panel;
      }
    }
    if (tab) {
      tab.title = t.title;
      tab.pinned = !!t.pinned;
      tab.active = tab.panes[t.active] || tab.active;
      order.push(tab);
      tab.spaceUsed = true;
      if (t.selected) selected = tab;
    }
  }
  if (named) app.tabs = [...order, ...app.tabs.filter((tab) => !tab.spaceUsed)];
  for (const tab of app.tabs) delete tab.spaceUsed;
  selectTab(selected || app.current);
  saveLayout();
  if (missing) toast('已跳过 ' + missing + ' 个不可用连接');
}
function fileStateFor(p) {
  return p === active() ? fileState(p.dev) : { history: [], index: -1, split: false, grid: false };
}
async function restoreSpace(space) {
  closePanel();
  if (!!app.prefs.dockRight !== space.right) await save({ dockRight: space.right });
  const desk = $('#desk'),
    box = $('#dock-stack');
  ['--dock-width', '--dock-height'].forEach((k, i) => desk.style.setProperty(k, space.size[i]));
  ['left', 'top', 'width', 'height'].forEach((k, i) => (box.style[k] = space.box[i]));
  await restoreTabs(space.tabs, true);
  const p = active();
  if (p) {
    p.restoreDock = { float: space.float, max: space.max };
    syncWorkspace();
    if (app.drawer) applyDock(p);
  }
}
export function applyDock(p) {
  if (!p?.restoreDock) return;
  const desk = $('#desk');
  desk.classList.toggle('floating', p.restoreDock.float);
  desk.classList.toggle('maximized', p.restoreDock.max);
  delete p.restoreDock;
  updateDock();
}
export function palette(mode = '') {
  if (modal.open) return;
  const lastFocus = document.activeElement;
  const p = app.page === 'term' && active();
  const actions = [];
  const add = (id, label, glyph, fn, detail = '') =>
    actions.push({
      id,
      label: safeNotice(t(label)),
      glyph,
      fn,
      detail: shortcutTitle(safeNotice(detail)),
      original: label,
    });
  const click = (act) => () => $('[data-act="' + act + '"]')?.click();
  if (app.tabs.length) add('save', '保存工作空间', 'FolderPlus', saveSpace);
  for (const s of spaces()) {
    add(
      'space:' + s.name,
      '打开工作空间 · ' + s.name,
      'FolderOpen',
      () => restoreSpace(s),
      s.tabs.length + ' 个标签',
    );
    add('del:' + s.name, '删除工作空间 · ' + s.name, 'Trash2', () =>
      confirmAction('删除工作空间', s.name + ' · 已打开的会话将保留', () =>
        store(spaces().filter((x) => x.name !== s.name)),
      ),
    );
  }
  if (!mode) {
    if (p) {
      for (const [key, label, glyph] of [
        ['docker', 'Docker 容器', 'Boxes'],
        ['files', '远程文件', 'Folder'],
        ['tunnels', '隧道', 'Network'],
      ])
        if ($('#dock [data-act=' + key + ']'))
          add(key, (app.drawer === key ? '收起' : '打开') + label, glyph, click(key));
      if (p.dev)
        add(
          'tmux',
          '用 tmux 另开 SSH 标签',
          'Terminal',
          () => newTab(p.dev, '', false, { tmux: true }),
          '需要远端已安装 tmux',
        );
      add('split', '左右分屏', 'Columns2', click('split-cols'), 'Ctrl Shift D');
      add('rows', '上下分屏', 'Rows2', click('split-rows'));
      add('focus', '切换专注模式', 'Maximize2', toggleFocus, 'Ctrl Shift J');
    }
    add('new', '新建连接', 'Plus', click('launch'), 'Ctrl Shift T');
    add('local', '新建本地终端', 'SquareTerminal', () => newTab(null));
    if (!app.platform || app.platform === 'windows')
      add('wsl', '新建 WSL 终端', 'Terminal', () => newTab(null, '', true));
    add('jobs', '传输任务', 'FolderSync', click('transfers'));
    add('settings', '打开设置', 'Settings', click('settings'));
    add('home', '返回首页', 'House', click('home'), 'Ctrl Shift K');
    for (const t of app.tabs)
      add(
        'tab:' + t.id,
        '切换到 ' +
          (t.title ||
            t.active.resource?.name ||
            t.active.dev?.name ||
            (t.active.wsl ? 'WSL' : '本地终端')),
        'PanelsTopLeft',
        () => selectTab(t),
      );
    for (const d of app.devices)
      add('dev:' + d.id, '连接 ' + d.name, 'Server', () => openTarget(d), safeEndpoint(d));
  }
  const recent = JSON.parse(localStorage.getItem('recent-actions') || '[]');
  const rank = (x) => (recent.indexOf(x.id) < 0 ? 100 : recent.indexOf(x.id));
  actions.sort((a, b) => rank(a) - rank(b));
  modal.className = 'launcher';
  modal.setAttribute('aria-label', t(mode ? '工作空间' : '命令面板'));
  modal.innerHTML = `<div class="pick-body palette"><div class="searchbox">${icon(mode ? 'FolderOpen' : 'Command')}<input id="command-query" placeholder="${t(mode ? '搜索工作空间' : '搜索命令、设备或工作空间')}" autocomplete="off">${btn('cancel', 'X', '关闭')}</div><div id="command-list"></div><small>↑ ↓ 选择　 Enter 执行　 Esc 返回</small></div>`;
  const input = $('#command-query'),
    list = $('#command-list');
  let rows,
    index = 0;
  function highlight() {
    $$('button', list).forEach((b, i) => b.classList.toggle('selected', i === index));
    $('.selected', list)?.scrollIntoView({ block: 'nearest' });
  }
  function render() {
    index = 0;
    const q = input.value.trim().toLowerCase().split(/\s+/);
    rows = actions
      .filter((x) =>
        q.every((s) =>
          (x.label + ' ' + x.original + ' ' + x.detail + ' ' + x.id.split(':')[0])
            .toLowerCase()
            .includes(s),
        ),
      )
      .slice(0, 80);
    list.innerHTML =
      rows
        .map(
          (x, i) =>
            `<button data-index="${i}">${icon(x.glyph)}<span>${esc(x.label)}</span><small class="push tw-mono" translate="no">${esc(x.detail || (rank(x) < 100 ? '最近使用' : ''))}</small></button>`,
        )
        .join('') ||
      '<p class="empty">' +
        (mode && !actions.length ? '先打开一个终端，再保存工作空间' : '未找到匹配项') +
        '</p>';
    highlight();
  }
  list.onclick = (e) => {
    const x = rows[e.target.closest('button')?.dataset.index];
    if (!x) return;
    localStorage.setItem(
      'recent-actions',
      JSON.stringify([x.id, ...recent.filter((id) => id !== x.id)].slice(0, 6)),
    );
    modal.removeAttribute('aria-label');
    modal.close();
    if (x.id !== 'focus') document.body.classList.remove('focused');
    minimizeDocument();
    run(x.fn);
  };
  input.oninput = render;
  input.onkeydown = (e) => {
    if (e.isComposing || !rows.length) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      return $$('button', list)[index]?.click();
    }
    if (['ArrowUp', 'ArrowDown'].includes(e.key)) {
      e.preventDefault();
      index = (index + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
      highlight();
    }
  };
  modal.addEventListener(
    'close',
    () => {
      if (!modal.open && lastFocus?.isConnected) lastFocus.focus();
    },
    { once: true },
  );
  modal.showModal();
  render();
  input.focus();
}
