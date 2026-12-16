import { openTarget } from './sessions.js';
import { invoke, Channel } from '@tauri-apps/api/core';
import { open, save } from '@tauri-apps/plugin-dialog';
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
  esc,
  field,
  icon,
  modal,
  panel,
  time,
  toast,
} from './common.js';
let current;
const cache = new Map();
const locations = new Map();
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
  const progress = new Channel();
  progress.onmessage = (n) => {
    if (visible(ctx) && $('#transfer')) $('#transfer').textContent = '传输中 · ' + bytes(n);
  };
  if (['create', 'write', 'upload', 'rename', 'delete', 'mkdir', 'rmdir', 'chmod'].includes(op))
    invalidate(ctx.dev);
  return invoke('files', { request: { device: ctx.dev.id, op, path, ...options }, progress });
}
function row(entry, i) {
  return `<div class="file" data-entry="${i}">
    <button data-act="fs-open" title="${esc(entry.name)} · ${entry.mode} · ${time(entry.time)}">${icon(entry.link ? 'Link2' : entry.dir ? 'Folder' : 'FileText')}<span>${esc(entry.name)}</span></button>
    <small>${entry.dir ? '' : bytes(entry.size)}</small>${entry.dir ? '' : btn('fs-download', 'Download', '下载')}${btn('fs-more', 'Ellipsis', '更多文件操作')}</div>`;
}
function drawFiles(ctx) {
  if (!visible(ctx)) return;
  const list = $('.filelist');
  if ($('[data-act=fs-more][aria-expanded=true]', list)) $('.action-menu')?.dismiss();
  const q = $('#file-filter').value.toLowerCase();
  const filtered = ctx.list
    .map((entry, index) => ({ entry, index }))
    .filter((item) => item.entry.name.toLowerCase().includes(q));
  $('#file-count').textContent = filtered.length + ' 项';
  const savedTop = list.scrollTop;
  const rows = filtered
    .slice(0, ctx.limit)
    .map(({ entry, index }) => row(entry, index))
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
  list.scrollTop = savedTop;
}
function cancel(ctx) {
  if (!ctx || ctx.cancelled) return;
  if ($('.filelist [aria-expanded=true]')) $('.action-menu')?.dismiss();
  ctx.cancelled = true;
  clearInterval(ctx.timer);
  ctx.finish?.();
  if (ctx.loading) invoke('cancel_listing', { ticket: ctx.ticket }).catch(() => {});
}
export async function openFiles(dev, path = locations.get(dev?.id) || '.') {
  if (!dev) return;
  const previous = visible(current) && current?.dev.id === dev.id ? current : null;
  const cached = cache.get(keyFor(dev, path));
  const fallback = cached || previous?.snapshot;
  const ctx = {
    dev,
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
  panel(
    '文件 · ' + dev.name,
    `<div class="toolbar">${btn('fs-up', 'ArrowUp', '返回上级目录')}<input id="path" aria-label="远程目录" value="${esc(path)}">${btn('fs-refresh', 'RefreshCw', '刷新')}</div>
      <div class="toolbar">${btn('fs-upload', 'Upload', '上传文件', '上传')}${btn('fs-mkdir', 'FolderPlus', '新建目录')}${btn('fs-new', 'FilePlus2', '新建文件')}<span class="muted push" id="file-count"></span></div>
      <div class="searchbox file-search">${icon('Search', 14)}<input id="file-filter" value="${esc(query)}" placeholder="筛选当前目录"></div>
      <div id="list-progress" role="status"></div>
      <div class="filelist"></div><div class="panel-bottom" id="transfer">SFTP · ${esc(dev.host)}</div>`,
  );
  current = ctx;
  app.cancelPanel = () => cancel(ctx);
  const updatePath = () => {
    $('#path').value = ctx.path;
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
      button.disabled = locked;
    $('.filelist').classList.toggle('stale', locked);
  };
  if (cached && !previous && performance.now() - cached.saved < 5_000) {
    ctx.loading = false;
    status.hidden = true;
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
      request: { device: dev.id, op: 'list', path, ticket: ctx.ticket },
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
    locations.set(dev.id, ctx.path);
    cache.set(keyFor(dev, ctx.path), ctx.snapshot);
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
    status.innerHTML = `<div class="file-error"><strong>读取失败</strong><p class="break">${esc(String(error).slice(0, 420))}</p>
      ${fallback ? '<small>保留上次结果 · ' + esc(fallback.path) + '</small>' : ''}
      <div class="line">${btn('fs-retry', 'RefreshCw', '重新连接', '重试')}${btn('fs-terminal', 'Terminal', '用终端连接', '打开终端')}</div></div>`;
    drawFiles(ctx);
  } finally {
    clearInterval(ctx.timer);
  }
}
async function transfer(ctx, op, path, params) {
  if ($('#transfer')) $('#transfer').textContent = '正在传输…';
  try {
    const result = await request(ctx, op, path, params);
    toast('传输完成 · ' + bytes(result.size));
    if (op === 'upload') {
      invalidate(ctx.dev);
      if (visible(ctx)) openFiles(ctx.dev, ctx.path);
    }
  } finally {
    if (visible(ctx) && $('#transfer')) $('#transfer').textContent = 'SFTP · ' + ctx.dev.host;
  }
}
export async function fileAction(action, target) {
  const ctx = current;
  if (!ctx) return;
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
    openTarget(dev);
    return;
  }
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
      item('remove', entry.dir ? '删除空目录' : '删除文件', 'Trash2', () =>
        confirmAction('确认删除', dev.name + ' · ' + source, async () => {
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
  switch (action) {
    case 'fs-upload': {
      const local = await open({ multiple: false });
      if (local)
        await transfer(ctx, 'upload', pathJoin(path, valid(local.split(/[\\/]/).pop())), { local });
      break;
    }
    case 'fs-download': {
      const local = await save({ defaultPath: entry.name });
      if (local) await transfer(ctx, 'download', source, { local });
      break;
    }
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
      toast('正在读取文件…');
      {
        const result = await request(ctx, 'read', source);
        if (current !== ctx || app.drawer !== 'files') return;
        dialog(
          entry.name,
          `<textarea class="editor" spellcheck="false" name="content"></textarea><small>UTF-8 · ${bytes(result.size)} · 原子替换保存</small>`,
          '保存至远端',
          async (form) => {
            const content = result.content.includes('\r\n')
              ? form.get('content').replace(/\r?\n/g, '\r\n')
              : form.get('content');
            await request(ctx, 'write', source, { content });
            refresh();
            toast('文件已保存');
          },
          true,
        );
        $('.editor', modal).value = result.content;
      }
      break;
  }
}
