import { invoke } from '@tauri-apps/api/core';
import {
  $,
  $$,
  app,
  actionMenu,
  confirmAction,
  dialog,
  esc,
  icon,
  run,
  toast,
  field,
} from './common.js';
import {
  uiTheme,
  save,
  installed,
  catalog,
  defaults,
  preview,
  appearancePage,
} from './appearance.js';
import { parsePack, widgets } from './extension-api.js';
import { resetTools, toolsPanel, toolGlyph } from './tools.js';
import { renderStatus } from './app.js';
import './extensions.css';
const labels = {
  'docker.containers': '容器管理',
  'events.read': '日志事件',
  'files.clamav': '文件检查',
  'sessions.count': '会话统计',
};
const rights = {
  'docker.containers':
    '仅限授权的 SSH 会话。插件只接收容器元数据。日志在本机展示，可能含敏感信息。读写或全部页面手动权限时，可经系统确认启动、停止、重启容器并编辑容器文件；与 MCP 策略隔离。',
  'events.read':
    '读取选中目标的登录时间、来源 IP、结果、Web 响应状态及本机 Defender 检测事件。可单独开启定时检查。',
  'files.clamav':
    '查询 Linux 设备的 ClamAV 版本。每次扫描由你选择具体路径并确认，插件会接收引擎输出和命中文件名。',
  'sessions.count': '仅接收当前窗口的会话数量，无法读取设备信息和终端内容。',
};
const origins = new WeakMap();
function sources(p) {
  return { ...app.prefs.packageSources, [p.id]: origins.get(p) || '' };
}
const tools = () => app.tools || [];
const findTool = (id) => tools().find((p) => p.id === id);
const findData = (id) => installed().find((p) => p.id === id);
const isTool = (p) => p.kind === 'tool';
function newer(a, b) {
  const l = a.split('.').map(Number),
    r = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (l[i] !== r[i]) return l[i] > r[i];
  return false;
}
let page,
  query = '',
  source = '',
  listing,
  serial = 0;
