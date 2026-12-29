import { invoke, Channel } from '@tauri-apps/api/core';
import { $, app, device, esc, safeEndpoint, safeNotice, bytes, icon, run, toast, confirmAction } from './common.js';
import { validTarget, remoteTarget } from './files.js';

const jobs = [];
let pumping = false;
export const hasTransfers = () => jobs.some((j) => j.state === 'waiting' || j.state === 'active');
export function showTransfers() {
  let panel = $('#transfer-center');
  if (panel) {
    panel.remove();
    return;
  }
  panel = document.createElement('section');
  panel.id = 'transfer-center';
  panel.innerHTML = `<div class="line"><strong>传输任务</strong><button class="text push" data-clear>清除已结束</button><button class="icon" title="收起任务" data-hide>${icon('X')}</button></div><div class="jobs"></div>`;
  document.body.append(panel);
  panel.onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.hasAttribute('data-hide')) return panel.remove();
    if (b.hasAttribute('data-clear')) {
      for (let i = jobs.length - 1; i >= 0; i--)
        if (!['active', 'waiting'].includes(jobs[i].state)) jobs.splice(i, 1);
    }
    const j = jobs.find((x) => x.ticket === b.dataset.ticket);
    if (j) {
      if (j.state === 'active') {
        j.stopping = true;
        run(() => invoke('cancel_listing', { ticket: j.ticket }));
      } else if (j.state === 'waiting') j.state = 'cancelled';
      else if (j.state !== 'done') {
        const retry = () => {
          Object.assign(j, {
            state: 'waiting',
            stopping: false,
            error: '',
            sent: 0,
            ticket: crypto.randomUUID(),
          });
          void pump();
        };
        if (j.replace)
          return confirmAction('再次确认覆盖', j.op === 'upload' ? j.path : j.local, retry);
        if (j.folder)
          return confirmAction('重新传输目录', '将另存为新目录，已完成的内容将保留。', () => {
            const suffix = ' (重试 ' + Date.now() + ')';
            if (j.op === 'upload') j.path += suffix;
            else j.local += suffix;
            j.name += suffix;
            retry();
          });
        retry();
      }
    }
    paintTransfers();
  };
  paintTransfers();
}
export function paintTransfers() {
  window.dispatchEvent(new Event('work-change'));
  const count = jobs.filter((j) => ['waiting', 'active'].includes(j.state)).length;
  for (const b of document.querySelectorAll('[data-act=transfers]')) {
    b.innerHTML = icon('FolderSync', 14) + (count ? ' ' + count : '');
    b.classList.toggle('busy', !!count);
  }
  const working = jobs.find((j) => j.state === 'active');
  const footer = $('#transfer');
  if (footer)
    footer.textContent = working
      ? (working.op === 'upload' ? '上传 ' : '下载 ') +
        working.name +
        ' · ' +
        bytes(working.sent) +
        (working.total ? ' / ' + bytes(working.total) : '') +
        ' · ' +
        count +
        ' 项'
      : 'SFTP · ' + (safeEndpoint(app.current?.active?.dev));
  const list = $('#transfer-center .jobs');
  if (!list) return;
  list.innerHTML =
    [...jobs]
      .reverse()
      .map((j) => {
        const active = ['waiting', 'active'].includes(j.state);
        const speed = j.sent / Math.max(0.1, (performance.now() - j.started) / 1000);
        const eta =
          speed && j.total > j.sent ? ' · 约 ' + Math.ceil((j.total - j.sent) / speed) + ' 秒' : '';
        const label = {
          waiting: '排队中',
          active: j.stopping
            ? '取消中'
            : bytes(j.sent) +
              (j.total ? ' / ' + bytes(j.total) : '') +
              (speed ? ' · ' + bytes(Math.round(speed)) + '/s' + eta : ''),
          done: '完成 · ' + bytes(j.sent) + (j.skipped ? ' · 略过 ' + j.skipped + ' 项' : ''),
          failed: safeNotice(j.error, '传输失败，请重试'),
          cancelled: '已取消',
        }[j.state];
        const route = (safeEndpoint(j.dev) || 'SSH') + ' · ' + j.path + (j.op === 'upload' ? ' ← ' : ' → ') + j.local;
        return `<div class="job">${icon(j.op === 'upload' ? 'Upload' : 'Download')}<div><strong>${esc(j.name)}</strong><small class="tw-mono" translate="no" title="${esc(route)}">${esc(route)}</small><small class="${j.state === 'failed' ? 'danger' : ''}">${esc(label)}</small>${j.state === 'active' ? ' <progress aria-label="传输进度" ' + (j.total ? 'max="' + j.total + '" value="' + j.sent + '"' : '') + '></progress>' : ''}</div>${j.state === 'done' ? icon('Check') : '<button class="text" data-ticket="' + j.ticket + '" ' + (active && j.stopping ? 'disabled' : '') + '>' + (active ? '取消' : '重试') + '</button>'}</div>`;
      })
      .join('') || '<p class="empty">还没有传输任务</p>';
}
export function enqueue(dev, op, files, changed) {
  for (const item of files)
    jobs.push({
      ...item,
      dev,
      op,
      changed,
      ticket: crypto.randomUUID(),
      sent: 0,
      state: 'waiting',
    });
  paintTransfers();
  void pump();
}
async function pump() {
  if (pumping) return;
  pumping = true;
  let success = 0,
    failed = 0;
  const changes = new Set();
  async function perform(j) {
    j.started = performance.now();
    j.state = 'active';
    paintTransfers();
    try {
      if (!validTarget(j.dev)) throw Error('设备已更改，请重新选择文件');
      const ticket = j.ticket;
      const progress = new Channel();
      progress.onmessage = (n) => {
        if (j.state === 'active' && j.ticket === ticket) {
          j.sent = n;
          paintTransfers();
        }
      };
      if (j.file) {
        for (let offset = 0; offset < Math.max(1, j.file.size); offset += 1048576) {
          const chunk = await j.file.slice(offset, offset + 1048576).arrayBuffer();
          if (j.stopping) throw Error('已取消传输');
          await invoke('stage_drop', chunk, {
            headers: { 'x-ticket': j.ticket, ...(offset ? {} : { 'x-start': '1' }) },
          });
        }
        if (j.stopping) throw Error('已取消传输');
        if (!validTarget(j.dev)) throw Error('设备已更改');
      }
      const { size, skipped } = await invoke('files', {
        request: {
          ...remoteTarget(j.dev),
          op: j.op,
          path: j.path,
          local: j.local,
          dropped: !!j.file,
          folder: !!j.folder,
          replace: !!j.replace,
          ticket: j.ticket,
        },
        progress,
      });
      j.sent = size;
      j.skipped = skipped;
      j.state = 'done';
      delete j.file;
      success++;
      changes.add(j.changed);
      delete j.changed;
    } catch (e) {
      if (j.file)
        await invoke('stage_drop', new Uint8Array(), { headers: { 'x-ticket': 'cancel' } }).catch(
          () => {},
        );
      j.error = String(e);
      j.state = j.error.includes('已取消传输') ? 'cancelled' : 'failed';
      if (j.state === 'failed') failed++;
    }
  }
  // Stage external drops serially. Independent single-file transfers can share a wave.
  while (true) {
    const next = jobs.find((j) => j.state === 'waiting');
    if (!next) break;
    const peer =
      !next.file &&
      !next.folder &&
      !next.replace &&
      jobs.find(
        (j) =>
          j !== next &&
          j.state === 'waiting' &&
          j.op === next.op &&
          !j.file &&
          !j.folder &&
          !j.replace &&
          next.local.toLowerCase() !== j.local.toLowerCase() &&
          j.path !== next.path,
      );
    await Promise.all(peer ? [perform(next), perform(peer)] : [perform(next)]);
  }
  pumping = false;
  for (const changed of changes) changed();
  while (jobs.length > 100) {
    const i = jobs.findIndex((j) => j.state === 'done');
    if (i < 0) break;
    jobs.splice(i, 1);
  }
  paintTransfers();
  if (failed && !$('#transfer-center')) showTransfers();
  if (success || failed)
    toast('传输完成 ' + success + ' 项' + (failed ? ' · 失败 ' + failed + ' 项' : ''), !!failed);
}
