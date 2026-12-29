import { t } from './locale.js';
import './mcp-access.css';
import { getCurrentWindow, UserAttentionType } from '@tauri-apps/api/window';
import {
  $,
  $$,
  app,
  icon,
  btn,
  call,
  esc,
  field,
  modal,
  safeEndpoint,
  segmented,
  dialog,
  toast,
  run,
  access,
  uiAccess,
  modes,
  panel,
  confirmAction,
  time,
  copyText,
} from './common.js';
import { reload, render, renderBar, renderStatus } from './app.js';
import { environmentBadge } from './devices.js';

export function approvalTtl() {
  const value = app.prefs.approvalTtl;
  return Number.isInteger(value) && value >= 30 && value <= 300 ? value : 90;
}
const shellHelp = '全部权限开放自定义 Shell（run_shell）。文件根目录留空或填 / 即可访问全盘。指定子目录只限制文件工具，无法限制 Shell。';
const trustHelp = '完全信任会自动执行非生产设备（含未标环境）的所有授权操作。生产设备执行 Shell、覆盖文件或变更服务仍需确认。';

export function editPolicy(dev) {
  const selected = new Set(dev.allow);
  const template = app.allow || [];
  const currentUiAccess = dev.ui_access || 'write';
  dialog(
    t('设备权限') + ' · ' + dev.name,
    `
    <section class="formsection" id="policy">
      <div class="policy-group">
        <div class="line"><strong>${t('页面手动权限')}</strong><small class="push">${t('本机桌面界面 · 与 MCP 隔离')}</small></div>
        <label>${t('页面操作级别')}</label>${segmented('ui_access', currentUiAccess, uiAccess)}
        <small id="ui-access-help"></small>
      </div>
      <div class="policy-group">
        <div class="line"><strong>${t('MCP 智能体权限')}</strong><small class="push">${t('仅约束外部 AI / MCP 调用')}</small></div>
        <label>${t('MCP 访问级别')}</label>${segmented('access', dev.access, access)}
        <label>${t('审批模式')}</label>${segmented('mode', dev.mode, modes)}
        <small id="mode-help"></small>
        ${field('MCP 文件根目录', 'root', dev.root, '/srv/app')}
        <div id="root-help" role="status"></div>
        <div id="root-presets" class="line"><small>${t('选择子目录')}</small>
          ${['/srv/app', '/opt/app', '/var/www/app'].map(path => `<button type="button" class="btn tw-mono" translate="no" data-root="${path}">${path}</button>`).join('')}
        </div>
        <details><summary>${t('内置命令 · 自动允许清单')}</summary><p>${t('帮我审批模式下，勾选的查询自动执行，其余查询逐次确认。留空使用全部内置查询。Docker 日志可能包含敏感信息，默认取末尾 200 行，支持 --tail 1–1000、--since 5m 和 --timestamps。')}</p>
          <div class="templates">${template.map((cmd) => `<label class="check"><input type="checkbox" name="allow" value="${esc(cmd)}" ${selected.has(cmd) ? 'checked' : ''}>${esc(cmd)}</label>`).join('')}</div></details>
        <label>${t('MCP 规则试算 · 仅预览')}</label>
        <div class="line policy-trial">
          <select id="sample-tool" aria-label="${t('试算工具')}" translate="no"><option value="exec">exec_command</option><option value="run_shell">run_shell</option></select>
          <input id="sample" autocomplete="off" value="uptime">${btn('try', 'Play', '试算', '试算')}</div><small id="verdict"></small>
      </div>
    </section>
  `,
    t('保存权限'),
    async (form) => {
      await call('save', { device: collect(form) });
      await reload();
      toast(t('已保存设备权限'));
    },
    true,
  );
  function collect(form) {
    return {
      ...dev,
      ui_access: form.get('ui_access'),
      mode: form.get('mode'),
      access: form.get('access'),
      root: form.get('root').trim(),
      allow: form.getAll('allow'),
    };
  }
  const help = () => {
    const form = new FormData($('form', modal));
    $('#ui-access-help').textContent = t({
      read: '本机页面及已安装插件仅允许只读查看，禁止执行写入、启停等变更操作。',
      write: '允许在本机页面手动执行读写与状态变更操作（高风险操作执行前仍需确认）。',
      all: '开放全部页面手动能力，允许已安装插件在单独授权后使用交互式终端等高级功能。',
    }[form.get('ui_access')]);
    const level = form.get('access');
    const root = form.get('root').trim();
    const restricted = level === 'read' || level === 'write';
    const warning = restricted && (!root || root === '/' || root === '/root');
    const hint = $('#root-help');
    hint.classList.toggle('tw-alert', warning || level === 'all');
    hint.hidden = level === 'off';
    hint.textContent = t(level === 'all' ? shellHelp : warning
      ? '请指定有效子目录。未设置 MCP 文件根目录时，文件工具与 head、tail、grep 不可用。'
      : '文件工具仅能访问指定子目录。');
    $('#root-presets').hidden = !restricted;
    $('#mode-help').textContent = {
      full: t(trustHelp),
      ask: t('每次操作须确认，超时自动拒绝。') + ' ' + approvalTtl() + ' s',
      auto: t('自动允许清单内的查询。执行 Shell、写入或变更服务需要确认。'),
    }[form.get('mode')];
    $('#verdict').textContent = '';
  };
  for (const button of $$('[data-root]', modal)) {
    button.onclick = () => {
      const input = $('[name=root]', modal);
      input.value = button.dataset.root;
      input.focus();
      help();
    };
  }
  $('form', modal).oninput = help;
  help();
  $('[data-act=try]', modal).onclick = () =>
    run(async () => {
      const verdict = await call('permission', {
        device: collect(new FormData($('form', modal))),
        action: { kind: $('#sample-tool').value, command: $('#sample').value },
      });
      $('#verdict').textContent =
        t({ deny: '拦截', ask: '需确认', allow: '自动允许' }[verdict.decision]) +
        ' · ' +
        t(verdict.reason) + (verdict.preview ? ' · ' + verdict.preview : '');
    });
  $('#sample').onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('[data-act=try]', modal).click();
    }
  };
}
export function setupSearch() {
  const input = $('#setting-search');
  const words = {
    general:
      '语言 缩放 高对比度 更新 开机 自启 启动 重连 引导 终端 快捷键 诊断 补全 文件 隧道 性能 审批 通知 等待时间 startup update keyboard',
    appearance: '主题 字体 配色 自动深色 外观 命令行 光标 美化 theme font dark',
    extensions: '插件 安装 Docker plugin',
    commands: '命令 补全 本地 shell',
    backup: '备份 云盘 加密 恢复 定时 WebDAV Github Gitee Google Microsoft backup',
    connect: 'MCP 接入 令牌 密钥 秘钥 端口 HTTP stdio token key TernDock',
    policy: '内置 规则 允许 审批 过滤 policy',
    audit: '操作 历史 审核 记录 audit',
  };
  const tabs = $$('.subtabs [data-act^=sec-]');
  input.oninput = () => {
    const q = input.value.trim().toLowerCase();
    for (const b of tabs)
      b.hidden = !(b.textContent + ' ' + words[b.dataset.act.slice(4)]).toLowerCase().includes(q);
    for (const row of $$('.prefs .pref')) row.hidden = !row.textContent.toLowerCase().includes(q);
    input.setAttribute('aria-invalid', String(tabs.every((b) => b.hidden)));
  };
  input.onkeydown = (e) => {
    if (e.key === 'Enter') tabs.find((b) => !b.hidden)?.click();
    if (e.key === 'Escape') {
      input.value = '';
      input.oninput();
    }
  };
}
export function securityPage() {
  return `<div class="page settings-page" data-section="${esc(app.security)}"><div class="page-title"><h1>${t('设置')}</h1><input id="setting-search" type="search" placeholder="${t('搜索设置')}" aria-label="搜索设置"><div class="push">${app.security === 'connect' ? switcher() : ''}</div></div>
    <div class="subtabs">${Object.entries({
      general: '通用',
      appearance: '外观',
      extensions: '插件',
      commands: '常用命令',
      backup: '备份',
      connect: 'MCP 接入',
      policy: '内置规则',
      audit: '操作记录',
    })
      .map(([key, text]) => btn('sec-' + key, null, text, text, app.security === key ? 'on' : ''))
      .join('')}</div>
    <div id="security-content"></div></div>`;
}
function switcher() {
  return btn(
    'toggle',
    'Power',
    app.enabled ? '暂停 MCP' : '启用 MCP',
    app.enabled ? '暂停 MCP' : '启用 MCP',
    app.enabled ? 'danger' : '',
  );
}
// Keep credentials out of snapshots, page markup and notifications.
let disclosure = 0;
let hideTimer;
export function hideMcpToken() {
  disclosure++;
  clearTimeout(hideTimer);
  const field = $('#mcp-token');
  if (!field) return;
  field.value = '';
  const button = $('[data-act=reveal-token]');
  button.textContent = t('查看令牌');
  button.title = button.textContent;
  button.setAttribute('aria-label', button.title);
  button.setAttribute('aria-pressed', 'false');
  button.disabled = false;
}
window.addEventListener('blur', hideMcpToken);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hideMcpToken();
});
async function tokenAction(copy) {
  const field = $('#mcp-token');
  if (!field || app.error) return;
  if (!copy && field.value) return hideMcpToken();
  const current = disclosure;
  const button = $(copy ? '[data-act=copy-token]' : '[data-act=reveal-token]');
  button.disabled = true;
  try {
    const config = await call('config', { type: 'stdio' });
    if (!field.isConnected || current !== disclosure || document.hidden) return;
    const token = config?.mcpServers?.terntty?.env?.SSH_AS_TOKEN;
    if (typeof token !== 'string' || !token) throw Error(t('令牌不可用，请检查 MCP 服务状态'));
    if (copy) {
      hideMcpToken();
      await copyText(token, '已复制 MCP 令牌，可粘贴到 TernDock');
      return;
    }
    field.value = token;
    button.textContent = t('隐藏令牌');
    button.title = button.textContent;
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', 'true');
    hideTimer = setTimeout(hideMcpToken, 20000);
  } finally {
    button.disabled = false;
  }
}
export async function securityContent() {
  const el = $('#security-content');
  if (!el) return;
  if (app.security === 'connect') {
    const enabled = app.devices.filter((d) => d.access !== 'off');
    const pluginTools = (app.tools || [])
      .filter((t) => t.enabled && t.mcp?.length)
      .flatMap((t) =>
        t.mcp.map((method) => ({
          name: 'plugin_' + t.id.replace('.', '_') + '_' + method.name,
          count: enabled.filter((d) => t.mcpScopes?.includes(d.id)).length,
        })),
      );
    el.innerHTML = `<div class="block">
      <div class="line">${icon('PlugZap', 18)}<div><h3>本机 MCP 服务</h3><small>${esc(app.endpoint)}</small></div><span class="push mcp-state" role="status" data-enabled="${app.enabled && !app.error}">${app.error ? '异常' : app.enabled ? '已启用' : '已暂停'}</span></div>
      ${app.error ? `<p class="danger">${esc(app.error)}</p>` : '<p>智能体使用同一份设备清单，所有请求都经过设备策略和审批。仅授权选中的设备。这里仅改变当前状态，启动行为请在通用中设置。</p>'}
      ${app.error ? '' : `<section class="mcp-access">
        <label for="mcp-token">${t('MCP 访问令牌')}</label>
        <div class="line">
          <input id="mcp-token" type="text" readonly autocomplete="off" spellcheck="false" placeholder="••••••••••••••••••••••••" aria-describedby="mcp-token-tip">
          ${btn('reveal-token', null, '查看令牌', '查看令牌')}
          ${btn('copy-token', 'Copy', '复制令牌', '复制令牌', 'primary')}
        </div>
        <small id="mcp-token-tip">${t('连接 TernDock 可直接复制令牌。查看后 20 秒或切换窗口时自动隐藏。')}</small>
      </section>
      <div class="line mcp-actions">${btn('copy-stdio', 'Copy', '复制 stdio 配置', '复制 stdio 配置')}${btn('copy-http', 'Copy', '复制 HTTP 配置', '复制 HTTP 配置')}${btn('rotate', 'RefreshCw', '重置令牌', '重置令牌', 'push')}</div>
      <small>${t('配置包含访问令牌，请勿分享。重置后需重新连接所有客户端。')}</small>`}
    </div>
    <div class="section-title"><h3>已授权 ${enabled.length} 台设备</h3></div>
    <p>在首页将鼠标移到设备上，点击盾牌图标即可分别设置页面手动权限和 MCP 智能体权限。</p>
    ${
      pluginTools.length
        ? `<div class="block"><h3>插件工具</h3>
    ${pluginTools.map((t) => `<div class="line"><code>${esc(t.name)}</code><small class="push">${t.count ? '已授权 ' + t.count + ' 台设备' : '未开放'}</small></div>`).join('')}
    <small>在插件中心的「已安装 → … → 管理权限」中逐台授权。授权变动后请刷新智能体工具列表。</small></div>`
        : ''
    }`;
    $('#mcp-token', el)?.addEventListener('focus', (e) => e.target.select());
    hideMcpToken();
  } else if (app.security === 'policy') {
    el.innerHTML = `<div class="block"><h3>设备权限始终优先</h3><p>${t(shellHelp)}</p><p>${t(trustHelp)}</p>
      <details><summary>查看全部内置命令</summary><p>只读查询</p><div class="chips">${[...app.allow, 'systemctl status/is-active/is-enabled <服务名>'].map((cmd) => `<code>${esc(cmd)}</code>`).join('')}</div>
      <p>${t('服务变更 · 需要全部权限')}</p><div class="chips">${app.manage.map((cmd) => `<code>${esc(cmd)} &lt;服务名&gt;</code>`).join('')}</div></details></div>
      <p class="padded">单台设备的权限和命令试算位于首页设备行的「设备权限」。</p>`;
  } else {
    const logs = await call('audit');
    if (!el.isConnected || app.security !== 'audit') return;
    el.innerHTML = `<div class="line"><input id="filter-log" aria-label="筛选操作记录" placeholder="筛选设备、动作或结果">${btn('sec-audit', 'RefreshCw', '刷新')}${btn('export-log', 'Download', '导出最近 300 条', '导出')}</div><div id="logs"></div>`;
    const draw = () => {
      const q = $('#filter-log').value.toLowerCase();
      $('#logs').innerHTML =
        logs
          .filter((row) => JSON.stringify(row).toLowerCase().includes(q))
          .map(
            (row) =>
              `<div class="log"><div><strong>${esc(row.device)}</strong><small>${time(row.ts)}</small></div><code>${esc(row.action)}</code><small>${esc(row.result)}</small></div>`,
          )
          .join('') || '<p class="empty">暂无匹配记录</p>';
    };
    $('#filter-log').oninput = draw;
    draw();
    $('[data-act=export-log]', el).onclick = () =>
      copyText(JSON.stringify(logs, null, 2), '已复制 JSON 记录');
  }
}
export async function securityAction(action, id) {
  if (action.startsWith('sec-')) {
    app.security = action.slice(4);
    app.page = 'security';
    render();
    return;
  }

  if (action === 'copy-token' || action === 'reveal-token') return tokenAction(action === 'copy-token');
  if (action === 'toggle' || action === 'rotate') hideMcpToken();
  if (action === 'rotate')
    confirmAction('重置接入令牌', '所有旧配置立即失效，待审批请求将取消。', async () => {
      await call('toggle', { enabled: app.enabled, rotate: true });
      await reload();
      toast('令牌已重置');
    });
  if (action === 'toggle') {
    await call('toggle', { enabled: !app.enabled });
    await reload();
  }
  if (action.startsWith('copy-')) {
    const data = await call('config', { type: action.slice(5) });
    await copyText(JSON.stringify(data, null, 2), '已复制接入配置');
  }
  if (['approve', 'reject'].includes(action)) {
    const item = app.queue.find((item) => String(item.id) === id);
    if (responding.has(id) || resolved.has(id) || !item || !remaining(item.expires)) {
      countdown();
      return;
    }
    if (action === 'approve' && item.environment === 'prod') {
      if (!queueIsOpen()) return;
      const card = $$('.approval', queueRoot).find((el) => el.dataset.id === id);
      const check = card?.querySelector('[data-confirm-production]');
      if (!check?.checked) {
        check?.focus();
        return;
      }
    }
    responding.add(id);
    countdown();
    try {
      await call('respond', { id, approve: action === 'approve' });
      resolved.add(id);
      await poll();
    } finally {
      responding.delete(id);
      countdown();
    }
  }
}
const riskNames = { shell: '自定义 Shell', query: '只读查询', change: '写入变更', service: '服务变更', overwrite: '覆盖文件' };
const environmentNames = { dev: '开发', test: '测试', prod: '生产' };
const riskName = (item, compact = false) => Object.hasOwn(riskNames, item.risk)
  ? t(riskNames[item.risk]) : compact ? '风险未知' : '风险未知，请仔细核对';
