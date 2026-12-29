import { Channel, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  $,
  $$,
  app,
  access,
  address,
  btn,
  call,
  device,
  icon,
  esc,
  field,
  toast,
  run,
  bytes,
  time,
  modal,
  dialog,
  modes,
  uiAccess,
} from './common.js';
import { reload, refreshHome } from './app.js';
import { environmentBadge, labelFor } from './devices.js';
import { documentBusy } from './document.js';
import { panes } from './sessions.js';
import { hasTransfers } from './transfers.js';
import { sameTarget } from './workspace.js';
import './backup.css';

let ticket,
  timer,
  generation = 0,
  unlocking = false;
let restorePreview, cancelling, wizard;
export const pendingCredentials = new Map();
const active = () => app.page === 'security' && app.security === 'backup';
const choices = {
  local: '本地文件',
  webdav: 'WebDAV',
  microsoft: 'OneDrive',
  google: 'Google Drive',
  github: 'GitHub',
  gitee: 'Gitee',
};
const periods = { 1: '每小时', 6: '每 6 小时', 12: '每 12 小时', 24: '每天', 168: '每周' };
const options = (items) =>
  Object.entries(items)
    .map(([v, l]) => `<option value="${v}">${l}</option>`)
    .join('');
const request = (op, data = {}) =>
  invoke('backup_action', { request: { session: ticket?.session, op, ...data } });