function refresh() {
  if ($('#appearance')) appearancePage();
  if ($('#extensions')) extensionsPage();
}
async function decode(text) {
  const raw = text.replace(/^\uFEFF/, '');
  let envelope;
  try {
    envelope = JSON.parse(raw);
  } catch {
    throw Error('无法解析插件文件');
  }
  if (typeof envelope?.payload === 'string') {
    const meta = await invoke('plugin_info', { text: raw });
    return { ...meta, text: raw };
  }
  return parsePack(raw);
}
export async function importPack(themeOnly = false) {
  const text = await invoke('import_pack');
  if (text == null) return;
  const pack = await decode(text);
  if (themeOnly && pack.kind !== 'theme') throw Error('请在设置的插件页导入功能插件或组件');
  install(pack);
}
async function change(p, op, scopes = [], mcpScopes = [], terminalScopes = []) {
  const old = findTool(p.id);
  app.tools = await invoke('plugin_manage', {
    changeSet: {
      op,
      id: p.id,
      revision: old?.revision ?? null,
      text: op === 'install' ? p.text : null,
      scopes,
      mcpScopes,
      terminalScopes,
    },
  });
  resetTools();
  renderStatus();
  if (op === 'install') {
    page = 'installed';
    await save({ packageSources: sources(p) });
  }
  refresh();
}
function permission(p, installing) {
  const old = findTool(p.id);
  const count = p.capability === 'sessions.count';
  const allowed = (!installing && old?.scopes) || [];
  const scope = (id, name) =>
    `<label class="check"><input type="checkbox" name="scope" value="${esc(id)}" ${allowed.includes(id) ? 'checked' : ''}>${esc(name)}</label>`;
  const exposes = p.mcp?.length > 0;
  const mcpNames = (p.mcp || []).map((t) => 'plugin_' + p.id.replace('.', '_') + '_' + t.name);
  const targetRow = (d) => {
    const mcpAvailable = ['read', 'write', 'all'].includes(d.access);
    const termAvailable = (d.ui_access || 'write') === 'all';
    return `<div class="plugin-device" role="group" aria-label="${esc(d.name)}">${scope(d.id, d.name + ' · ' + d.host)}
     ${p.workspace?.terminal ? `<label class="check" title="${termAvailable ? '先勾选左侧设备，打开容器终端时仍需确认' : '请先在设备权限中将「页面手动权限」设为全部'}"><input type="checkbox" name="terminalScope" value="${esc(d.id)}" ${termAvailable ? '' : 'data-off'} ${termAvailable && !installing && old?.terminalScopes?.includes(d.id) ? 'checked' : ''}>容器终端</label>` : ''}
     ${exposes ? `<label class="check" title="${mcpAvailable ? '先勾选左侧设备，再允许智能体调用' : '请先在设备权限中开启 MCP'}"><input type="checkbox" name="mcpScope" value="${esc(d.id)}" ${mcpAvailable ? '' : 'data-off'} ${mcpAvailable && !installing && old?.mcpScopes?.includes(d.id) ? 'checked' : ''}>${mcpAvailable ? '开放 MCP' : 'MCP 已关闭'}</label>` : ''}</div>`;
  };
  const title = installing ? (old ? '更新插件' : '安装插件') : '管理权限';
  dialog(
    title,
    `<div class="plugin-title">${icon('ShieldCheck', 22)}<div><h3>${esc(p.name)} · v${esc(p.version)}</h3><small>${esc(p.id)} · ${p.official ? '发行版签名' : '社区自签名'} · ${esc(p.author)}</small></div></div>
 <p>${esc(p.description)}</p>
 <div class="permission-box" role="group" aria-label="插件能力与限制"><strong>${labels[p.capability]}</strong><p>${rights[p.capability]}</p>
 ${p.workspace ? '<p>容器文件与手动启停按「页面手动权限」开放，交互终端需单独勾选且只能在桌面使用；均与 MCP 策略隔离。</p>' : ''}
 <small>运行于 WebAssembly 沙箱，不授予网络、任意命令或凭据访问。</small></div>
 ${
   count
     ? '<input type="hidden" name="scope" value="window">'
     : `<div><strong>授权目标</strong><div class="plugin-scope" role="group" aria-label="授权目标">
 ${p.capability === 'events.read' ? (app.platform === 'macos' ? '' : scope('local', app.platform === 'linux' ? '本机 · Linux' : '本机 · Windows')) : ''}
 ${app.devices.map(targetRow).join('') || '<small>尚未添加 SSH 设备</small>'}</div>
 ${exposes ? `<div class="mcp-notice"><strong>智能体工具 · 遵循设备权限</strong><p>${mcpNames.map(esc).join('<br>')}</p><small>默认仅桌面使用。开放后，接入 MCP 的智能体按设备权限调用声明的工具，可包含文件写入与服务变更。请核对文件根目录及审批策略。独立工具授权不会更改内置命令权限。</small></div>` : ''}
 <small>不勾选则保持停用。更改授权或更新会停止已有的定时任务。</small></div>`
 }
 ${p.official ? '' : '<p class="danger">社区签名只验证包与密钥对应，首次安装请通过可信渠道核对指纹。</p>'}
 <details class="plugin-details"><summary>发布密钥指纹 · SHA-256</summary><code>${esc(p.fingerprint)}</code></details>`,
    installing ? (old ? '确认更新' : '确认安装') : '保存授权',
    async (form) => {
      await change(
        p,
        installing ? 'install' : 'enable',
        form.getAll('scope'),
        form.getAll('mcpScope'),
        form.getAll('terminalScope'),
      );
      toast(findTool(p.id)?.enabled ? '插件已启用' : '插件已停用，可在已安装中授权');
    },
  );
  for (const row of $$('#modal .plugin-device')) {
    const scope = $('[name=scope]', row);
    scope.onchange = () => {
      for (const option of $$('[name=mcpScope],[name=terminalScope]', row)) {
        option.disabled = !scope.checked || option.hasAttribute('data-off');
        if (option.disabled) option.checked = false;
      }
    };
    scope.onchange();
  }
}
function install(p) {
  const old = findTool(p.id) || findData(p.id);
  if (old && old.kind !== p.kind) throw Error('同一标识符已用于其他类型的插件');
  if (isTool(p)) {
    if (old && (old.broken || old.fingerprint !== p.fingerprint))
      throw Error('发布密钥与已安装版本不一致');
    if (old && !newer(p.version, old.version)) throw Error('已安装相同或更新版本');
    permission(p, true);
    return;
  }
  if (!old && installed().length >= 32) throw Error('最多安装 32 个社区外观包或组件');
  const theme = p.kind === 'theme';
  dialog(
    old ? '替换插件' : '安装插件',
    `<h3>${esc(p.name)}</h3><small>${esc(p.id)} · 数据包 v1</small>
 ${theme ? preview(p) : '<p>状态栏组件 · ' + widgets[p.widget] + '</p>'}
 <p>${old ? '将替换相同 ID 的本机数据包。' : ''}${theme ? '安装并应用界面和终端配色。' : '安装后可在已安装中启用。'}仅包含声明数据，没有代码执行权限。</p>`,
    theme ? '安装并应用' : '安装',
    async () => {
      const changes = {
        packageSources: sources(p),
        packs: [...installed().filter((item) => item.id !== p.id), p],
      };
      if (theme) {
        changes.theme = p.id;
        changes.terminalTheme = 'match';
      }
      await save(changes);
      page = 'installed';
      refresh();
      toast(theme ? '主题已应用' : '组件已安装');
    },
  );
}
function remove(p) {
  confirmAction(
    '卸载插件',
    `卸载「${p.name}」？${isTool(p) ? '撤销权限，清除本机插件提醒，停止定时任务。' : '正在使用的配色将恢复为默认。'}`,
    async () => {
      if (isTool(p)) return change(p, 'remove');
      const prefs = app.prefs;
      await save({
        packs: installed().filter((item) => item.id !== p.id),
        widgets: prefs.widgets.filter((id) => id !== p.id),
        followSystem: prefs.followSystem,
        theme: prefs.theme === p.id ? defaults.theme : prefs.theme,
        lightTheme: prefs.lightTheme === p.id ? defaults.lightTheme : prefs.lightTheme,
        darkTheme: prefs.darkTheme === p.id ? defaults.darkTheme : prefs.darkTheme,
        terminalTheme: prefs.terminalTheme === p.id ? 'match' : prefs.terminalTheme,
      });
      refresh();
    },
  );
}
async function toggle(p) {
  if (isTool(p)) {
    if (p.enabled) await change(p, 'disable');
    else permission(p, false);
    return;
  }
  if (p.kind === 'theme') await save({ theme: p.id, terminalTheme: 'match' });
  else {
    const enabled = app.prefs.widgets;
    const next = enabled.includes(p.id) ? enabled.filter((id) => id !== p.id) : [...enabled, p.id];
    if (next.length > 3) throw Error('最多同时显示三个组件');
    await save({ widgets: next });
  }
  refresh();
}
const officialRepo = 'Xiao-Yang6666/TernTTY-Plugins';
function compatible(old, p) {
  return (
    !old.broken &&
    old.kind === p.kind &&
    p.version &&
    newer(p.version, old.version || '0.0.0') &&
    (!isTool(p) || old.fingerprint === p.fingerprint)
  );
}
const catalogSource = (name) => (name && name !== officialRepo ? name : '');
function availableUpdate(old) {
  return listing?.packs.find(
    (p) =>
      p.id === old.id &&
      compatible(old, p) &&
      (isTool(p) ||
        catalogSource(app.prefs.packageSources?.[old.id]) === catalogSource(origins.get(p))),
  );
}
function row(p, discover) {
  const update = !discover && availableUpdate(p);
  const tool = isTool(p),
    theme = p.kind === 'theme';
  const builtin = !tool && p.id.startsWith('tern.');
  const enabled = tool ? p.enabled : app.prefs.widgets.includes(p.id);
  const using = theme && [uiTheme().id, app.prefs.terminalTheme].includes(p.id);
  const glyph = theme ? 'LayoutGrid' : !tool ? 'Clock3' : toolGlyph(p);
  const meta = p.broken
    ? '包损坏 · 请卸载后重新安装'
    : tool
      ? `${p.official ? '发行版签名' : '社区自签名'} · v${esc(p.version)} · ${labels[p.capability]}`
      : theme
        ? '主题 · ' + (p.mode === 'dark' ? '深色' : '浅色')
        : widgets[p.widget] + (builtin ? ' · 内置' : '');
  const button = (action, label, disabled = false, extra = '') =>
    `<button class="btn ${extra}" data-${action}="${p.id}" ${disabled ? 'disabled' : ''}>${label}</button>`;
  return `<div class="plugin-row"><div class="plugin-icon" ${theme ? `style="background:${p.ui.panel};color:${p.ui.accent}"` : ''}>${icon(glyph, 19)}</div>
 <div class="plugin-copy"><strong>${esc(p.name)}</strong>${!discover && tool && !p.broken ? `<span class="plugin-state ${enabled ? 'live' : ''}">${enabled ? '已启用' : '已停用'}</span>` : ''}
 <small>${meta}${!tool && p.version ? ' · v' + esc(p.version) : ''}${update ? ' · 可更新至 v' + esc(update.version) : ''}${p.mcp?.length ? (discover ? ' · 可选 MCP 工具' : ' · MCP ' + (p.mcpScopes?.filter((id) => app.devices.some((d) => d.id === id && d.access !== 'off')).length || 0) + ' 台') : ''}</small>${p.description ? `<small>${esc(p.description)}</small>` : ''}
 ${
   theme
     ? `<div class="plugin-swatch">${p.terminal.ansi
         .slice(1, 7)
         .map((c) => `<i style="background:${c}"></i>`)
         .join('')}</div>`
     : ''
 }</div>
 <div class="plugin-actions">${
   discover
     ? button('install', '安装', false, 'install-button')
     : (update ? button('update', '更新', false, 'install-button') : '') +
       (tool && enabled
         ? button('open', '打开')
         : p.broken
           ? ''
           : button(
               'use',
               theme ? (using ? '使用中' : '应用') : enabled ? '停用' : '启用',
               using,
             )) +
       (builtin
         ? ''
         : `<button class="icon" data-more="${esc(p.id)}" aria-haspopup="menu" title="更多操作" aria-label="更多操作">${icon('Ellipsis')}</button>`)
 }
 </div></div>`;
}
function drawList() {
  const list = $('#plugin-list');
  if (!list || page === 'developer') return;
  if ($('[data-more][aria-expanded=true]', list)) $('.action-menu')?.dismiss();
  const discover = page === 'discover';
  $('#plugin-refresh').disabled = loading;
  if (discover && !listing) {
    list.innerHTML = '<p>正在读取插件目录…</p>';
    return;
  }
  const packs = discover
    ? listing.packs.filter((p) => !findTool(p.id) && !findData(p.id))
    : [...tools(), ...installed().filter((p) => p.kind === 'theme'), ...catalog()];
  const selected = packs.filter((p) =>
    [
      p.id,
      p.name,
      p.description,
      p.author,
      labels[p.capability],
      p.kind === 'theme' ? '主题' : p.kind === 'widget' ? '组件' : '功能',
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const n = [...tools(), ...installed()].filter(availableUpdate).length;
  $('#extensions [data-page=installed]').textContent = n ? '已安装 · ' + n + ' 可更新' : '已安装';
  list.innerHTML =
    (listing?.error ? `<p class="danger">${esc(listing.error)}</p>` : '') +
    (selected.map((p) => row(p, discover)).join('') ||
      `<p class="empty">${query ? '没有匹配的插件' : discover && listing.packs.length ? '当前目录的插件已全部安装，可在「已安装」中管理。' : '目录为空，可从文件安装或选择插件源。'}</p>`);
  for (const el of $$('button', list)) {
    const [action, id] = Object.entries(el.dataset)[0];
    const pack = selected.find((p) => p.id === id);
    const update = availableUpdate(pack);
    el.onclick = () =>
      run(() =>
        ({
          install: () => install(pack),
          update: () => install(update),
          open: () => {
            closeExtensions();
            return toolsPanel(id);
          },
          more: () =>
            actionMenu(el, [
              isTool(pack) &&
                pack.enabled &&
                pack.capability !== 'sessions.count' && [
                  'permissions',
                  '管理权限',
                  'ShieldCheck',
                  () => permission(pack, false),
                ],
              isTool(pack) && pack.enabled && ['use', '停用', 'Power', () => toggle(pack)],
              ['remove', '卸载插件', 'Trash2', () => remove(pack)],
            ]),
          use: () => toggle(pack),
        })[action](),
      );
  }
}
let loading = false,
  checkedAt = 0;
async function loadCatalog(manual = false) {
  const request = ++serial,
    repo = source;
  loading = true;
  const packs = new Map();
  let rejected = 0,
    error = '';
  function publish() {
    if (request !== serial) return;
    listing = {
      packs: [...packs.values()].sort(
        (a, b) => Number(isTool(b)) - Number(isTool(a)) || a.name.localeCompare(b.name, 'zh-CN'),
      ),
      error: error || (rejected ? '有 ' + rejected + ' 个重复或无效的包已忽略' : ''),
    };
    drawList();
  }
  async function read(origin, merge) {
    const files = await invoke('plugin_catalog', { repo: origin || null });
    for (const file of files) {
      if (request !== serial) return;
      try {
        if (merge && [...packs.values()].some((p) => p.text === file)) continue;
        const p = await decode(file);
        const old = packs.get(p.id);
        if (old && !merge) throw Error('重复 ID');
        if (old && !compatible(old, p)) continue;
        origins.set(p, origin);
        packs.set(p.id, p);
      } catch {
        rejected++;
      }
    }
  }
  drawList();
  try {
    await read(repo, false);
    if (!repo && (manual || app.prefs.autoUpdate !== false)) {
      publish();
      await read(officialRepo, true);
    }
  } catch (e) {
    error = repo ? String(e) : '未能刷新插件目录，仍可使用本地包。';
  } finally {
    if (request === serial) {
      checkedAt = Date.now();
      loading = false;
      publish();
      if (manual && !error) toast('已检查插件更新');
    }
  }
}
function browse() {
  dialog(
    '选择插件源',
    field('GitHub 公开仓库', 'repo', source, 'owner/repo') +
      '<p>留空使用本地包与官方插件仓。填写后仅在你选择或刷新时从 GitHub 读取 main 分支的插件目录和包。不会上传设备数据或自动安装。</p>',
    '加载目录',
    (form) => {
      source = form.get('repo').trim();
      if (source === officialRepo) source = '';
      page = 'discover';
      query = '';
      listing = null;
      void loadCatalog(true);
      extensionsPage();
    },
  );
}
export function closeExtensions(focus = true) {
  const box = $('#extension-float');
  if (!box) return;
  box.remove();
  $('#plugin-rail [data-act=plugins]')?.setAttribute('aria-expanded', 'false');
  if (focus && app.page === 'term') app.current?.active?.term.focus();
}
export function toggleExtensions() {
  if ($('#extension-float')) return closeExtensions();
  if (app.page === 'security' && app.security === 'extensions') {
    $('#plugin-filter')?.focus();
    return;
  }
  // A hidden settings page from a previous tab may still own the list.
  $('#home #extensions')?.remove();
  const box = document.createElement('section');
  box.id = 'extension-float';
  box.setAttribute('aria-label', '插件中心');
  document.body.append(box);
  $('#plugin-rail [data-act=plugins]')?.setAttribute('aria-expanded', 'true');
  page = tools().length || installed().length ? 'installed' : 'discover';
  query = '';
  extensionsPage();
}
document.addEventListener(
  'pointerdown',
  (e) => {
    if (
      !$('#extension-float') ||
      e.target.closest('#extension-float,#modal,.action-menu,[data-act=plugins]')
    )
      return;
    closeExtensions(false);
  },
  true,
);
export function extensionsPage() {
  page ??= tools().length || installed().length ? 'installed' : 'discover';
  const popup = $('#extension-float');
  const host = popup || $('#security-content');
  if (!host) return;
  host.innerHTML = `<div id="extensions">
 <div class="line"><h3>插件中心</h3><button class="btn push" id="add-pack">${icon('Upload', 15)}从文件安装</button>${popup ? `<button class="icon" id="close-extensions" title="收起插件中心" aria-label="收起插件中心">${icon('X')}</button>` : ''}</div>
 <div class="plugin-tabs">${Object.entries({
   discover: '发现',
   installed: '已安装',
   developer: '开发者',
 })
   .map(
     ([id, title]) => `<button data-page="${id}" aria-pressed="${page === id}">${title}</button>`,
   )
   .join('')}</div>
 ${
   page === 'developer'
     ? `<section class="plugin-help"><h3>贡献插件</h3>
 <p>主题与组件使用 JSON，功能插件使用签名的 WebAssembly 包。示例与 SDK 见 GitHub 仓库 Xiao-Yang6666/TernTTY-Plugins。</p>
 <strong>01　制作外观包</strong><p>在外观页导出配色，修改 ID 和色值，从文件导入预览。状态栏组件可参考 extensions/utc.json。</p>
 <strong>02　开发功能插件</strong><p>复制 plugins/overview 示例，用 Rust SDK 接收结构化数据并返回视图。支持会话数量、日志事件、容器概览和 ClamAV 检查。清单填写 presentation 为 window 可默认独立打开。可通过 workspace 和 mcp 字段声明容器工作区与工具，需用户逐台授权。</p>
 <strong>03　分发与更新</strong><p>使用 pack.mjs 签名并生成索引。可分享单个文件或公开 GitHub 仓库地址。升级需要相同签名密钥和更高的版本号。</p>
 <strong>运行记录</strong><p>在设置的操作记录中查看插件执行与权限变更。运行失败的具体原因显示在插件面板。</p></section>`
     : `<div class="line"><input id="plugin-filter" placeholder="搜索插件、主题和组件" aria-label="搜索插件" value="${esc(query)}">${page === 'discover' ? `<button class="btn" id="plugin-source">${icon('FolderOpen', 15)}插件源</button>` : ''}<button class="icon" id="plugin-refresh" title="检查插件更新" aria-label="检查插件更新">${icon('RefreshCw')}</button></div>
 <p>${page === 'discover' ? '当前目录 · ' + esc(source || '官方与本地') + '　安装前可查看权限与签名。' : '停用功能插件将撤销授权，提醒记录保留至卸载或过期。'}</p>
 <div id="plugin-list"></div>`
 }</div>`;
  const missing = (app.restorePlugins || []).filter((p) => !findTool(p.id) && !findData(p.id));
  if (missing.length) {
    const box = document.createElement('details');
    box.className = 'plugin-help';
    box.innerHTML = `<summary>从备份恢复插件 · ${missing.length} 个待安装</summary>
   <p>仅恢复清单。选择来源后重新核对版本、签名与权限。</p>
   ${missing.map((p, i) => `<div class="line"><span>${esc(p.name)} <small>${esc(p.version || '')} · ${esc(p.repo || '本地目录')}</small></span><button class="btn push" data-reinstall="${i}">查找并安装</button></div>`).join('')}`;
    $('#extensions').firstElementChild.after(box);
    for (const button of $$('[data-reinstall]', box))
      button.onclick = () =>
        run(async () => {
          const wanted = missing[button.dataset.reinstall];
          const files = await invoke('plugin_catalog', { repo: wanted.repo || null });
          for (const file of files) {
            let p;
            try {
              p = await decode(file);
            } catch {
              continue;
            }
            if (p.id !== wanted.id || p.kind !== wanted.kind) continue;
            if (isTool(p) && (!wanted.fingerprint || wanted.fingerprint !== p.fingerprint))
              throw Error('签名与备份清单不一致');
            origins.set(p, wanted.repo || '');
            install(p);
            return;
          }
          throw Error('目录中未找到插件，请从可信来源手动导入');
        });
  }
  if (popup) $('#close-extensions').onclick = () => closeExtensions();
  $('#add-pack').onclick = () => run(() => importPack());
  for (const el of $$('#extensions [data-page]'))
    el.onclick = () => {
      page = el.dataset.page;
      query = '';
      extensionsPage();
    };
  if (page === 'developer') return;
  $('#plugin-filter').oninput = (e) => {
    query = e.target.value;
    drawList();
  };
  $('#plugin-refresh').onclick = () => run(() => loadCatalog(true));
  if (page === 'discover') $('#plugin-source').onclick = browse;
  if (!loading && (!listing || (!source && Date.now() - checkedAt > 86400000))) void loadCatalog();
  drawList();
}
