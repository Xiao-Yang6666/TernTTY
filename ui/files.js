import { openDocument } from './document.js';
import { sameTarget } from './workspace.js';
import { openTarget } from './sessions.js';
import { invoke, Channel } from '@tauri-apps/api/core';
import { fileRow, setupFiles, markup, fileState, recordLocation } from './file-panes.js';
import {
  $,
  $$,
  app,
  actionMenu,
  btn,
  bytes,
  confirmAction,
  closePanel,
  dialog,
  device,
  esc,
  safeEndpoint,
  safeNotice,
  field,
  panel,
  toast,
} from './common.js';
let current;
const cache = new Map();
const locations = new Map();
export const remoteTarget = (dev) => ({
  device: dev.hostDevice?.id || dev.id,
  resource: dev.resource,
});
export const validTarget = (dev) =>
  sameTarget(dev.hostDevice || dev, device(remoteTarget(dev).device));
export const currentDirectory = (id) => locations.get(id);
const keyFor = (dev, path) =>
  [dev.id, dev.host, dev.port, dev.user, dev.auth, dev.key, dev.jump, path].join('\0');
function invalidate(dev) {
  for (const key of cache.keys()) if (key.startsWith(dev.id + '\0')) cache.delete(key);
}
export function forgetFiles(dev) {
  invalidate(dev);
  locations.delete(dev.id);
  if (current?.dev.id === dev.id) {
    cancel(current);
    current = null;
  }
}
function visible(ctx) {
  return !!ctx && current === ctx && app.drawer === 'files' && !ctx.cancelled;
}

