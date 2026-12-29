import { t } from './locale.js';
import { invoke } from '@tauri-apps/api/core';
import { open, save } from '@tauri-apps/plugin-dialog';
import {
  $,
  $$,
  app,
  btn,
  esc,
  safeEndpoint,
  icon,
  bytes,
  time,
  toast,
  run,
  actionMenu,
  dialog,
} from './common.js';
import { enqueue, paintTransfers } from './transfers.js';
import { openFiles, refreshDirectory, drawFiles } from './files.js';
import { save as savePrefs } from './appearance.js';
import './files.css';

const join = (p, n) => (p === '/' ? '' : p) + '/' + n;
const settings = () => ({
  split: localStorage.getItem('file-split') === '1',
  grid: localStorage.getItem('file-grid') === '1',
});
export function fileState(dev) {
  if (dev.resource) return (dev.files ??= { ...settings(), history: [], index: -1 });
  const pane = app.current?.active;
  if (!pane || pane.dev?.id !== dev.id) return { ...settings(), history: [], index: -1 };
  return (pane.files ??= { ...settings(), history: [], index: -1 });
}
export function recordLocation(state, path) {
  if (state.history[state.index] === path) return;
  state.history.splice(++state.index, Infinity, path);
  if (state.history.length > 60) {
    state.history.shift();
    state.index--;
  }
}
const controls = (local) => `<div class="file-head">
 <b>${icon(local ? 'Monitor' : 'Server', 14)}${t(local ? '本机' : '远程')}</b>
 ${btn(local ? 'fs-local-up' : 'fs-up', 'ArrowUp', '上级目录')}
 <input translate="no" id="${local ? 'local-path' : 'path'}" aria-label="${local ? '本机' : '远程'}目录" spellcheck="false">
 ${btn(local ? 'fs-local-refresh' : 'fs-refresh', 'RefreshCw', '刷新目录')}
 ${local ? btn('fs-pick', 'FolderOpen', '选择本机目录') : btn('fs-star', 'Star', '收藏目录或跳转')}
 <input type="search" id="${local ? 'local-filter' : 'file-filter'}" placeholder="${t('筛选')}" aria-label="筛选${local ? '本机' : '远程'}文件"></div>`;
export function markup() {
  return `<div class="files-area"><div class="file-bar">
 ${btn('fs-prev', 'ArrowLeft', '后退')}${btn('fs-forward', 'ArrowRight', '前进')}<div id="crumbs" translate="no"></div>
 ${btn('fs-sort', 'ListFilter', '排序、隐藏文件与目录比较')}
 ${btn('fs-shell', 'Terminal', '跟随终端目录 · 需要 Shell 支持 OSC 7')}
 ${btn('fs-mkdir', 'FolderPlus', '新建远程目录')}${btn('fs-new', 'FilePlus2', '新建远程文件')}
 ${btn('fs-upload', 'Upload', '选择本机文件上传')}
 <div class="view-switch">${btn('fs-list', 'Rows2', '列表视图')}${btn('fs-grid', 'LayoutGrid', '图标视图')}</div>
 ${btn('fs-split', 'Columns2', '切换双栏 · 左远程右本机', '双栏')}
 </div>
 <div class="file-panes">
 <section class="file-pane" id="remote-pane">${controls(false)}<div id="list-progress" role="status"></div><div class="filelist"></div></section>
 <div class="file-divider" role="separator" aria-valuemin="22" aria-valuemax="78" tabindex="0" aria-label="调整双栏比例"></div>
 <section class="file-pane" id="local-pane" hidden>${controls(true)}<small id="local-message" role="status"></small><div class="filelist local-list"></div></section></div>
 <div class="file-foot"><span id="file-count"></span><button id="send-remote" hidden>下载所选 →</button><button id="send-local" hidden>← 上传所选</button><span class="push" id="transfer"></span></div></div>`;
}
export function fileRow(e, i, local = false) {
  const name = esc(e.name);
  const action = local ? 'fs-local-open' : 'fs-open';
  return `<div class="file" translate="no" data-${local ? 'local' : 'entry'}="${i}" draggable="${!e.link && (e.dir || e.regular !== false)}">
 <button data-act="${action}" title="${name} · ${local ? '本机' : esc(e.mode)} · ${time(e.time)}">${icon(e.link ? 'Link2' : e.dir ? 'Folder' : 'FileText')}<span>${name}</span></button>
 ${!local && e.mode ? `<small class="mode tw-mono" title="权限 ${esc(e.mode)}">${esc(e.mode)}</small>` : ''}
 <small class="size tw-mono">${e.dir ? '' : bytes(e.size)}</small><small class="mtime tw-mono">${e.time ? time(e.time) : ''}</small>
 ${e.dir || e.link ? '' : `<label class="pick"><input type="checkbox" aria-label="选择 ${name}"></label>`}
 ${e.dir && !e.link ? btn(local ? 'fs-send-dir' : 'fs-get-dir', local ? 'Upload' : 'Download', local ? '上传文件夹' : '下载文件夹') : e.link || e.regular === false ? '<span class="file-space"></span>' : local ? btn('fs-send', 'ArrowLeft', '上传至左侧目录') : btn('fs-download', 'Download', '下载文件')}
 ${btn(local ? 'fs-local-more' : 'fs-more', 'Ellipsis', '更多文件操作')}</div>`;
}
const afterTransfer = (dev, path, upload, state) => () =>
  refreshDirectory(dev, path, upload, state);