const environmentName = (item) => Object.hasOwn(environmentNames, item.environment)
  ? environmentNames[item.environment] : '环境未标记';
const remaining = (expires) =>
  Number.isFinite(Number(expires)) ? Math.max(0, Number(expires) - Math.floor(Date.now() / 1000)) : 0;
const responding = new Set();
const resolved = new Set();
const notified = new Set();
let countdownTimer, queueRoot, pendingOpen, polling;
const queueObserver = new MutationObserver(() => {
  if (queueRoot && !queueIsOpen()) stopCountdown();
});
const queueIsOpen = () =>
  queueRoot?.isConnected && !queueRoot.closest('[hidden]') && !queueRoot.closest('dialog:not([open])');

function approvalCard(item) {
  const prod = item.environment === 'prod';
  return `<section class="approval" data-id="${esc(item.id)}" tabindex="-1">
      <div class="line approval-meta"><strong>${esc(item.device)}</strong>${environmentBadge(item) || `<small>${t('环境未标记')}</small>`}
        <small class="approval-risk" title="${riskName(item)}">${riskName(item, true)}</small><small class="push approval-expiry" data-expiry="${esc(item.expires)}"></small></div>
      <small><span class="tw-mono" translate="no">${esc(safeEndpoint(item.host) || '地址不可用')}</span> · MCP · ${t(access[item.access] || '权限未知')} · ${t(modes[item.mode] || '模式未知')}</small>
      ${prod ? `<p class="approval-prod-warning"><strong>${t('生产环境')}</strong> · ${t('批准前请核对设备、操作与影响。')}</p>` : ''}
      ${item.action?.kind === 'run_shell' ? `<div class="shell-preview">
        <strong>${t('脱敏预览')} · run_shell · ${esc(item.action.timeout_secs)} s</strong>
        <pre translate="no">${esc(item.action.command)}</pre>
        <small>${t('参数已隐藏。仅在了解脚本来源和影响时批准。')}</small>
      </div>` : `<details><summary>${t('脱敏预览')}</summary><div></div></details>`}
      ${prod ? `<label class="check"><input type="checkbox" data-confirm-production>${t('我已核对生产设备与操作影响')}</label>` : ''}
      <div class="line">${btn('reject', 'X', '拒绝', '拒绝')}${btn('approve', 'Check', '批准一次', '批准一次', prod ? 'danger approval-prod-button' : '')}</div>
    </section>`;
}
export function queuePanel() {
  if (modal.open && !modal.classList.contains('home-queue')) return;
  const focused = document.activeElement;
  const previous = focused?.closest('.approval');
  const scroll = queueRoot?.scrollTop || 0;
  const title = '待审批 · ' + app.queue.length;
  const body = `<div class="queue">${
    app.queue
      .map(approvalCard)
      .join('') || `<div class="empty">${icon('Inbox', 32)}<p>没有待审批的请求</p></div>`
  }</div>`;
  if (app.page !== 'term' || modal.matches('.home-queue[open]')) {
    modal.className = 'home-queue';
    modal.innerHTML =
      '<div class="heading"><h2>' + title + '</h2>' + btn('cancel', 'X', '关闭') + '</div>' + body;
    if (!modal.open) modal.showModal();
    startCountdown($('.queue', modal));
  } else {
    app.drawer = 'queue';
    panel(title, body);
    app.cancelPanel = () => {
      queueRoot?.replaceChildren();
      stopCountdown();
    };
    startCountdown($('#drawer .queue'));
  }
  if (!queueRoot) return;
  queueRoot.scrollTop = scroll;
  const items = new Map(app.queue.map((item) => [String(item.id), item]));
  for (const card of $$('.approval', queueRoot)) {
    const item = items.get(card.dataset.id);
    const details = $('details', card);
    if (details) details.ontoggle = () => {
      const body = $('div', details);
      if (!details.open) return body.replaceChildren();
      const action = item.action?.action || item.action;
      body.innerHTML = `<pre translate="no">${esc(action?.command || item.summary)}</pre>
        ${action?.path ? `<p class="break" translate="no">路径 ${esc(action.path)}</p>` : ''}
        ${action?.kind === 'write' ? `<pre translate="no">${esc(action.content)}</pre>` : ''}
        <p class="break">${esc(item.reason)}</p>`;
    };
    const check = $('input', card);
    if (check) check.onchange = countdown;
  }
  if (previous) {
    const card = $$('.approval', queueRoot).find((el) => el.dataset.id === previous.dataset.id);
    const control = card && $$('button, summary, input', card).find((el) =>
      el.tagName === focused.tagName && el.dataset.act === focused.dataset.act && !el.disabled);
    const target = control || card || queueRoot.parentElement.querySelector('.heading button');
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'nearest' });
  }
}
function countdown() {
  if (!queueIsOpen()) return stopCountdown();
  for (const el of $$('[data-expiry]', queueRoot)) {
    const seconds = remaining(el.dataset.expiry);
    const label = seconds ? seconds + ' 秒' : '已超时';
    if (el.textContent !== label) el.textContent = label;
    el.classList.toggle('danger', seconds <= 15);
    const card = el.closest('.approval');
    const disabled = !seconds || responding.has(card.dataset.id) || resolved.has(card.dataset.id);
    const check = $('input', card);
    if (check) check.disabled = disabled;
    $('[data-act=reject]', card).disabled = disabled;
    $('[data-act=approve]', card).disabled = disabled || !!(check && !check.checked);
  }
}
function stopCountdown() {
  clearInterval(countdownTimer);
  countdownTimer = null;
  queueRoot = null;
  queueObserver.disconnect();
}
function startCountdown(root) {
  stopCountdown();
  queueRoot = root;
  queueObserver.observe(root.parentElement, { childList: true, attributes: true, attributeFilter: ['hidden', 'open'] });
  countdown();
  if (queueRoot) countdownTimer = setInterval(countdown, 1000);
}
window.addEventListener('focus', countdown);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) countdown();
});
window.addEventListener('pagehide', stopCountdown);
modal.addEventListener('close', () => {
  if (!modal.open && modal.classList.contains('home-queue')) {
    stopCountdown();
    modal.replaceChildren();
  }
  if (pendingOpen && !modal.open) run(() => openApprovals(pendingOpen.id));
});