function cancelPreview() {
  if (!restorePreview || restorePreview.saving) return cancelling || Promise.resolve();
  restorePreview = null;
  if (!ticket) return Promise.resolve();
  const job = request('cancel').finally(() => {
    if (cancelling === job) cancelling = null;
  });
  cancelling = job;
  return job;
}
function lock(notify = true) {
  generation++;
  clearTimeout(timer);
  if ((ticket || unlocking) && notify) run(() => invoke('backup_lock'));
  unlocking = false;
  $('#backup')?.remove();
  ticket = null;
  restorePreview = null;
  cancelling = null;
  if ($('#backup-review', modal)) {
    modal.close();
    modal.innerHTML = '';
  }
  if (active()) backupPage();
}
export function leaveBackup() {
  if (!active() && (ticket || unlocking)) lock();
}
listen('backup-locked', () => {
  closeWizard();
  lock(false);
});
modal.addEventListener('close', () => {
  if (!modal.open && $('#backup-review', modal)) {
    modal.replaceChildren();
    run(cancelPreview);
  }
  if (!modal.open && $('#credential-wizard', modal)) closeWizard();
});
window.addEventListener('blur', closeWizard);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) closeWizard();
});
export function backupPage() {
  const root = $('#security-content');
  if (!root) return;
  if (!ticket) {
    root.innerHTML = `<section class="backup-lock">${icon('ShieldCheck', 34)}<h2>备份与恢复</h2>
 <p>使用这台电脑的登录验证解锁。离开此页或 5 分钟后自动锁定。</p>
 <button id="unlock" class="btn primary">验证身份</button><small role="alert"></small></section>`;
    const b = $('#unlock');
    b.onclick = async () => {
      const attempt = ++generation;
      b.disabled = unlocking = true;
      b.textContent = '等待系统验证…';
      try {
        const progress = new Channel();
        progress.onmessage = (phase) => {
          if (phase !== 'lock-screen' || attempt !== generation || !b.isConnected) return;
          $('p', root).textContent =
            '未配置 Windows Hello。请在 2 分钟内按 Win + L 锁屏，再使用 Windows 登录方式解锁。TernTTY 不接收系统密码。';
          b.textContent = '取消验证';
          b.disabled = false;
          b.onclick = () => lock();
        };
        const granted = await invoke('backup_unlock', { progress });
        if (attempt !== generation || !active()) return;
        ticket = granted;
        timer = setTimeout(() => lock(), ticket.ttl * 1000);
        backupPage();
      } catch (e) {
        if (attempt === generation && active()) {
          backupPage();
          $('.backup-lock [role=alert]').textContent = String(e);
        }
      } finally {
        if (attempt === generation) unlocking = false;
      }
    };
    return;
  }
  root.innerHTML = `<section id="backup">
 <div class="line"><h3>备份与恢复</h3><button class="btn push" id="relock">${icon('ShieldCheck')}立即锁定</button></div>
 <p>包含设备、分组、偏好、语言、常用命令、工作空间、远程目录收藏、容器星标和插件清单。恢复后需手动打开工作空间。登录密码、私钥内容、MCP 令牌与授权留在本机。</p>
 <div class="bk-tabs" role="group" aria-label="备份任务">${['创建备份', '恢复数据', '定时备份'].map((l, i) => `<button data-mode="${i}">${l}</button>`).join('')}</div>
 <div id="plan"></div>
 <form id="backup-form" class="formsection" autocomplete="off">
 <label id="restore-mode" hidden>恢复方式<select name="restoreMode"><option value="merge">增量合并</option><option value="replace">全量还原</option></select></label>
 <label>备份位置<select name="provider">${options(choices)}</select></label>
 <div id="target"></div>
 <div id="remote" hidden><button class="btn" type="button" id="list">${icon('RefreshCw')}读取列表</button><select name="file" aria-label="选择备份文件"><option value="">请选择备份文件</option></select></div>
 <div class="bk-pair">${field('备份密码', 'password', '', '至少 10 个字符', 'password', true)}${field('再次输入', 'repeat', '', '确认备份密码', 'password')}</div>
 <div id="frequency"><label>备份频率<select name="interval">${options(periods)}</select></label>
 <small>运行期间按周期执行，错过的任务在下次启动时补一次。每次生成新文件，请定期清理。保存会替换现有计划。</small>
 <label class="check"><input type="checkbox" name="consent">允许系统加密保存此计划的密码和授权信息，锁定后继续备份</label></div>
 <small id="explain"></small>
 <div class="line"><span id="progress" role="status"></span><button class="btn primary push" type="submit"></button></div></form></section>`;
  $('#relock').onclick = () => lock();
  const form = $('#backup-form'),
    f = form.elements,
    submit = $('[type=submit]', form);
  let page = 0,
    restoreMode = 'merge',
    logged = '',
    busy = false;
  f.interval.value = '24';
  const job = async (fn, msg = '正在处理…') => {
    if (busy) return;
    busy = true;
    form.inert = true;
    form.setAttribute('aria-busy', 'true');
    $('#progress').textContent = msg;
    try {
      await fn();
    } catch (e) {
      if (form.isConnected) toast(e, true);
    } finally {
      busy = false;
      form.inert = false;
      form.removeAttribute('aria-busy');
      if (form.isConnected) $('#progress').textContent = '';
    }
  };
  function target() {
    const d = new FormData(form);
    return Object.fromEntries(
      ['provider', 'endpoint', 'user', 'token', 'client', 'clientSecret'].map((k) => [
        k,
        k === 'token' ? String(d.get(k) || '') : String(d.get(k) || '').trim(),
      ]),
    );
  }
  function loadTarget() {
    const p = f.provider.value,
      git = ['github', 'gitee'].includes(p);
    $('#remote').hidden = page !== 1 || p === 'local';
    f.file.innerHTML = '<option value="">请选择备份文件</option>';
    $('#target').innerHTML =
      p === 'local'
        ? ''
        : p === 'webdav'
          ? field('已有目录', 'endpoint', '', 'https://cloud.example/dav/backups') +
            `<div class="bk-pair">${field('用户名', 'user') + field('应用密码', 'token', '', '', 'password')}</div>`
          : git
            ? `<small>推荐使用私有仓库。公开仓库需再次输入仓库名确认，且不能用于定时备份。请使用仅限该仓库的令牌。</small><div class="bk-pair">${field('仓库', 'endpoint', '', 'owner/repo') + field('访问令牌', 'token', '', '', 'password')}</div>`
            : `<small>仅访问应用专用目录。通过系统浏览器登录，手动备份的授权随页面锁定清除。</small>
 <details ${ticket[p] ? '' : 'open'}><summary>${ticket[p] ? '自定义登录应用' : '此版本需先填写桌面 OAuth 应用信息'}</summary>
 ${field('客户端 ID', 'client') + (p === 'google' ? field('桌面客户端密钥', 'clientSecret', '', '', 'password') : '')}</details>
 <button id="login" class="btn" type="button">${logged === p ? '已登录 · 切换账号' : '登录 ' + choices[p]}</button>`;
    if ($('#login'))
      $('#login').onclick = () =>
        job(async () => {
          await request('login', { target: target() });
          if (form.isConnected) {
            logged = p;
            loadTarget();
          }
        }, '请在浏览器中授权…');
  }
  f.provider.onchange = loadTarget;
  $('#list').onclick = () =>
    job(async () => {
      const files = await request('list', { target: target() });
      f.file.innerHTML = files
        .map((v) => `<option value="${esc(v.id)}">${esc(v.name)}</option>`)
        .join('');
      if (!files.length) toast('这个位置还没有备份');
    }, '正在读取目录…');
  async function status() {
    const plan = await request('status');
    if (!form.isConnected || page !== 2) return;
    $('#plan').innerHTML = plan
      ? `<div class="bk-plan"><div><strong>${esc(choices[plan.provider])} · ${esc(periods[plan.interval])}</strong><div translate="no" class="tw-mono">${esc(plan.endpoint)}</div>
 <small class="tw-mono">下次备份 ${time(plan.next)} ${plan.last ? ' · 上次 ' + time(plan.last) + (plan.ok ? ' 成功' : ' 失败，' + esc(plan.error)) : ''}</small></div><button class="btn push" id="stop">停用计划</button></div>`
      : '<small>还没有备份计划</small>';
    if (plan)
      $('#stop').onclick = () =>
        job(async () => {
          await request('disable');
          await status();
          toast('已停用并移除计划凭据');
        });
  }
  function setMode(n) {
    if (busy) return;
    page = n;
    restoreMode = f.restoreMode.value = 'merge';
    for (const el of $$('.bk-tabs [data-mode]', root))
      el.setAttribute('aria-pressed', Number(el.dataset.mode) === n);
    $('#plan').innerHTML = '';
    f.repeat.parentElement.hidden = n === 1;
    f.repeat.required = n !== 1;
    $('#frequency').hidden = n !== 2;
    $('#restore-mode').hidden = n !== 1;
    f.consent.required = n === 2;
    f.password.value = f.repeat.value = '';
    f.consent.checked = false;
    updateRestoreHelp();
    loadTarget();
    if (n === 2) run(status);
  }
  function updateRestoreHelp() {
    const replace = restoreMode === 'replace';
    submit.textContent = ['加密并备份', replace ? '预览全量还原' : '解密并合并', '保存计划'][page];
    $('#explain').textContent = page !== 1
      ? 'Zstd 最高压缩 · Argon2id + AES-256-GCM。请保管好密码，遗忘后无法找回。'
      : replace
        ? '用备份替换本机设备、分组及相关设置。请先关闭活动终端和资源，处理未保存文档和传输。'
        : '自动合并新增项，只有冲突时需要选择。密码登录需重新填写，密钥路径和 SSH 别名请在本机核实。';
  }
  f.restoreMode.onchange = () => job(async () => {
    restoreMode = f.restoreMode.value;
    updateRestoreHelp();
    await cancelPreview();
  });
  for (const el of $$('.bk-tabs [data-mode]', root))
    el.onclick = () => setMode(Number(el.dataset.mode));
  setMode(0);
  form.onsubmit = (e) => {
    e.preventDefault();
    job(async () => {
      if (restorePreview?.saving) throw Error('正在恢复，请等待当前操作完成');
      await cancelPreview();
      if (!form.isConnected) return;
      const password = f.password.value;
      if (page !== 1 && password !== f.repeat.value) throw Error('两次输入的密码不一致');
      if (page === 1 && f.provider.value !== 'local' && !f.file.value)
        throw Error('请先读取并选择备份');
      const result = await request(['save', 'open', 'schedule'][page], {
        target: target(),
        password,
        file: f.file.value,
        interval: Number(f.interval.value),
        ...(page === 1 ? { mode: restoreMode } : {}),
      });
      if (!result || !form.isConnected) return;
      f.password.value = f.repeat.value = '';
      if (page === 1) {
        restorePreview = { challenge: result.challenge, mode: restoreMode, saving: false };
        if (!result.challenge || (result.mode ?? 'merge') !== restoreMode) {
          await cancelPreview();
          throw Error('当前版本无法按所选方式恢复，请重新预览');
        }
        if (restoreMode === 'replace') return reviewReplace(result, restorePreview);
        if (result.conflicts.length) return review(result, restorePreview);
        return applyRestore(restorePreview, {});
      }
      if (page === 2) {
        await status();
        f.consent.checked = false;
        toast('定时备份已启用');
        return;
      }
      if (result.public) {
        restorePreview = { challenge: result.challenge, saving: false };
        dialog(
          '请再次确认公开仓库',
          `<div id="backup-review"><p class="danger">任何人都能下载加密包并长期保留副本。建议返回改用私有仓库。</p>${field('输入 ' + result.public + ' 确认公开上传', 'repo', '', '', 'text', true)}</div>`,
          '仍要公开上传',
          async (d) => {
            if (d.get('repo') !== result.public) throw Error('请输入完全一致的仓库名');
            const done = await request('publish', {
              challenge: result.challenge,
              confirm: d.get('repo'),
            });
            restorePreview = null;
            toast('已上传加密包 · ' + bytes(done.size));
          },
        );
        return;
      }
      toast('已备份 · ' + bytes(result.size));
    }, ['压缩并加密中…', '正在解密…', '保存计划中…'][page]);
  };
}

