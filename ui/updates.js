import { Channel, invoke } from '@tauri-apps/api/core';
import { $, app, dialog, esc, run, toast, bytes } from './common.js';
import { hasTransfers } from './transfers.js';
import { documentBusy } from './document.js';

let checking = false,
  release,
  busy = '',
  ready = false,
  message = '',
  dismissed = false;
function render() {
  const hint = $('#update-hint');
  if (hint) {
    hint.hidden = !busy && (!release || dismissed);
    hint.textContent = busy || (ready ? '安装并重启' : release ? '新版本 v' + release.version : '');
    hint.disabled = !!busy;
    hint.onclick = show;
  }
  const status = $('#update-state');
  if (!status) return;
  status.textContent =
    busy || message || (release ? '可更新到 v' + release.version : '从 GitHub 获取稳定版');
  const check = $('#update-check');
  check.disabled = !!busy;
  check.onclick = () => run(() => checkNow(true));
  const next = $('#update-view');
  next.hidden = !release;
  next.disabled = !!busy;
  next.textContent = ready ? '安装并重启' : '查看更新';
  next.onclick = show;
}
export { render as renderUpdates };
function show() {
  if (!release || busy || checking) return;
  const { version, notes, signed, install } = release;
  const restart = ready && install;
  const detail = restart
    ? '安装包签名和摘要已验证。安装将断开全部 SSH、本地终端和隧道，并重启应用。请先结束传输并保存工作。'
    : !signed
      ? '此版本未提供适用的签名更新包，请前往官方发行页查看。'
      : install
        ? '下载并验证签名后，由你确认何时重启。'
        : '将验证签名并保存到下载目录，请手动安装。绿色版请保留 portable-data。';
  dialog(
    'TernTTY v' + app.version + ' → v' + version,
    '<p>' +
      detail +
      '</p><p class="break" style="white-space:pre-wrap">' +
      esc(notes || '') +
      '</p>',
    restart ? '确认安装并重启' : signed ? '下载更新' : '查看发行页',
    async () => {
      if (!signed) return invoke('releases_page');
      if (restart) {
        if (hasTransfers()) throw Error('请先结束传输任务');
        if (documentBusy()) throw Error('请先保存或关闭编辑中的文档');
        try {
          await invoke('install_update', { version });
        } catch (e) {
          ready = false;
          render();
          throw e;
        }
        return;
      }
      const progress = new Channel();
      busy = '正在验证更新…';
      message = '';
      dismissed = false;
      render();
      progress.onmessage = (n) => {
        if (busy) {
          busy = '已下载 ' + bytes(n);
          render();
        }
      };
      void invoke('download_update', { version, progress })
        .then((path) => {
          ready = install;
          message = install ? '已验证，等待重启安装' : '已保存至 ' + path;
          toast(message);
        })
        .catch((e) => {
          message = '下载失败 · ' + String(e);
          toast(message, true);
        })
        .finally(() => {
          busy = '';
          render();
        });
    },
  );
  const later = $('#modal .actions [data-act=cancel]');
  later.textContent = '稍后';
  later.onclick = () => {
    dismissed = true;
    render();
  };
}
async function checkNow(manual) {
  if (checking || busy || (!manual && (app.prefs.autoUpdate === false || ready))) return;
  checking = true;
  busy = manual ? '正在检查…' : '';
  try {
    if (manual) render();
    const next = await invoke('check_update');
    if (next?.version !== release?.version) {
      ready = false;
      dismissed = false;
    }
    release = next;
    message = release ? '' : '当前已是最新稳定版';
    if (manual && release) dismissed = false;
  } catch (e) {
    if (manual) message = '检查失败 · ' + String(e);
  } finally {
    checking = false;
    busy = '';
    render();
  }
}

export function startUpdates() {
  setTimeout(() => checkNow(false), 5000);
  setInterval(() => checkNow(false), 86400000);
}
