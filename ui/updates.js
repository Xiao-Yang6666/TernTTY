import { Channel, invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { $, app, dialog, esc, run, toast, bytes, modal } from './common.js';
import { save as saveAppearance } from './appearance.js';
import { hasTransfers } from './transfers.js';
import { documentBusy } from './document.js';

let checking = false,
  release = null,
  phase = 'idle', // idle | checking | downloading | verifying | applying | ready | error
  downloaded = 0,
  total = null,
  readyVersion = '',
  message = '',
  errorText = '',
  relaunchError = '',
  modalMode = '', // '' | 'available' | 'progress' | 'ready' | 'error'
  dismissed = false;

function busyLabel() {
  if (checking) return '正在检查…';
  if (phase === 'downloading') {
    return total && total > 0
      ? '下载更新 ' + Math.min(100, Math.round((downloaded / total) * 100)) + '%'
      : '已下载 ' + bytes(downloaded);
  }
  if (phase === 'verifying') return '正在校验更新…';
  if (phase === 'applying') return '正在应用更新…';
  return '';
}

function isBusy() {
  return checking || phase === 'downloading' || phase === 'verifying' || phase === 'applying';
}

function isSkipped(version) {
  return !!version && app.prefs.skippedUpdateVersion === version;
}

function render() {
  const hint = $('#update-hint');
  const busy = busyLabel();
  const ready = phase === 'ready' && !!readyVersion;
  if (hint) {
    hint.hidden = !busy && !ready && (!release || dismissed || isSkipped(release.version));
    hint.textContent = busy
      ? busy
      : ready
        ? '重启以完成升级 v' + readyVersion
        : release
          ? '新版本 v' + release.version
          : '';
    hint.disabled = checking;
    hint.setAttribute('aria-busy', String(isBusy()));
    hint.title = hint.textContent;
    hint.classList.toggle('ready', ready);
    hint.onclick = () => {
      if (ready) showReadyModal();
      else if (phase === 'downloading' || phase === 'verifying' || phase === 'applying')
        showProgressModal();
      else showAvailableModal();
    };
  }
  const status = $('#update-state');
  if (!status) return;
  status.textContent =
    busy ||
    (ready
      ? '更新已完成，等待确认重启（v' + readyVersion + '）'
      : message ||
        (release ? '可更新到 v' + release.version : '从 GitHub 获取稳定版 · 自动更新，重启由你确认'));
  const check = $('#update-check');
  check.disabled = isBusy();
  check.onclick = () => run(() => checkNow(true));
  const next = $('#update-view');
  next.hidden = !release && !ready;
  next.disabled = isBusy();
  next.textContent = ready ? '立即重启' : '查看更新';
  next.onclick = () => {
    if (ready) showReadyModal();
    else showAvailableModal();
  };
}
export { render as renderUpdates };

function versionBadgeHtml(version) {
  return (
    '<div class="ota-versions">' +
    '<span class="ota-badge">v' +
    esc(app.version) +
    '</span>' +
    '<span class="ota-arrow">→</span>' +
    '<span class="ota-badge new">v' +
    esc(version) +
    '</span></div>'
  );
}

function showAvailableModal() {
  if (!release || checking) return;
  if (phase === 'ready' && readyVersion) {
    showReadyModal();
    return;
  }
  if (phase === 'downloading' || phase === 'verifying' || phase === 'applying') {
    showProgressModal();
    return;
  }
  if (phase === 'error' && isInstallPermissionError()) {
    showUpgradeError(release.version, release.install);
    return;
  }
  modalMode = 'available';
  const { version, notes, signed, install } = release;
  const desc = !signed
    ? '此版本未提供适用的签名更新包，请前往官方发行页查看。'
    : install
      ? '点击「立即升级」后，将自动完成下载、Ed25519 签名与摘要校验以及程序替换。更新完成后会提示你是否立即重启。'
      : '将自动验证签名并保存到下载目录，完成后请手动安装。绿色版请保留 portable-data。';
  dialog(
    'TernTTY 发现新版本',
    versionBadgeHtml(version) +
      '<p>' +
      desc +
      '</p><div class="ota-notes break">' +
      esc(notes || '包含稳定性改进与问题修复。') +
      '</div>',
    signed ? (install ? '立即升级' : '下载更新') : '查看发行页',
    async () => {
      if (!signed) {
        await invoke('releases_page');
        return;
      }
      startUpgrade(version, install);
    },
  );
  const actions = $('#modal .actions');
  const later = $('[data-act=cancel]', actions);
  later.textContent = '稍后';
  later.onclick = () => {
    dismissed = true;
    modalMode = '';
    modal.close();
    render();
  };
  if (signed) {
    const skip = document.createElement('button');
    skip.type = 'button';
    skip.className = 'btn text ota-skip';
    skip.textContent = '忽略此版本';
    skip.onclick = () => {
      modalMode = '';
      modal.close();
      run(async () => {
        await saveAppearance({ skippedUpdateVersion: version });
        dismissed = true;
        render();
      });
    };
    actions.prepend(skip);
  }
}

function phaseText() {
  if (phase === 'verifying') return '正在校验签名与 SHA-256 摘要…';
  if (phase === 'applying') return '正在自动替换程序文件…';
  return '正在下载更新包…';
}

function paintProgressModal() {
  if (modalMode !== 'progress' || !modal.open) return;
  const label = $('.ota-progress-label', modal);
  const meta = $('.ota-progress-meta', modal);
  const bar = $('.ota-progress-bar > i', modal);
  if (label) label.textContent = phaseText();
  const pct =
    total && total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : null;
  if (meta) {
    meta.textContent =
      pct !== null
        ? pct + '% · ' + bytes(downloaded) + ' / ' + bytes(total)
        : downloaded > 0
          ? bytes(downloaded)
          : '请稍候';
  }
  if (bar) {
    bar.parentElement.setAttribute('aria-label', phaseText());
    if (pct === null) bar.parentElement.removeAttribute('aria-valuenow');
    else bar.parentElement.setAttribute('aria-valuenow', String(pct));
    bar.style.width = pct !== null ? pct + '%' : '0%';
  }
}

function showProgressModal() {
  if (!release) return;
  modalMode = 'progress';
  const body =
    '<div class="ota-progress">' +
    '<div class="line"><span class="ota-progress-label">' +
    phaseText() +
    '</span><span class="push ota-progress-meta">请稍候</span></div>' +
    '<div class="ota-progress-bar" role="progressbar"><i></i></div>' +
    '<small>你可以在后台继续使用 TernTTY，更新完成后会自动弹出重启确认提示。</small>' +
    '</div>';
  dialog('正在自动升级到 v' + release.version, body, '后台继续', async () => {
    modalMode = '';
  });
  const cancelBtn = $('#modal .actions [data-act=cancel]');
  if (cancelBtn) cancelBtn.hidden = true;
  paintProgressModal();
}

function showReadyModal() {
  const version = readyVersion || release?.version || '';
  if (!version) return;
  modalMode = 'ready';
  dialog(
    '更新已完成，是否立即重启？',
    versionBadgeHtml(version) +
      '<p>新版本 v' +
      esc(version) +
      ' 已自动完成下载、校验和程序替换。立即重启将断开全部 SSH、本地终端和隧道，请先结束传输并保存文档。</p>' +
      '<p>若选择「稍后重启」，下次手动启动 TernTTY 时将自动进入新版本。</p>',
    '立即重启',
    async () => {
      if (hasTransfers()) throw Error('请先结束传输任务');
      if (documentBusy()) throw Error('请先保存或关闭编辑中的文档');
      await invoke('restart_for_update', { version });
    },
  );
  const later = $('#modal .actions [data-act=cancel]');
  later.textContent = '稍后重启';
  later.onclick = () => {
    dismissed = false;
    modalMode = '';
    modal.close();
    render();
  };
}

function isInstallPermissionError() {
  return errorText.startsWith('安装目录不可写');
}

function showUpgradeError(version, install) {
  const needsSetup = isInstallPermissionError();
  modalMode = 'error';
  dialog(
    '更新未能完成',
    '<p class="danger break">' + esc(errorText) + '</p>',
    needsSetup ? '查看发行页' : '重试升级',
    async () => {
      if (needsSetup) await invoke('releases_page');
      else startUpgrade(version, install);
    },
  );
}

function startUpgrade(version, install) {
  if (isBusy()) return;
  const progress = new Channel();
  phase = install ? 'verifying' : 'downloading';
  downloaded = 0;
  total = null;
  message = '';
  errorText = '';
  dismissed = false;
  render();
  setTimeout(() => showProgressModal(), 0);

  progress.onmessage = (evt) => {
    if (!evt || typeof evt !== 'object') return;
    if (typeof evt.phase === 'string' && evt.phase !== 'done') {
      phase = evt.phase;
    }
    if (typeof evt.downloaded === 'number') {
      downloaded = evt.downloaded;
    }
    if (evt.total === null || typeof evt.total === 'number') {
      total = evt.total;
    }
    render();
    paintProgressModal();
  };

  void invoke('apply_update', { version, progress })
    .then((res) => {
      if (res?.installed) {
        phase = 'ready';
        readyVersion = res.version || version;
        message = '更新已完成，等待确认重启';
        render();
        setTimeout(() => showReadyModal(), 0);
      } else {
        phase = 'idle';
        const dest = res?.path || '';
        message = dest ? '已验证并保存至 ' + dest : '下载完成';
        toast(message);
        if (modalMode === 'progress' && modal.open) {
          modalMode = '';
          modal.close();
        }
        render();
      }
    })
    .catch((e) => {
      phase = 'error';
      errorText = String(e?.message ?? e);
      message = '更新失败 · ' + errorText;
      toast(message, true);
      if (modalMode === 'progress' || !modal.open) {
        showUpgradeError(version, install);
      }
      render();
    });
}

async function checkNow(manual) {
  if (checking || isBusy()) return;
  if (!manual && (app.prefs.autoUpdate === false || phase === 'ready')) return;
  checking = true;
  if (manual) render();
  try {
    const next = await invoke('check_update');
    if (next?.version !== release?.version && phase !== 'ready') {
      dismissed = false;
      if (phase === 'error') {
        phase = 'idle';
        errorText = '';
      }
    }
    release = next;
    message = release ? '' : '当前已是最新稳定版';
    if (release) {
      const shouldPrompt = manual || (!isSkipped(release.version) && !app.firstRun && !modal.open);
      if (manual) dismissed = false;
      if (shouldPrompt) {
        setTimeout(() => showAvailableModal(), 0);
      }
    } else if (manual) {
      toast('当前已是最新稳定版');
    }
  } catch (e) {
    if (manual) message = '检查失败 · ' + String(e);
  } finally {
    checking = false;
    render();
  }
}

async function showRelaunchError() {
  if (!relaunchError || document.hidden || modal.open) return;
  const visible = await getCurrentWindow().isVisible().catch(() => document.hasFocus());
  if (!visible || !relaunchError || document.hidden || modal.open) return;
  const detail = relaunchError;
  relaunchError = '';
  dialog(
    '自动重启未能完成',
    '<p class="break">' + esc(detail) + '</p>',
    '关闭',
    async () => {},
  );
  $('.actions [data-act=cancel]', modal).hidden = true;
  return true;
}

export function startUpdates() {
  invoke('update_status')
    .then((s) => {
      if (s?.restart_required && s.installed_version) {
        phase = 'ready';
        readyVersion = s.installed_version;
        render();
      }
      if (typeof s?.relaunch_error === 'string' && s.relaunch_error) {
        relaunchError = s.relaunch_error;
        const listeners = new AbortController();
        const showWhenVisible = async () => {
          if (await showRelaunchError()) listeners.abort();
        };
        const options = { signal: listeners.signal };
        document.addEventListener('visibilitychange', showWhenVisible, options);
        window.addEventListener('focus', showWhenVisible, options);
        modal.addEventListener('close', showWhenVisible, options);
        void showWhenVisible();
      }
    })
    .catch(() => {});
  setTimeout(() => checkNow(false), 5000);
  setInterval(() => checkNow(false), 86400000);
}