export function refreshCredentialWizard() {
  for (const id of pendingCredentials.keys()) {
    if (!device(id)) pendingCredentials.delete(id);
  }
  if (wizard?.dev && !sameTarget(wizard.dev, device(wizard.dev.id))) {
    pendingCredentials.delete(wizard.dev.id);
    closeWizard();
    toast('当前设备已更改或移除，请在首页核对剩余设备');
  }
}
function closeWizard() {
  wizard = null;
  if (!$('#credential-wizard', modal)) return;
  $('[name=password]', modal).value = '';
  modal.close();
  modal.replaceChildren();
}
function credentialWizard(items) {
  const ids = [...new Set(items.map(({ id }) => id))];
  if (modal.open) {
    toast(ids.length + ' 台设备待补密码，可在首页继续');
    return;
  }
  const flow = (wizard = { index: 0, dev: null, saved: 0 });
  function next() {
    if (wizard !== flow) return;
    for (; flow.index < ids.length; flow.index++) {
      const id = ids[flow.index];
      const latest = device(id);
      if (latest && pendingCredentials.has(id)) {
        step(latest, pendingCredentials.get(id));
        return;
      }
    }
    closeWizard();
    const skipped = ids.filter((id) => pendingCredentials.has(id)).length;
    toast('已补录 ' + flow.saved + ' 台设备' + (skipped ? ' · ' + skipped + ' 台可稍后在首页补录' : ''));
  }
  function step(dev, reason) {
    flow.dev = dev;
    const credential = dev.auth === 'key' ? '私钥口令' : dev.auth === 'config' ? 'SSH 配置登录密码或口令' : '登录密码';
    const issue = reason === 'decryptFailed'
      ? '本机无法解密已保存凭据。钥匙串暂时锁定时，可以先跳过。'
      : '此设备缺少登录凭据。';
    dialog(
      ids.length + ' 台设备待补密码',
      `<section id="credential-wizard">
        <small role="status">第 ${flow.index + 1} / ${ids.length} 台</small>
        <div class="line"><strong class="break">${esc(dev.name)}</strong>${environmentBadge(dev)}</div>
        <p class="break">${esc(labelFor(dev.group))} · ${esc(address(dev))}</p>
        <p>${issue}</p>${field(credential, 'password', '', '', 'password', true)}
        <div class="line">${btn('wizard-skip', null, '跳过此设备', '跳过此设备')}${btn('wizard-later', null, '稍后补录', '稍后补录')}</div>
      </section>`,
      '保存凭据',
      async (form) => {
        const input = $('[name=password]', modal);
        const submitError = '无法保存凭据，请核对设备设置或稍后重试';
        let latest;
        try {
          const snapshot = await call('snapshot');
          latest = snapshot.devices.find(({ id }) => id === dev.id);
        } catch {
          throw Error(submitError);
        }
        if (wizard !== flow || !modal.open || !input.isConnected) return false;
        if (!sameTarget(dev, latest) || !sameTarget(dev, device(dev.id))) {
          pendingCredentials.delete(dev.id);
          input.value = '';
          toast('设备已更改或移除，已跳过');
          flow.dev = null;
          flow.index++;
          try {
            await reload();
          } finally {
            next();
          }
          return false;
        }
        try {
          await call('save_credential', { id: dev.id, device: latest, password: form.get('password') });
        } catch {
          throw Error(submitError);
        }
        input.value = '';
        const current = device(dev.id);
        if (sameTarget(dev, current)) {
          current.saved = true;
          pendingCredentials.delete(dev.id);
          refreshHome();
        }
        if (wizard !== flow || !modal.open || !input.isConnected) return false;
        flow.saved++;
        flow.index++;
        next();
        return false;
      },
    );
    const input = $('[name=password]', modal);
    input.focus();
    $('[data-act=wizard-skip]', modal).onclick = () => {
      if ($('[type=submit]', modal).disabled) return;
      input.value = '';
      flow.index++;
      next();
    };
    $('[data-act=wizard-later]', modal).onclick = closeWizard;
  }
  next();
}
const labels = {
  id: '设备标识',
  host: '主机',
  user: '账号',
  port: '端口',
  key: '密钥路径',
  jump: '跳板',
  group: '分组',
  name: '名称',
  favorite: '收藏',
  auth: '认证',
  font: '字号',
  theme: '主题',
  followSystem: '跟随系统外观',
  lightTheme: '浅色主题',
  darkTheme: '深色主题',
  terminalTheme: '终端配色',
  typeface: '字体',
  cursor: '光标',
  prompt: '提示符',
  lineHeight: '行距',
  bold: '粗体',
  blink: '闪烁',
  completion: '补全',
  autoFiles: '自动打开文件',
  restore: '恢复会话',
  metrics: '性能',
  environment: '环境',
  autoReconnect: '自动重连',
  approvalTtl: '审批等待时间',
  dockRight: '面板右置',
  scale: '界面缩放',
  highContrast: '高对比度',
  language: '语言',
  shortcuts: '快捷键',
  timeout: '连接超时',
  keepalive: '连接保活',
  font_size: '设备终端字号',
  color_scheme: '设备终端配色',
  ui_access: '页面操作级别',
  access: 'MCP 访问级别',
  mode: '审批模式',
  root: 'MCP 文件根目录',
  allow: '自动允许清单',
  saved: '已保存凭据',
  parent: '上级分组',
  workspaces: '工作空间',
  directories: '远程目录收藏',
  'docker-stars': '容器星标',
  widgets: '状态栏小组件',
  shell: 'SSH 与本地终端常用命令',
  powershell: 'PowerShell 常用命令',
};
const labelForKey = (key) => Object.hasOwn(labels, key)
  ? labels[key]
  : '设置项 ' + String(key).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');
