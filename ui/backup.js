import { Channel, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  $,
  $$,
  app,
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
} from './common.js';
import { reload } from './app.js';
import './backup.css';

let ticket,
  timer,
  generation = 0,
  unlocking = false;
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
function lock(notify = true) {
  generation++;
  clearTimeout(timer);
  if ((ticket || unlocking) && notify) run(() => invoke('backup_lock'));
  unlocking = false;
  $('#backup')?.remove();
  ticket = null;
  if ($('#backup-review', modal)) {
    modal.close();
    modal.innerHTML = '';
  }
  if (active()) backupPage();
}
export function leaveBackup() {
  if (!active() && (ticket || unlocking)) lock();
}
listen('backup-locked', () => lock(false));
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
 <div class="bk-tabs">${['创建备份', '恢复数据', '定时备份'].map((l, i) => `<button data-mode="${i}">${l}</button>`).join('')}</div>
 <div id="plan"></div>
 <form id="backup-form" class="formsection" autocomplete="off">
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
  let mode = 0,
    logged = '',
    busy = false;
  f.interval.value = '24';
  const job = async (fn, msg = '正在处理…') => {
    if (busy) return;
    busy = true;
    form.inert = true;
    $('#progress').textContent = msg;
    try {
      await fn();
    } catch (e) {
      if (form.isConnected) toast(e, true);
    } finally {
      busy = false;
      form.inert = false;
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
    $('#remote').hidden = mode !== 1 || p === 'local';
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
    if (!form.isConnected || mode !== 2) return;
    $('#plan').innerHTML = plan
      ? `<div class="bk-plan"><div><strong>${esc(choices[plan.provider])} · ${esc(periods[plan.interval])}</strong> ${esc(plan.endpoint)}
 <small>下次备份 ${time(plan.next)} ${plan.last ? ' · 上次 ' + time(plan.last) + (plan.ok ? ' 成功' : ' 失败，' + esc(plan.error)) : ''}</small></div><button class="btn push" id="stop">停用计划</button></div>`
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
    mode = n;
    for (const el of $$('.bk-tabs [data-mode]', root))
      el.setAttribute('aria-pressed', Number(el.dataset.mode) === n);
    $('#plan').innerHTML = '';
    f.repeat.parentElement.hidden = n === 1;
    f.repeat.required = n !== 1;
    $('#frequency').hidden = n !== 2;
    f.consent.required = n === 2;
    f.password.value = f.repeat.value = '';
    f.consent.checked = false;
    submit.textContent = ['加密并备份', '解密并合并', '保存计划'][n];
    $('#explain').textContent =
      n === 1
        ? '自动合并新增项，只有冲突时需要选择。密码登录需重新填写，密钥路径和 SSH 别名请在本机核实。'
        : 'Zstd 最高压缩 · Argon2id + AES-256-GCM。请保管好密码，遗忘后无法找回。';
    loadTarget();
    if (n === 2) run(status);
  }
  for (const el of $$('.bk-tabs [data-mode]', root))
    el.onclick = () => setMode(Number(el.dataset.mode));
  setMode(0);
  form.onsubmit = (e) => {
    e.preventDefault();
    job(async () => {
      const password = f.password.value;
      if (mode !== 1 && password !== f.repeat.value) throw Error('两次输入的密码不一致');
      if (mode === 1 && f.provider.value !== 'local' && !f.file.value)
        throw Error('请先读取并选择备份');
      const result = await request(['save', 'open', 'schedule'][mode], {
        target: target(),
        password,
        file: f.file.value,
        interval: Number(f.interval.value),
      });
      if (!result || !form.isConnected) return;
      f.password.value = f.repeat.value = '';
      if (mode === 1) {
        if (result.conflicts.length) return review(result);
        return applyMerge(result.challenge, {});
      }
      if (mode === 2) {
        await status();
        f.consent.checked = false;
        toast('定时备份已启用');
        return;
      }
      if (result.public) {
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
            toast('已上传加密包 · ' + bytes(done.size));
          },
        );
        return;
      }
      toast('已备份 · ' + bytes(result.size));
    }, ['压缩并加密中…', '正在解密…', '保存计划中…'][mode]);
  };
}
const labels = {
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
};
async function applyMerge(challenge, choices) {
  const done = await request('merge', { challenge, choices });
  lock();
  await reload();
  toast(
    '已合并 · 新增 ' +
      done.added +
      ' 台，更新 ' +
      done.updated +
      ' 台' +
      (done.plugins ? ' · 插件页有 ' + done.plugins + ' 个待安装' : ''),
  );
}
function review(result) {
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
              x.title || x.panes.map((p) => device(p.id)?.name || p.id || '本地终端').join(' / '),
          )
          .join('，')
      );
    if (a && typeof a === 'object' && !Array.isArray(a))
      return Object.keys(a)
        .filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]))
        .map(
          (k) =>
            (labels[k] || k) +
            ' ' +
            (typeof a[k] === 'boolean' ? (a[k] ? '是' : '否') : a[k] || '—'),
        )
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
     ) => `<fieldset><legend>${esc(c.key.startsWith('p:') ? labels[c.name] || c.name : c.name)}</legend>
 ${['local', 'backup'].map((v, j) => `<label><input required type="radio" name="c${i}" value="${v}"><span>${j ? '用备份覆盖' : '保留本地'}<small>${esc(describe(j ? c.incoming : c.local, j ? c.local : c.incoming))}</small></span></label>`).join('')}</fieldset>`,
   )
   .join('')}
 </section>`,
    '确认合并',
    async (data) => {
      const choices = Object.fromEntries(
        conflicts.map((c, i) => [c.key, data.get('c' + i) === 'backup']),
      );
      await applyMerge(result.challenge, choices);
    },
    true,
  );
  for (const b of $$('[data-all]', modal))
    b.onclick = () => {
      for (const el of $$('input[type=radio]', modal)) el.checked = el.value === b.dataset.all;
    };
}