export async function openApprovals(id) {
  const intent = { id };
  pendingOpen = intent;
  if (polling) await polling;
  await poll();
  if (pendingOpen !== intent) return;
  if (modal.open && !modal.classList.contains('home-queue')) {
    toast('请先完成或关闭当前窗口，待审批列表随后打开');
    return;
  }
  pendingOpen = null;
  queuePanel();
  const item = app.queue.find((item) => String(item.id) === String(id) && remaining(item.expires));
  if (!item || id == null || !queueRoot) return;
  const card = $$('.approval', queueRoot).find((el) => el.dataset.id === String(id));
  card?.scrollIntoView({ block: 'nearest' });
  card?.focus({ preventScroll: true });
}

const notificationFallback = '系统通知不可用，仍可通过应用或托盘查看待审批请求';
export async function enableApprovalNotifications() {
  if (app.platform === 'windows') {
    toast('Windows 通过系统托盘发送审批通知');
    return;
  }
  try {
    if (typeof Notification !== 'undefined') {
      const permission = Notification.permission === 'granted'
        ? 'granted'
        : await Notification.requestPermission();
      if (permission === 'granted') return toast('已启用系统审批通知');
    }
  } catch {}
  toast(notificationFallback);
}
function notifyApprovals(items) {
  toast('有新的智能体操作等待审批');
  try {
    void getCurrentWindow().requestUserAttention(UserAttentionType.Critical).catch(() => {});
  } catch {}
  if (app.platform === 'windows' || typeof Notification !== 'function') return;
  try {
    if (Notification.permission !== 'granted') return;
    const metadata = [...new Set(items.map((item) =>
      environmentName(item) + ' · ' + riskName(item)))];
    const notice = new Notification('TernTTY · 待审批', {
      body: items.length + ' 项请求 · ' + metadata.join('；'),
    });
    notice.onclick = () => {
      notice.close();
      run(() => call('show_approvals', { id: items[0].id }));
    };
  } catch {}
}
export function poll() {
  if (!polling) {
    polling = call('queue').then((queue) => {
      const live = new Set(queue.map((item) => String(item.id)));
      for (const id of resolved) if (!live.has(id)) resolved.delete(id);
      if (JSON.stringify(app.queue) !== JSON.stringify(queue)) {
        app.queue = queue;
        renderBar();
        renderStatus();
        if (app.drawer === 'queue' || modal.matches('.home-queue[open]')) queuePanel();
      }
      const added = queue.filter((item) => {
        if (!remaining(item.expires) || notified.has(item.id)) return false;
        notified.add(item.id);
        return true;
      });
      if (added.length) notifyApprovals(added);
    }).finally(() => { polling = null; });
  }
  return polling;
}