const displayValues = {
  auth: { password: '密码', key: '私钥', agent: 'SSH Agent', config: 'SSH 配置' },
  environment: { dev: '开发', test: '测试', prod: '生产' },
  access,
  ui_access: uiAccess,
  mode: modes,
};
function describeValue(key, value) {
  const dict = displayValues[key];
  if (dict && typeof value === 'string' && Object.hasOwn(dict, value)) return dict[value];
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (value == null || value === '') return '—';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}
function replaceBlocked() {
  const blockers = [];
  if (documentBusy()) blockers.push('保存或关闭正在读写的文档');
  if (hasTransfers()) blockers.push('完成或取消传输');
  if (panes().some((p) => p.state !== 'offline' || p.retry))
    blockers.push('关闭活动或正在重连的终端');
  if ($('#drawer:not([hidden]) :is(.resource-bar, #docker-body)'))
    blockers.push('关闭正在使用的资源');
  return blockers.length ? '请先' + blockers.join('、') + '。' : '';
}
async function applyRestore(preview, choices, confirm) {
  if (preview !== restorePreview || preview.saving || !ticket) return false;
  const replace = preview.mode === 'replace';
  if (replace) {
    if (confirm !== 'REPLACE') throw Error('请输入完全一致的 REPLACE');
    const blocked = replaceBlocked();
    if (blocked) throw Error(blocked);
  }
  preview.saving = true;
  const session = ticket.session;
  let done;
  try {
    done = await request('merge', {
      challenge: preview.challenge,
      mode: preview.mode,
      ...(replace ? { confirm } : { choices }),
    });
  } catch (error) {
    if (restorePreview === preview) {
      preview.saving = false;
      if ($('#backup-review', modal)) modal.close();
      await cancelPreview().catch(() => {});
    }
    toast(String(error) + ' · 请重新预览备份', true);
    return false;
  }
  if (ticket?.session === session) lock();
  if (replace && done?.mode !== 'replace') {
    await reload();
    toast('后端未确认全量还原，请核对恢复结果', true);
    return false;
  }
  if (replace) {
    for (const key of Object.keys(localStorage)) {
      if (key === 'workspaces' || key === 'language' || /^(directories|docker-stars):/.test(key))
        localStorage.removeItem(key);
    }
  }
  const items = done.needCredentials || [];
  if (replace || Array.isArray(done.needCredentials)) pendingCredentials.clear();
  for (const { id, reason } of items) pendingCredentials.set(id, reason);
  await reload();
  toast(
    (replace ? '已全量还原' : '已合并') + ' · 新增 ' +
      done.added +
      ' 台，更新 ' +
      done.updated +
      ' 台' +
      (done.plugins ? ' · 插件页有 ' + done.plugins + ' 个待安装' : '') +
      (done.snapshotName ? ' · 本机安全快照 ' + done.snapshotName : '') +
      (done.warnings?.length ? ' · ' + done.warnings.join('；') : ''),
  );
  if (items.length && !document.hidden) credentialWizard(items);
}
function reviewReplace({ summary, localCounts }, preview) {
  const count = (name, key) =>
    `<tr><th scope="row">${name}</th><td>${esc(localCounts?.[key] ?? '—')}</td><td>${esc(summary?.[key] ?? '—')}</td></tr>`;
  dialog(
    '确认全量还原',
    `<section id="backup-review" class="replace-review">
      <p class="danger"><strong>全量还原会替换本机设备、分组和相关设置。</strong></p>
      <table class="restore-counts"><thead><tr><th scope="col">项目</th><th scope="col">本机</th><th scope="col">备份</th></tr></thead>
        <tbody>${count('设备', 'devices')}${count('分组', 'groups')}${count('插件', 'plugins')}</tbody></table>
      <p>现有登录密码和私钥口令会清除。页面权限会重置为只读，MCP 权限会关闭。</p>
      <p>还原前会在本机创建安全快照。快照保留本机数据，请妥善保管。</p>
      ${field('输入 REPLACE 确认全量还原', 'replaceConfirm', '', 'REPLACE', 'text', true)}
    </section>`,
    '确认全量还原',
    (data) => applyRestore(preview, {}, data.get('replaceConfirm')),
    true,
  );
  $('[type=submit]', modal).classList.add('danger');
  $('[name=replaceConfirm]', modal).focus();
}
function review(result, preview) {
  const { conflicts, summary } = result;
  function describe(a, b) {
    if (a?.tabs)
      return (
        a.name +
        ' · ' +
        a.tabs.length +
        ' 个标签 · ' +
        a.tabs
          .map(
            (x) =>
              x.title || (x.panes || []).map((p) => device(p.id)?.name || p.id || '本地终端').join(' / '),
          )
          .join('，')
      );
    if (a && typeof a === 'object' && !Array.isArray(a))
      return [...new Set([...Object.keys(a), ...Object.keys(b || {})])]
        .filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b?.[k]))
        .map((k) => labelForKey(k) + ' ' + describeValue(k, a[k]))
        .join(' · ');
    if (typeof a === 'boolean') return a ? '开启' : '关闭';
    if (Array.isArray(a))
      return a
        .map((x) => x || '根目录')
        .reverse()
        .join(' / ');
    return String(a);
  }
  dialog(
    '合并备份',
    `<section id="backup-review">
 <p>${time(summary.created)} · ${summary.devices} 台设备 · ${summary.groups} 个分组 · ${summary.commands} 条常用命令</p>
 <small>新增 ${result.added} 台设备，保留本机新增的内容。待安装插件 ${result.plugins} 个，可在插件页逐个确认。</small>
 ${
   conflicts.length
     ? `<h3>${conflicts.length} 项冲突</h3><p>选择保留本地将丢弃对应的备份改动。覆盖连接地址或认证信息会清除这台设备旧凭据并关闭 MCP 权限。</p>
 <div class="line"><button type="button" class="btn" data-all="local">全部保留本地</button><button type="button" class="btn" data-all="backup">全部用备份覆盖</button></div>`
     : ''
 }
 ${conflicts
   .map(
     (
       c,
       i,
     ) => `<fieldset><legend>${esc(c.key.startsWith('p:') ? labelForKey(c.name) : c.name)}</legend>
 ${['local', 'backup'].map((v, j) => `<label><input required type="radio" name="c${i}" value="${v}"><span>${j ? '用备份覆盖' : '保留本地'}<small>${esc(describe(j ? c.incoming : c.local, j ? c.local : c.incoming))}</small></span></label>`).join('')}</fieldset>`,
   )
   .join('')}
 </section>`,
    '确认合并',
    async (data) => {
      const choices = Object.fromEntries(
        conflicts.map((c, i) => [c.key, data.get('c' + i) === 'backup']),
      );
      return applyRestore(preview, choices);
    },
    true,
  );
  for (const b of $$('[data-all]', modal))
    b.onclick = () => {
      for (const el of $$('input[type=radio]', modal)) el.checked = el.value === b.dataset.all;
    };
}