const pathJoin = (dir, name) => (dir === '/' ? '' : dir) + '/' + name;
const parent = (path) => path.slice(0, path.lastIndexOf('/')) || '/';
const valid = (name) => {
  if (!name || ['.', '..'].includes(name) || /[\/\\\x00-\x1f]/.test(name))
    throw new Error('文件名无效');
  return name;
};
async function request(ctx, op, path, options = {}) {
  if (!['read', 'write'].includes(op)) ctx.check();
  const progress = new Channel();
  progress.onmessage = (n) => {
    if (visible(ctx) && $('#transfer')) $('#transfer').textContent = '传输中 · ' + bytes(n);
  };
  if (['create', 'write', 'upload', 'rename', 'delete', 'mkdir', 'rmdir', 'chmod'].includes(op))
    invalidate(ctx.dev);
  return invoke('files', { request: { ...remoteTarget(ctx.dev), op, path, ...options }, progress });
}
export function refreshDirectory(dev, path, upload, state) {
  if (upload) invalidate(dev);
  const ctx = current;
  if (!upload && state.local) {
    if (visible(ctx) && ctx.state === state) {
      if (ctx.unchanged()) void ctx.browse(state.local.path);
    } else state.local = null;
  }
  if (
    upload &&
    visible(ctx) &&
    ctx.unchanged() &&
    sameTarget(ctx.dev, dev) &&
    ctx.path === path &&
    !ctx.loading
  )
    void openFiles(dev, path);
}
export function followDirectory(pane, path) {
  pane.cwd = path;
  clearTimeout(pane.followTimer);
  pane.followTimer = setTimeout(() => {
    if (
      visible(current) &&
      pane === app.current?.active &&
      pane.files?.follow &&
      current.unchanged() &&
      pane.dev?.id === current.dev.id &&
      current.path !== path
    )
      void openFiles(current.dev, path);
  }, 180);
}
export function drawFiles(ctx) {
  if (!visible(ctx)) return;
  const list = $('.filelist');
  if ($('[data-act=fs-more][aria-expanded=true]', list)) $('.action-menu')?.dismiss();
  const q = $('#file-filter').value.toLowerCase();
  const filtered = ctx.rows(ctx.list, q);
  $('#file-count').textContent = filtered.length + ' 项';
  const savedTop = list.scrollTop;
  const rows = filtered
    .slice(0, ctx.limit)
    .map(({ entry, index }) => fileRow(entry, index))
    .join('');
  list.innerHTML =
    rows +
      (filtered.length > ctx.limit
        ? btn('fs-next', null, '显示更多', '显示更多', 'more-rows')
        : '') ||
    (ctx.loading
      ? '<div class="skeleton" aria-label="读取目录">' + '<i></i>'.repeat(6) + '</div>'
      : ctx.failed
        ? ''
        : '<p class="empty">' + (q ? '没有匹配的文件' : '目录为空') + '</p>');
  if (!$('#list-progress').hidden) {
    for (const row of $$('[data-entry]', list)) {
      for (const button of $$('button', row)) {
        button.disabled =
          button.dataset.act !== 'fs-more' &&
          (button.dataset.act !== 'fs-open' || !ctx.list[row.dataset.entry].dir);
      }
    }
  }
  for (const check of $$('input[type=checkbox]', list))
    check.disabled = !$('#list-progress').hidden;
  list.scrollTop = savedTop;
  ctx.selection();
}
function cancel(ctx) {
  if (!ctx || ctx.cancelled) return;
  if ($('.filelist [aria-expanded=true]')) $('.action-menu')?.dismiss();
  ctx.clean?.();
  ctx.cancelled = true;
  clearInterval(ctx.timer);
  ctx.finish?.();
  if (ctx.loading) invoke('cancel_listing', { ticket: ctx.ticket }).catch(() => {});
}
export async function openFiles(
  dev,
  path = app.current?.active?.files?.path || locations.get(dev?.id) || '.',
  historyIndex,
) {
  if (!dev) return;
  const previous = visible(current) && current?.dev.id === dev.id ? current : null;
  const cached = !dev.resource && cache.get(keyFor(dev, path));
  const fallback = !dev.resource && (cached || previous?.snapshot);
  const ctx = {
    dev,
    state: fileState(dev),
    path,
    requested: path,
    ticket: crypto.randomUUID(),
    limit: 150,
    list: fallback?.list || [],
    snapshot: fallback,
    displayPath: fallback?.path || path,
    loading: true,
    phase: cached ? '正在刷新' : '正在建立 SSH 连接',
    started: Date.now(),
  };
  const samePath = previous?.path === path;
  const query = samePath ? $('#file-filter')?.value || '' : '';
  const scroll = samePath ? $('.filelist')?.scrollTop || 0 : 0;
  app.drawer = 'files';
  panel('文件 · ' + (safeEndpoint(dev) || 'SSH'), markup());
  current = ctx;
  $('#file-filter').value = query;
  setupFiles(ctx);
  if (dev.resource) {
    ctx.readonly = true;
    $('.files-area').classList.add('container-files', 'readonly');
    $('.files-area').insertAdjacentHTML(
      'afterbegin',
      `<div class="resource-bar">${btn('fs-docker', 'ArrowLeft', '返回容器日志', 'Docker', 'text')}<strong>${esc(dev.name)}</strong><small>正在确认文件系统…</small></div>`,
    );
    $('.resource-bar button').onclick = () => dev.back();
  }
  app.cancelPanel = () => cancel(ctx);
  const updatePath = () => {
    $('#path').value = ctx.path;
    if (!ctx.loading && !ctx.failed) {
      if (ctx.state.path !== ctx.path) ctx.state.remotePick = new Set();
      else
        ctx.state.remotePick = new Set(
          ctx.list
            .filter((e) => !e.dir && !e.link && ctx.state.remotePick?.has(e.name))
            .map((e) => e.name),
        );
      ctx.state.path = ctx.path;
      if (historyIndex !== undefined) ctx.state.index = historyIndex;
      recordLocation(ctx.state, ctx.path);
    }
    ctx.crumbs();
    $('[data-act=fs-up]').disabled = !ctx.path.startsWith('/') || ctx.path === '/';
  };
  updatePath();
  $('#path').onkeydown = (e) => {
    if (e.key === 'Enter' && e.target.value.trim()) openFiles(dev, e.target.value);
  };
  $('#file-filter').oninput = () => {
    ctx.limit = 150;
    drawFiles(ctx);
  };
  $('.filelist').oncontextmenu = (e) => {
    const action = e.target.closest('[data-entry]')?.querySelector('[data-act=fs-more]');
    if (!action) return;
    e.preventDefault();
    action.click();
  };
  const status = $('#list-progress');
  const setLocked = (locked) => {
    for (const button of $$('[data-act=fs-mkdir],[data-act=fs-new],[data-act=fs-upload]'))
      button.disabled = locked || !!ctx.readonly;
    $('.filelist').classList.toggle('stale', locked);
  };
  if (cached && !previous && performance.now() - cached.saved < 5_000) {
    ctx.loading = false;
    status.hidden = true;
    updatePath();
    setLocked(false);
    drawFiles(ctx);
    return;
  }
  setLocked(true);
  drawFiles(ctx);
  $('.filelist').scrollTop = scroll;
  status.innerHTML =
    '<div class="line"><span></span>' +
    btn('fs-cancel', null, '取消读取', '取消', 'push text') +
    '</div>';
  const updatePhase = () => {
    const seconds = Math.floor((Date.now() - ctx.started) / 1000);
    $('span', status).textContent =
      ctx.phase +
      (seconds >= 2 ? ' · ' + seconds + ' 秒' : '') +
      (ctx.snapshot && ctx.list === ctx.snapshot.list
        ? ' · ' + (ctx.snapshot.path === ctx.path ? '显示缓存' : '仍显示 ' + ctx.snapshot.path)
        : '');
  };
  updatePhase();
  ctx.timer = setInterval(updatePhase, 1000);
  const chunks = [];
  const delivered = new Promise((resolve) => (ctx.finish = resolve));
  const progress = new Channel();
  progress.onmessage = (event) => {
    if (event.stage === 'done') {
      ctx.finish();
      return;
    }
    if (!visible(ctx) || !ctx.loading) return;
    if (event.stage === 'directory') {
      ctx.phase = '正在读取目录';
      updatePhase();
      return;
    }
    if (!Array.isArray(event.entries)) return;
    chunks.push(...event.entries);
    if (!cached) {
      if (ctx.list !== chunks) {
        ctx.path = ctx.displayPath = event.path;
        ctx.list = chunks;
        updatePath();
      }
      if (chunks.length - event.entries.length < ctx.limit || $('#file-filter').value)
        drawFiles(ctx);
      else $('#file-count').textContent = chunks.length + ' 项';
    }
    ctx.phase = '已读取 ' + chunks.length + ' 项';
    updatePhase();
  };
  try {
    const result = await invoke('files', {
      request: { ...remoteTarget(dev), op: 'list', path, ticket: ctx.ticket },
      progress,
    });
    if (chunks.length < result.count) {
      const deadline = setTimeout(ctx.finish, 10000);
      await delivered;
      clearTimeout(deadline);
    }
    if (!visible(ctx) || !ctx.loading) return;
    if (chunks.length !== result.count) throw new Error('列表接收不完整，请重新加载');
    ctx.loading = false;
    ctx.path = ctx.displayPath = ctx.requested = result.path;
    ctx.list = chunks.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
    ctx.snapshot = { path: ctx.path, list: ctx.list, saved: performance.now() };
    if (dev.resource) {
      ctx.readonly = (dev.ui_access || 'write') === 'read' || result.readonly;
      $('.files-area').classList.toggle('readonly', !!ctx.readonly);
      $('.resource-bar small').textContent =
        (result.storage === 'layer'
          ? '容器层 · 重建后会丢失'
          : result.storage === 'tmpfs'
            ? '临时挂载 · 停止后会丢失'
            : '挂载 · ' + result.mount) + (ctx.readonly ? ' · 只读' : ' · 可写');
    } else {
      locations.set(dev.id, ctx.path);
      cache.set(keyFor(dev, ctx.path), ctx.snapshot);
    }
    while (cache.size > 12) cache.delete(cache.keys().next().value);
    updatePath();
    status.hidden = true;
    setLocked(false);
    drawFiles(ctx);
  } catch (error) {
    if (!visible(ctx) || !ctx.loading) return;
    ctx.loading = false;
    ctx.failed = !fallback;
    ctx.list = fallback?.list || [];
    if (fallback) {
      ctx.path = ctx.displayPath = fallback.path;
      updatePath();
    }
    status.innerHTML = `<div class="file-error"><strong>读取失败</strong><p class="break">${esc(safeNotice(error, '读取失败，请重试').slice(0, 420))}</p>
      ${fallback ? '<small>保留上次结果 · ' + esc(fallback.path) + '</small>' : ''}
      <div class="line">${btn('fs-retry', 'RefreshCw', '重新连接', '重试')}${btn('fs-terminal', 'Terminal', '用终端连接', '打开终端')}</div></div>`;
    drawFiles(ctx);
  } finally {
    clearInterval(ctx.timer);
  }
}
export async function fileAction(action, target) {
  const ctx = current;
  if (!visible(ctx) || !target.isConnected) return;
  if ((await ctx.handle(action, target)) !== false || !visible(ctx)) return;
  const { dev, path, list } = ctx;
  const entry = list?.[target.closest('[data-entry]')?.dataset.entry];
  const source = entry && pathJoin(ctx.displayPath, entry.name);
  const refresh = () => {
    if (visible(ctx)) openFiles(dev, path);
  };
  if (action === 'fs-cancel') {
    cancel(ctx);
    if (ctx.snapshot) {
      ctx.cancelled = false;
      ctx.loading = false;
      ctx.path = ctx.displayPath = ctx.snapshot.path;
      ctx.list = ctx.snapshot.list;
      $('[data-act=fs-up]').disabled = ctx.path === '/';
      $('#path').value = ctx.path;
      $('#list-progress').innerHTML =
        '<div class="line">已取消 · 上次结果' +
        btn('fs-retry', null, '重试', '重试', 'push text') +
        '</div>';
      drawFiles(ctx);
    } else {
      if (app.page === 'term' && app.current?.active) app.current.active.panel = 'closed';
      closePanel();
    }
    return;
  }
  if (action === 'fs-retry') return openFiles(dev, ctx.requested);
  if (action === 'fs-next') {
    ctx.limit += 150;
    drawFiles(ctx);
    return;
  }
  if (action === 'fs-terminal') {
    closePanel();
    if (dev.resource) dev.back();
    else openTarget(dev);
    return;
  }
  if (action === 'fs-open' && dev.resource && entry?.link)
    return toast('容器文件不支持打开符号链接', true);
  if (action === 'fs-open' && entry?.dir) {
    return openFiles(dev, source);
  }
  if (action === 'fs-refresh') return openFiles(dev, $('#path').value.trim() || path);
  if (action === 'fs-up' && path.startsWith('/')) return openFiles(dev, parent(path));
  if (action === 'fs-more' && entry) {
    const stale = ctx.loading || !$('#list-progress').hidden;
    const item = (key, label, glyph, fn) => [
      key,
      label,
      glyph,
      () => {
        if (!visible(ctx) || !target.isConnected || ctx.displayPath !== path) return;
        return fn();
      },
      stale,
    ];
    return actionMenu(target, [
      [
        'copy',
        '复制路径',
        'Copy',
        async () => {
          await navigator.clipboard.writeText(source);
          toast('已复制路径');
        },
      ],
      ['name', '复制文件名', 'FileText', () => navigator.clipboard.writeText(entry.name)],
      !entry.dir &&
        item('save-as', '另存为…', 'Download', () => ctx.send(false, [list.indexOf(entry)], true)),
      stale &&
        !ctx.loading && [
          'retry',
          '重新读取目录',
          'RefreshCw',
          () => openFiles(dev, ctx.displayPath),
        ],
      entry.dir
        ? ['browse', '打开目录', 'FolderOpen', () => openFiles(dev, source)]
        : item('download', '下载', 'Download', () => fileAction('fs-download', target)),
      !entry.dir &&
        item('edit-file', '查看与编辑', 'FileText', () => fileAction('fs-open', target)),
      !ctx.readonly &&
        item('rename', '重命名', 'Pencil', () =>
          dialog(
            '重命名',
            field('名称', 'name', entry.name, '', 'text', true),
            '重命名',
            async (form) => {
              const name = valid(form.get('name'));
              if (name === entry.name) return;
              await request(ctx, 'rename', source, { to: pathJoin(path, name) });
              refresh();
            },
          ),
        ),
      !dev.resource &&
        item('mode', '修改权限', 'ShieldCheck', () =>
          dialog(
            '修改权限 · ' + entry.name,
            field('文件权限', 'mode', entry.mode),
            '应用',
            async (form) => {
              const to = form.get('mode');
              if (to === entry.mode) return;
              await request(ctx, 'chmod', source, { to });
              refresh();
            },
          ),
        ),
      !ctx.readonly &&
        item('remove', entry.dir ? '删除空目录' : '删除文件', 'Trash2', () =>
          confirmAction('确认删除', (safeEndpoint(dev) || 'SSH') + ' · ' + source, async () => {
            await request(ctx, entry.dir ? 'rmdir' : 'delete', source);
            refresh();
          }),
        ),
    ]);
  }
  if (ctx.loading || !$('#list-progress').hidden) {
    toast('请在目录加载完成后操作');
    return;
  }
  ctx.check();
  switch (action) {
    case 'fs-download':
      return ctx.send(false, [list.indexOf(entry)]);
    case 'fs-new':
    case 'fs-mkdir': {
      const folder = action === 'fs-mkdir';
      dialog(
        folder ? '新建目录' : '新建文件',
        field('名称', 'name', '', '', 'text', true) +
          (folder ? '' : '<label>内容<textarea name="content"></textarea></label>'),
        '创建',
        async (form) => {
          await request(ctx, folder ? 'mkdir' : 'create', pathJoin(path, valid(form.get('name'))), {
            content: form.get('content') || '',
          });
          refresh();
        },
      );
      break;
    }
    case 'fs-open':
      return openDocument({
        dev,
        path: source,
        entry: { ...entry, readonly: ctx.readonly },
        read: () => request(ctx, 'read', source),
        write: (content, expected) => {
          if (!validTarget(dev)) throw Error('设备连接已更改，请重新打开文件');
          return request(ctx, 'write', source, { content, expected });
        },
        refresh: () => {
          if (visible(current) && current.dev.id === dev.id && current.path === path)
            openFiles(dev, path);
        },
      });
  }
}