export function setupFiles(ctx) {
  const state = ctx.state,
    area = $('.files-area'),
    left = $('#remote-pane'),
    right = $('#local-pane'),
    list = $('.local-list');
  const valid = () => area.isConnected && !ctx.cancelled;
  let loading = false,
    seq = 0,
    limit = 150;
  const unchanged = () =>
    valid() &&
    $('#path').value === ctx.path &&
    (!state.split || $('#local-path').value === (state.local?.path || ''));
  ctx.unchanged = unchanged;
  const ready = () =>
    unchanged() &&
    !ctx.loading &&
    $('#list-progress').hidden &&
    (!state.split || (!loading && !!state.local));
  function check() {
    if (!unchanged()) throw Error('目录已更改，请按回车确认路径后再操作');
    if (!ready()) throw Error('请等待两侧目录加载完成');
  }
  ctx.check = check;
  const files = (local) => (local ? state.local?.entries || [] : ctx.list);
  const picks = (local) =>
    local ? (state.localPick ??= new Set()) : (state.remotePick ??= new Set());
  const selected = (local) =>
    files(local).flatMap((e, i) => (!e.dir && !e.link && picks(local).has(e.name) ? [i] : []));
  function selection() {
    for (const local of [false, true]) {
      const side = local ? right : left,
        chosen = picks(local);
      const count = selected(local).length;
      let hidden = count;
      for (const input of $$('.pick input', side)) {
        const i = input.closest('.file').dataset[local ? 'local' : 'entry'];
        input.checked = chosen.has(files(local)[i].name);
        if (input.checked) hidden--;
      }
      const b = $(local ? '#send-local' : '#send-remote');
      b.hidden = !count;
      b.textContent =
        (local ? '← 上传 ' : '下载 ') +
        count +
        ' 项' +
        (hidden ? ' (隐藏 ' + hidden + ')' : '') +
        (local ? '' : ' →');
      if (state.compare && state.split && state.local) {
        const others = new Map(files(!local).map((e) => [e.name, e]));
        for (const row of $$('.file', side)) {
          const e = files(local)[row.dataset[local ? 'local' : 'entry']],
            other = others.get(e.name);
          row.dataset.diff = !other
            ? '仅此侧'
            : e.dir !== other.dir || (!e.dir && e.size !== other.size)
              ? '大小或类型不同'
              : '';
          row.title = row.dataset.diff;
        }
      }
    }
  }
  const divider = $('.file-divider');
  divider.setAttribute('aria-orientation', $('#desk.right') ? 'horizontal' : 'vertical');
  const ratio = (v) => {
    v = Math.min(78, Math.max(22, v));
    area.style.setProperty('--partition', v + '%');
    divider.setAttribute('aria-valuenow', v);
    localStorage.setItem('file-partition', v);
  };
  ratio(Number(localStorage.getItem('file-partition')) || 50);
  divider.onpointerdown = (e) => divider.setPointerCapture(e.pointerId);
  divider.onpointermove = (e) => {
    if (!divider.hasPointerCapture(e.pointerId)) return;
    const box = divider.parentElement.getBoundingClientRect();
    const vertical = getComputedStyle(divider.parentElement).flexDirection === 'column';
    const fraction = vertical ? (e.clientY - box.y) / box.height : (e.clientX - box.x) / box.width;
    ratio(Math.round(100 * fraction));
  };
  divider.ondblclick = () => ratio(50);
  divider.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === 'Home') {
      e.preventDefault();
      ratio(50);
    } else if (e.key.startsWith('Arrow')) {
      e.preventDefault();
      ratio(
        Number(divider.getAttribute('aria-valuenow')) +
          (['ArrowLeft', 'ArrowUp'].includes(e.key) ? -5 : 5),
      );
    }
  };
  ctx.rows = (entries, q) =>
    entries
      .map((entry, index) => ({ entry, index }))
      .filter(
        ({ entry }) =>
          (!state.hideDots || !entry.name.startsWith('.')) && entry.name.toLowerCase().includes(q),
      )
      .sort(
        (a, b) =>
          Number(b.entry.dir) - Number(a.entry.dir) ||
          (state.order && state.order !== 'name'
            ? b.entry[state.order] - a.entry[state.order]
            : 0) ||
          a.entry.name.localeCompare(b.entry.name, undefined, { numeric: true }),
      );
  function renderLocal() {
    const q = $('#local-filter').value.toLowerCase();
    const visible = ctx.rows(files(true), q),
      total = visible.length;
    const rows = visible.slice(0, limit).map(({ entry, index }) => fileRow(entry, index, true));
    list.innerHTML =
      rows.join('') +
        (total > limit ? btn('fs-local-next', null, '显示更多', '显示更多', 'more-rows') : '') ||
      '<p class="empty">' + (q ? '没有匹配的文件' : '目录为空') + '</p>';
    selection();
  }
  async function browse(path) {
    const ticket = ++seq;
    loading = true;
    list.inert = true;
    $('#local-message').textContent = '正在读取本机目录…';
    try {
      const data = await invoke('local_files', { path: path || null });
      if (ticket !== seq || !valid()) return;
      const same = state.local?.path === data.path;
      if (!same) {
        picks(true).clear();
        $('#local-filter').value = '';
        limit = 150;
        list.scrollTop = 0;
      }
      state.local = data;
      state.localPick = new Set(
        data.entries.filter((e) => !e.dir && picks(true).has(e.name)).map((e) => e.name),
      );
      data.entries.sort(
        (a, b) =>
          Number(b.dir) - Number(a.dir) ||
          a.name.localeCompare(b.name, undefined, { numeric: true }),
      );
      $('#local-path').value = data.path;
      $('[data-act=fs-local-up]').disabled = !data.parent;
      $('#local-message').textContent = data.skipped
        ? '已略过 ' + data.skipped + ' 个链接或不可读项'
        : '';
      renderLocal();
    } catch (e) {
      if (ticket === seq && valid()) {
        $('#local-message').textContent = String(e);
        $('#local-path').value = state.local?.path || '';
      }
    } finally {
      if (valid() && ticket === seq) {
        loading = false;
        list.inert = false;
      }
    }
  }
  function layout() {
    right.hidden = !state.split;
    area.classList.toggle('grid', state.grid);
    area.classList.toggle('dual', state.split);
    for (const [key, value] of Object.entries({
      split: state.split,
      list: !state.grid,
      grid: state.grid,
      shell: !!state.follow,
    }))
      $('[data-act=fs-' + key + ']').setAttribute('aria-pressed', String(value));
    if (state.split && !state.local && !loading) void browse();
    if (!state.split) {
      picks(true).clear();
      selection();
    }
  }
  function crumbs() {
    const path = ctx.displayPath,
      parts = path.split('/').filter(Boolean);
    $('#crumbs').innerHTML = ['/', ...parts]
      .map((s, i) => `<button title="${esc(s)}" data-crumb="${i}">${esc(s)}</button>`)
      .join(icon('ChevronRight', 11));
    $('#crumbs').scrollLeft = $('#crumbs').scrollWidth;
    $('#crumbs').onclick = (e) => {
      const b = e.target.closest('[data-crumb]');
      if (b) run(() => openFiles(ctx.dev, '/' + parts.slice(0, Number(b.dataset.crumb)).join('/')));
    };
    $('[data-act=fs-prev]').disabled = state.index <= 0;
    $('[data-act=fs-forward]').disabled = state.index >= state.history.length - 1;
    $('[data-act=fs-star]').setAttribute('aria-pressed', String(bookmarks().includes(path)));
  }
  const bookmarks = () => app.prefs.directories?.[ctx.dev.id] || [];
  const localPath = (n, folder) => {
    const { path, separator } = folder
      ? { path: folder, separator: app.platform === 'windows' ? '\\' : '/' }
      : state.local;
    if (
      !n ||
      /[/\\\x00-\x1f]/.test(n) ||
      n === '.' ||
      n === '..' ||
      (separator === '\\' &&
        (/[<>:"|?*]|[. ]$/.test(n) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n)))
    )
      throw Error('此名称不适用于本机，请使用另存为');
    return path + (path.endsWith(separator) ? '' : separator) + n;
  };
  async function send(local, indices, other = false) {
    check();
    const initial = seq;
    const path = ctx.path;
    if (state.split && !other && (!state.local || loading)) throw Error('请先选择本机目录');
    const rows = indices.map((i) => (local ? state.local.entries : ctx.list)[i]);
    const dest = !local && (!state.split || other);
    const choose = dest && (rows.length > 1 || rows.some((e) => e.dir));
    const folder = choose ? await open({ directory: true }) : null;
    if (choose && !folder) return;
    const batch = [];
    for (const e of rows) {
      if (!e || e.link || (!e.dir && e.regular === false) || /[/\\\x00-\x1f]/.test(e.name))
        throw Error('请选择普通文件');
      let file = local
        ? e.path
        : !dest
          ? localPath(e.name)
          : folder
            ? localPath(e.name, folder)
            : await save({ defaultPath: e.name });
      if (!file) return;
      batch.push({
        path: join(path, e.name),
        local: file,
        name: e.name,
        total: e.dir ? 0 : e.size,
        folder: e.dir,
        custom: dest,
      });
    }
    if (!valid()) return;
    if (initial !== seq) throw Error('本机目录已切换，请重新选择');
    queue(local, batch);
  }
  function queue(upload, batch) {
    if (upload && ctx.readonly) throw Error('容器目录只读');
    if (ctx.dev.resource && batch.some((e) => e.folder))
      throw Error('容器支持多选文件传输，请先打开目录');
    check();
    if (!batch.length) return;
    const initial = seq;
    const start = () => {
      check();
      if (initial !== seq) throw Error('本机目录已切换，请重新选择');
      enqueue(
        ctx.dev,
        upload ? 'upload' : 'download',
        batch,
        afterTransfer(ctx.dev, ctx.path, upload, state),
      );
      picks(!upload).clear();
      selection();
    };
    const normal = (name) => (!upload && app.platform === 'windows' ? name.toLowerCase() : name);
    const seen = new Map(files(!upload).map((e) => [normal(e.name), e]));
    if (new Set(batch.map((e) => normal(e.name))).size !== batch.length)
      throw Error('同一批次包含重名文件，请分批传输');
    const conflicts = batch.filter((e) => !e.custom && seen.has(normal(e.name)));
    const dest = upload
      ? (safeEndpoint(ctx.dev) || 'SSH') + ' ' + ctx.path
      : batch[0].local.slice(0, -batch[0].name.length);
    const folders = batch.some((e) => e.folder);
    if (!conflicts.length && !folders && batch.length === 1) return start();
    const replace = conflicts.every((e) => {
      const target = seen.get(normal(e.name));
      return !e.folder && !target.dir && !target.link && target.regular !== false;
    });
    dialog(
      (batch.length > 1 ? '批量' : '') + (upload ? '上传' : '下载'),
      '<p class="break">' +
        batch.length +
        ' 项 · ' +
        esc(dest) +
        '</p>' +
        (folders
          ? '<p>包含子目录，略过链接和特殊文件。中途停止将保留已完成的文件，重新传输时请选择新名称。</p>'
          : '') +
        (conflicts.length
          ? '<label>发现 ' +
            conflicts.length +
            ' 个同名项目，应用到本批次<select name="collision"><option value="skip">跳过</option><option value="rename">自动改名</option>' +
            (replace ? '<option value="replace">覆盖同名普通文件</option>' : '') +
            '</select></label><small>' +
            esc(
              conflicts
                .slice(0, 6)
                .map((e) => e.name)
                .join('、'),
            ) +
            '</small>'
          : '<small>未确认的同名文件不会被覆盖。</small>'),
      '确认',
      (form) => {
        const mode = form.get('collision');
        const original = batch;
        batch = original
          .filter((e) => !conflicts.includes(e) || mode !== 'skip')
          .map((item) => {
            const e = { ...item };
            if (!conflicts.includes(item)) return e;
            if (mode === 'replace' && replace) e.replace = true;
            else if (mode === 'rename') {
              const i = e.folder ? -1 : e.name.lastIndexOf('.');
              const stem = i > 0 ? e.name.slice(0, i) : e.name,
                ext = i > 0 ? e.name.slice(i) : '';
              let n = 2,
                next;
              do {
                next = stem + ' (' + n++ + ')' + ext;
              } while (
                seen.has(normal(next)) ||
                original.some((x) => normal(x.name) === normal(next))
              );
              seen.set(normal(next), e);
              if (upload) e.path = join(ctx.path, next);
              else e.local = localPath(next);
              e.name = next;
            } else throw Error('请确认同名文件处理方式');
            return e;
          });
        if (!batch.length) return toast('已跳过全部同名项目');
        start();
      },
    );
  }
  area.onchange = (e) => {
    const row = e.target.closest('.file');
    if (!row) return;
    const local = row.hasAttribute('data-local'),
      name = files(local)[row.dataset[local ? 'local' : 'entry']].name;
    if (e.target.checked) picks(local).add(name);
    else picks(local).delete(name);
    selection();
  };
  $('#send-remote').onclick = () => run(() => send(false, selected(false)));
  $('#send-local').onclick = () => run(() => send(true, selected(true)));
  $('#local-filter').value = state.filter || '';
  $('#local-filter').oninput = (e) => {
    state.filter = e.target.value;
    limit = 150;
    renderLocal();
  };
  $('#local-path').onkeydown = (e) => {
    if (e.key === 'Enter') void browse(e.target.value);
  };
  list.oncontextmenu = (e) => {
    e.preventDefault();
    e.target.closest('.file')?.querySelector('[data-act=fs-local-more]').click();
  };
  let drag;
  area.ondragstart = (e) => {
    const row = e.target.closest('.file');
    if (!row || !ready() || loading || row.draggable === false) {
      if (row) toast('请先确认路径并等待目录加载', true);
      e.preventDefault();
      return;
    }
    const local = row.hasAttribute('data-local'),
      idx = Number(local ? row.dataset.local : row.dataset.entry);
    const indices = selected(local);
    drag = { local, indices: indices.includes(idx) ? indices : [idx], path: state.local?.path };
    e.dataTransfer.effectAllowed = 'copy';
    e.dataTransfer.setData('text/plain', (local ? state.local.entries : ctx.list)[idx].name);
  };
  area.ondragend = (e) => {
    const source = drag;
    drag = null;
    left.classList.remove('drop');
    right.classList.remove('drop');
    if (
      source &&
      !source.local &&
      e.dataTransfer.dropEffect === 'none' &&
      (e.clientX < 0 || e.clientY < 0 || e.clientX > innerWidth || e.clientY > innerHeight)
    )
      run(() => send(false, source.indices, true));
  };
  for (const side of [left, right]) {
    side.ondragover = (e) => {
      if (
        (drag && drag.local === (side === left)) ||
        (!drag && side === left && e.dataTransfer.types.includes('Files'))
      ) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        side.classList.add('drop');
      }
    };
    side.ondragleave = (e) => {
      if (!side.contains(e.relatedTarget)) side.classList.remove('drop');
    };
    side.ondrop = (e) => {
      e.preventDefault();
      side.classList.remove('drop');
      if (drag && drag.local === (side === left) && drag.path === state.local?.path)
        run(() => send(drag.local, drag.indices));
      else if (!drag && side === left && e.dataTransfer.files.length) {
        if ([...e.dataTransfer.items].some((i) => i.webkitGetAsEntry?.()?.isDirectory))
          return toast('请拖入普通文件，暂不支持目录', true);
        const files = Array.from(e.dataTransfer.files);
        run(() =>
          queue(
            true,
            files.map((file) => {
              if (!file.name || /[/\\\x00-\x1f]/.test(file.name) || ['.', '..'].includes(file.name))
                throw Error('文件名无效');
              return {
                file,
                local: file.name,
                name: file.name,
                total: file.size,
                path: join(ctx.path, file.name),
              };
            }),
          ),
        );
      }
    };
  }
  if (state.local) {
    $('#local-path').value = state.local.path;
    $('[data-act=fs-local-up]').disabled = !state.local.parent;
    renderLocal();
    list.scrollTop = state.scroll || 0;
  }
  layout();
  paintTransfers();
  ctx.clean = () => {
    state.scroll = list.scrollTop;
  };
  ctx.selection = selection;
  ctx.crumbs = crumbs;
  ctx.browse = browse;
  ctx.send = send;
  ctx.handle = async (action, target) => {
    const index = Number(target.closest('[data-local]')?.dataset.local);
    const e = state.local?.entries[index];
    switch (action) {
      case 'fs-sort': {
        const repaint = () => {
          renderLocal();
          drawFiles(ctx);
        };
        return actionMenu(target, [
          ...[
            ['name', '按名称排序'],
            ['size', '大文件优先'],
            ['time', '最近修改优先'],
          ].map(([k, label]) => [
            k,
            label,
            (state.order || 'name') === k ? 'Check' : 'Rows2',
            () => {
              state.order = k;
              repaint();
            },
          ]),
          [
            'dots',
            state.hideDots ? '显示隐藏文件' : '隐藏点文件',
            'FileText',
            () => {
              state.hideDots = !state.hideDots;
              repaint();
            },
          ],
          state.split && [
            'compare',
            state.compare ? '结束比较' : '对比名称、类型和大小',
            'Columns2',
            () => {
              state.compare = !state.compare;
              repaint();
            },
          ],
        ]);
      }
      case 'fs-list':
      case 'fs-grid':
      case 'fs-split':
        if (action === 'fs-split') state.split = !state.split;
        else state.grid = action === 'fs-grid';
        localStorage.setItem('file-split', state.split ? '1' : '0');
        localStorage.setItem('file-grid', state.grid ? '1' : '0');
        layout();
        break;
      case 'fs-prev':
      case 'fs-forward': {
        const i = state.index + (action === 'fs-prev' ? -1 : 1);
        if (state.history[i]) return openFiles(ctx.dev, state.history[i], i);
        break;
      }
      case 'fs-shell': {
        state.follow = !state.follow;
        layout();
        const cwd = app.current.active.cwd;
        if (state.follow && cwd) return openFiles(ctx.dev, cwd);
        toast(state.follow ? '等待终端报告目录 · 需要 OSC 7' : '已停止跟随终端目录');
        break;
      }
      case 'fs-star': {
        const paths = bookmarks(),
          path = ctx.displayPath,
          star = paths.includes(path);
        return actionMenu(target, [
          [
            'toggle',
            star ? '取消收藏此目录' : '收藏当前目录',
            'Star',
            () => {
              run(() =>
                savePrefs({
                  directories: {
                    ...app.prefs.directories,
                    [ctx.dev.id]: star
                      ? paths.filter((x) => x !== path)
                      : [path, ...paths].slice(0, 100),
                  },
                }),
              );
              crumbs();
            },
            !ready(),
          ],
          ...paths.map((p, i) => ['jump-' + i, p, 'Folder', () => openFiles(ctx.dev, p)]),
        ]);
      }
      case 'fs-local-open':
        if (e.dir) return browse(e.path);
        target.closest('.file').querySelector('input').click();
        break;
      case 'fs-local-up':
        return browse(state.local?.parent);
      case 'fs-local-refresh':
        return browse($('#local-path').value);
      case 'fs-pick': {
        const p = await open({ directory: true });
        if (p && valid()) return browse(p);
        break;
      }
      case 'fs-local-next':
        limit += 150;
        renderLocal();
        break;
      case 'fs-local-more':
        return actionMenu(target, [
          ['copy', '复制绝对路径', 'Copy', () => navigator.clipboard.writeText(e.path)],
          ['name', '复制文件名', 'FileText', () => navigator.clipboard.writeText(e.name)],
          !e.dir && ['send', '上传到远程', 'Upload', () => send(true, [index]), !ready()],
        ]);
      case 'fs-send-dir':
        return send(true, [index]);
      case 'fs-get-dir':
        return send(false, [Number(target.closest('[data-entry]').dataset.entry)]);
      case 'fs-send':
        return send(true, [index]);
      case 'fs-upload': {
        check();
        const initial = seq;
        const files = await open({ multiple: true });
        if (initial !== seq) throw Error('本机目录已切换，请重新选择');
        if (files?.length && valid())
          queue(
            true,
            [files].flat().map((local) => {
              const name = local.split(/[\\/]/).pop();
              return { name, local, path: join(ctx.path, name) };
            }),
          );
        break;
      }
      default:
        return false;
    }
    return true;
  };
}
