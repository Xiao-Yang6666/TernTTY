import { t } from './locale.js';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { UserAttentionType } from '@tauri-apps/api/window';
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
  segmented,
  dialog,
  toast,
  run,
  access,
  modes,
  panel,
  confirmAction,
  time,
} from './common.js';
import { reload, render, renderBar, renderStatus } from './app.js';
export function editPolicy(dev) {
  const selected = new Set(dev.allow);
  const template = app.allow || [];
  dialog(
    '智能体权限 · ' + dev.name,
    `
    <section class="formsection" id="policy">
      <label>设备权限上限 · MCP 与 Docker 管理</label>${segmented('access', dev.access, access)}
      <small>只读允许查询，读写增加目录和文本写入，全部增加 MCP 服务管理。已授权的 Docker 插件在读写或全部时可手动确认启停容器。</small>
      <label>审批模式</label>${segmented('mode', dev.mode, modes)}
      <small id="mode-help"></small>
      ${field('MCP 文件根目录', 'root', dev.root, '如 /srv/app，留空关闭文件工具')}
      <details><summary>内置命令 · 自动允许清单</summary><p>帮我审批模式下，勾选的查询自动执行，其余查询逐次确认。留空使用全部内置查询。Docker 日志可能包含敏感信息，默认取末尾 200 行，支持 --tail 1–1000、--since 5m 和 --timestamps。</p>
        <div class="templates">${template.map((cmd) => `<label class="check"><input type="checkbox" name="allow" value="${esc(cmd)}" ${selected.has(cmd) ? 'checked' : ''}>${esc(cmd)}</label>`).join('')}</div></details>
      <label>规则试算 · 仅预览</label>
      <div class="line"><input id="sample" value="uptime">${btn('try', 'Play', '试算', '试算')}</div><small id="verdict"></small>
    </section>
  `,
    '保存权限',
    async (form) => {
      await call('save', { device: collect(form) });
      await reload();
      toast('已保存设备权限');
    },
  );
  function collect(form) {
    return {
      ...dev,
      mode: form.get('mode'),
      access: form.get('access'),
      root: form.get('root').trim(),
      allow: form.getAll('allow'),
    };
  }
  const help = () => {
    const form = new FormData($('form', modal));
    $('#mode-help').textContent = {
      full: '即使完全访问也受设备权限、授权路径和命令模板限制。覆盖文件和服务变更始终确认。',
      ask: '每次操作均需本人批准一次，90 秒未处理自动拒绝。',
      auto: '自动允许内置查询。写入、服务变更和未自动允许的查询由你确认。',
    }[form.get('mode')];
    $('#verdict').textContent = '';
  };
  $('form', modal).oninput = help;
  help();
  $('[data-act=try]', modal).onclick = () =>
    run(async () => {
      const verdict = await call('permission', {
        device: collect(new FormData($('form', modal))),
        action: { kind: 'exec', command: $('#sample').value },
      });
      $('#verdict').textContent =
        { deny: '拦截', ask: '需确认', allow: '自动允许' }[verdict.decision] +
        ' · ' +
        verdict.reason;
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
      '语言 缩放 高对比度 更新 开机 自启 启动 重连 引导 终端 快捷键 诊断 补全 文件 隧道 性能 startup update keyboard',
    appearance: '主题 字体 配色 自动深色 外观 命令行 光标 美化 theme font dark',
    extensions: '插件 安装 Docker plugin',
    commands: '命令 补全 本地 shell',
    backup: '备份 云盘 加密 恢复 定时 WebDAV Github Gitee Google Microsoft backup',
    connect: 'MCP 接入 令牌 端口 HTTP stdio token',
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
  return `<div class="page"><div class="page-title"><h1>${t('设置')}</h1><input id="setting-search" type="search" placeholder="${t('搜索设置')}" aria-label="搜索设置"><div class="push">${app.security === 'connect' ? switcher() : ''}</div></div>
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
    app.enabled ? 'danger' : 'primary',
  );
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
      <div class="line"><div class="tile mint">${icon('PlugZap', 22)}</div><div><h3>本机 MCP 服务</h3><small>${esc(app.endpoint)}</small></div><span class="push tag ${app.enabled ? 'read' : 'off'}">${app.error ? '异常' : app.enabled ? '已启用' : '已暂停'}</span></div>
      ${app.error ? `<p class="danger">${esc(app.error)}</p>` : '<p>智能体使用同一份设备清单，所有请求都经过设备策略和审批。仅授权选中的设备。这里仅改变当前状态，启动行为请在通用中设置。</p>'}
      <div class="line">${btn('copy-stdio', 'Copy', '复制 stdio 配置', '复制 stdio 配置')}${btn('copy-http', 'Copy', '复制 HTTP 配置', '复制 HTTP 配置')}${btn('rotate', 'RefreshCw', '重置令牌', '重置令牌', 'push')}</div>
      <small>复制内容包含本机访问令牌，重置后需更新智能体配置。</small>
    </div>
    <div class="section-title"><h3>已授权 ${enabled.length} 台设备</h3></div>
    <p>在首页将鼠标移到设备上，点击盾牌图标即可设置访问范围和审批方式。</p>
    ${
      pluginTools.length
        ? `<div class="block"><h3>插件工具</h3>
    ${pluginTools.map((t) => `<div class="line"><code>${esc(t.name)}</code><small class="push">${t.count ? '已授权 ' + t.count + ' 台设备' : '未开放'}</small></div>`).join('')}
    <small>在插件中心的「已安装 → … → 管理权限」中逐台授权。授权变动后请刷新智能体工具列表。</small></div>`
        : ''
    }`;
  } else if (app.security === 'policy') {
    el.innerHTML = `<div class="block"><h3>设备权限始终优先</h3><p>即使智能体选择完全访问，也只可使用本机开放的内置命令和文件工具。系统管理、脚本和复合命令默认拦截。人工终端独立使用。</p>
      <details><summary>查看全部内置命令</summary><p>只读查询</p><div class="chips">${[...app.allow, 'systemctl status/is-active/is-enabled <服务名>'].map((cmd) => `<code>${esc(cmd)}</code>`).join('')}</div>
      <p>服务变更 · 全部权限并确认一次</p><div class="chips">${app.manage.map((cmd) => `<code>${cmd} &lt;服务名&gt;</code>`).join('')}</div></details></div>
      <p class="padded">单台设备的权限和命令试算位于首页设备行的「智能体权限」。</p>`;
  } else {
    const logs = await call('audit');
    el.innerHTML = `<div class="line"><input id="filter-log" placeholder="筛选设备、动作或结果">${btn('sec-audit', 'RefreshCw', '刷新')}${btn('export-log', 'Download', '导出最近 300 条', '导出')}</div><div id="logs"></div>`;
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
      run(async () => {
        await navigator.clipboard.writeText(JSON.stringify(logs, null, 2));
        toast('已复制 JSON 记录');
      });
  }
}
export async function securityAction(action, id) {
  if (action.startsWith('sec-')) {
    app.security = action.slice(4);
    app.page = 'security';
    render();
    return;
  }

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
    await navigator.clipboard.writeText(JSON.stringify(data, null, 2));
    toast('已复制接入配置');
  }
  if (['approve', 'reject'].includes(action)) {
    await call('respond', { id, approve: action === 'approve' });
    await poll();
  }
}
export function queuePanel() {
  const title = '待审批 · ' + app.queue.length;
  const body = `<div class="queue">${
    app.queue
      .map(
        (item) => `<section class="approval" data-id="${item.id}">
      <div class="line">${icon('Bot')}<strong>MCP</strong><small class="push" data-expiry="${item.expires}"></small></div>
      <h3>${esc(item.device)}</h3><small>${esc(item.host)} · ${access[item.access]} · ${modes[item.mode]}</small>
      <pre>${esc(item.summary)}</pre>${(item.action.action || item.action).kind === 'write' ? `<pre>${esc((item.action.action || item.action).content)}</pre>` : ''}
      <p>${esc(item.reason)}</p><div class="line">${btn('reject', 'X', '拒绝', '拒绝')}${btn('approve', 'Check', '批准一次', '批准一次', 'primary')}</div>
    </section>`,
      )
      .join('') || `<div class="empty">${icon('Inbox', 32)}<p>没有待审批的请求</p></div>`
  }</div>`;
  if (app.page === 'home') {
    modal.className = 'home-queue';
    modal.innerHTML =
      '<div class="heading"><h2>' + title + '</h2>' + btn('cancel', 'X', '关闭') + '</div>' + body;
    if (!modal.open) {
      modal.addEventListener(
        'close',
        () => {
          if (modal.classList.contains('home-queue')) modal.replaceChildren();
        },
        { once: true },
      );
      modal.showModal();
    }
  } else {
    app.drawer = 'queue';
    panel(title, body);
  }
  countdown();
}
function countdown() {
  $$('[data-expiry]').forEach(
    (el) =>
      (el.textContent = Math.max(0, el.dataset.expiry - Math.floor(Date.now() / 1000)) + ' 秒'),
  );
}
let polling = false;
export async function poll() {
  if (polling) return;
  polling = true;
  try {
    const queue = await call('queue');
    if (app.queue.map((q) => q.id).join() !== queue.map((q) => q.id).join()) {
      const added = queue.some((q) => !app.queue.some((old) => q.id === old.id));
      app.queue = queue;
      renderBar();
      renderStatus();
      if (app.drawer === 'queue' || modal.matches('.home-queue[open]')) queuePanel();
      if (added) {
        toast('有新的智能体操作等待审批');
        await getCurrentWindow().requestUserAttention(UserAttentionType.Critical);
      }
    }
    countdown();
  } finally {
    polling = false;
  }
}
