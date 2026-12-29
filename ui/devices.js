import { t } from './locale.js';
import { palettes } from './appearance.js';
import { open } from '@tauri-apps/plugin-dialog';
import {
  $,
  $$,
  app,
  btn,
  icon,
  device,
  esc,
  field,
  dialog,
  modal,
  confirmAction,
  segmented,
  call,
  run,
  toast,
  safeEndpoint,
  safeNotice,
  actionMenu,
  linkStrip,
  closePanel,
} from './common.js';
import { reload } from './app.js';
import { newTab, panes } from './sessions.js';
import { editPolicy } from './security.js';
import { forgetFiles } from './files.js';
import { pendingCredentials } from './backup.js';

const folder = (id) => app.folders.find((group) => group.id === id);
const children = (parent) => app.folders.filter((group) => group.parent === parent);
export const labelFor = (id) => folder(id)?.name || '未分组';
const authLabels = {
  password: '账号密码',
  key: '私钥文件',
  agent: 'SSH Agent',
  config: 'SSH 配置',
};
function reveal(id) {
  while (id) {
    app.groups.delete(id);
    id = folder(id)?.parent;
  }
  localStorage.setItem('collapsed', JSON.stringify([...app.groups]));
  app.listMode = 'devices';
  if ($('#search-dev')) $('#search-dev').value = '';
  app.starsOnly = false;
}
function choices(selected = '', exclude = null) {
  function branch(parent, path) {
    return children(parent)
      .filter((group) => group.id !== exclude)
      .map((group) => {
        const text = path + group.name;
        return (
          `<option value="${group.id}" ${selected === group.id ? 'selected' : ''}>${esc(text)}</option>` +
          branch(group.id, text + ' / ')
        );
      })
      .join('');
  }
  return `<label>${exclude === null ? '设备组' : '上级组'}<select name="group"><option value="">${exclude === null ? '未分组' : '顶层'}</option>${branch('', '')}</select></label>`;
}
function editGroup(parent = '', original = null) {
  dialog(
    original ? '编辑设备组' : '新建设备组',
    field('组名', 'name', original?.name, '例如 家庭实验室', 'text', true) +
      choices(parent, original?.id || ''),
    '保存',
    async (form) => {
      const destination = form.get('group');
      if ((original && !folder(original.id)) || (destination && !folder(destination))) {
        await reload();
        throw Error('设备组已不存在，请重新选择');
      }
      const group = await call('save_group', {
        id: original?.id || '',
        name: form.get('name'),
        parent: destination,
      });
      reveal(group.parent);
      await reload();
      $('#groups [data-folder="' + group.id + '"]')?.scrollIntoView({ block: 'nearest' });
    },
  );
  const input = $('[name=name]', modal);
  input.maxLength = 48;
  input.select();
}
export function environmentBadge(dev) {
  const value = dev?.environment;
  return ['dev', 'test', 'prod'].includes(value)
    ? '<em class="env ' +
        value +
        '">' +
        t({ dev: '开发', test: '测试', prod: '生产' }[value]) +
        '</em>'
    : '';
}
export function addDevice(group = '', manual = false, preset = null) {
  const dev = preset || {
    name: '',
    host: '',
    user: '',
    port: 22,
    key: '',
    jump: '',
    auth: 'password',
    group,
  };
  const existing = Boolean(dev.id);
  if (!existing && (hasCredentials(dev.host) || /[:@]|%3a/i.test(dev.user)))
    return toast(t('请勿在连接地址中包含密码'), true);
  const defaults = dev.auth === 'config';
  const chooseSource = !existing && !manual;
  const secret = (name, title, mode) =>
    field(title, name, '', dev.saved && dev.auth === mode ? '已保存，留空沿用' : '', 'password');
  dialog(
    existing ? '编辑设备' : '添加设备',
    `
    ${chooseSource ? '<div class="segment formtabs"><button type="button" id="new-manual" class="on">手动添加</button><button type="button" id="new-config">从 SSH 配置选择</button></div>' : ''}
    <section id="manual" class="formsection">
      <div class="pair host">${field('主机地址', 'host', dev.host, 'IP、域名或别名', 'text', true)}${field('端口', 'port', dev.port || '', '自动', 'number')}</div>
      <div class="pair">${field('设备名称', 'name', dev.name, '默认使用主机地址')}${choices(dev.group)}</div>
      <label>环境标记</label>${segmented('environment', dev.environment || '', { '': '无', dev: '开发', test: '测试', prod: '生产' })}
      <label>登录方式</label>${segmented('auth', dev.auth, authLabels)}
      ${field('用户名', 'user', dev.user, defaults ? '使用 SSH 配置' : '例如 ubuntu')}
      <div data-auth="password">${secret('password', '登录密码', 'password')}<small>密码由系统加密保存在本机。</small></div>
      <div data-auth="key" class="formsection"><div class="line bottom">${field('私钥文件', 'key', dev.key, '选择本机私钥文件')}${btn('pick-key', 'FolderOpen', '选择私钥文件')}</div>${secret('passphrase', '私钥口令（可选）', 'key')}</div>
      <div data-auth="agent"><small>使用本机 SSH Agent 中已加载的密钥。</small></div>
      <div data-auth="config"><small>按主机别名使用系统 SSH 配置。用户名和端口留空时沿用配置。</small>
        ${existing && (dev.key || dev.saved) ? field('已指定的私钥', 'configKey', dev.key) + secret('configSecret', '登录密码或口令', 'config') : ''}</div>
      ${dev.saved && dev.auth !== 'password' ? '<label class="check" id="forget"><input type="checkbox" name="forget">移除已保存的口令</label>' : ''}
      <details ${dev.jump ? 'open' : ''}><summary>高级设置</summary>${field('跳板机', 'jump', dev.jump, 'SSH 别名或 user@host:port')}
       <div class="pair"><label>连接超时（秒）<input name="timeout" type="number" min="3" max="120" required value="${dev.timeout || 12}"></label><label>保活间隔（秒）<input name="keepalive" type="number" min="5" max="300" required value="${dev.keepalive || 25}"></label></div>
       <div class="pair"><label>终端字号<input name="font_size" type="number" min="10" max="28" placeholder="跟随全局" value="${dev.font_size || ''}"></label><label>终端配色<select name="color_scheme"><option value="">跟随全局</option>${palettes()
         .map(
           (p) =>
             '<option value="' +
             esc(p.id) +
             '" ' +
             (p.id === dev.color_scheme ? 'selected' : '') +
             '>' +
             esc(p.name) +
             '</option>',
         )
         .join('')}</select></label></div></details>
    </section>
    ${chooseSource ? '<section id="config-picker" class="formsection" hidden></section>' : ''}
    `,
    existing ? '保存' : manual ? '保存并连接' : '添加设备',
    async (form) => {
      if ($('#manual').hidden) {
        const imported = await call('import', {
          group: form.get('destination'),
          aliases: [...selection],
        });
        reveal(form.get('destination'));
        await reload();
        toast('已添加 ' + imported.length + ' 台设备');
        return;
      }
      const data = { ...dev };
      for (const name of ['host', 'name', 'user', 'auth', 'jump', 'group', 'environment'])
        data[name] = form.get(name).trim();
      if (/[:@]|%3a/i.test(data.user) || [data.host, data.jump].some(hasCredentials))
        throw Error(t('请勿在连接地址中包含密码'));
      for (const key of ['timeout', 'keepalive', 'font_size']) data[key] = Number(form.get(key));
      data.color_scheme = form.get('color_scheme');
      data.name ||= data.host;
      data.port = Number(form.get('port'));
      data.key = (form.get(data.auth === 'config' ? 'configKey' : 'key') || '').trim();
      const credential = { password: 'password', key: 'passphrase', config: 'configSecret' }[
        data.auth
      ];
      const password = form.has('forget') ? '' : form.get(credential) || null;
      const saved = await call('save', { device: data, password });
      if (existing) {
        if (password || !saved.saved || dev.auth !== saved.auth) pendingCredentials.delete(dev.id);
        closePanel();
        forgetFiles(dev);
      }
      reveal(saved.group);
      await reload();
      if (manual) newTab(saved);
      else toast(existing ? '已保存设备' : '已添加 ' + saved.name);
    },
  );
  const selection = new Set();
  const base = $('#manual');
  base.addEventListener('input', ({ target }) => {
    if (['host', 'jump'].includes(target.name)) rejectCredentials(target);
    if (target.name === 'user' && /[:@]|%3a/i.test(target.value)) {
      target.value = '';
      toast(t('请勿在用户名中包含密码'), true);
    }
  });
  const port = $('[name=port]', base);
  port.min = '1';
  port.max = '65535';
  const user = $('[name=user]', base);
  let customPort = existing || port.value !== '22';
  port.oninput = () => (customPort = true);
  const updateAuth = () => {
    const auth = $('[name=auth]:checked', base).value;
    for (const section of $$('[data-auth]', base)) {
      section.hidden = section.dataset.auth !== auth;
      for (const item of $$('input', section)) item.disabled = section.hidden;
    }
    if ($('#forget')) {
      $('#forget').hidden = dev.auth !== auth;
      $('#forget input').disabled = dev.auth !== auth;
    }
    user.required = port.required = auth !== 'config';
    user.placeholder = user.required ? '例如 ubuntu' : '使用 SSH 配置';
    if (!port.required && !customPort) port.value = '';
    if (port.required && !port.value) port.value = 22;
    $('[name=key]', base).required = auth === 'key';
    $('[name=password]', base).required =
      auth === 'password' && !(dev.saved && dev.auth === 'password');
  };
  $$('[name=auth]', base).forEach((el) => (el.onchange = updateAuth));
  updateAuth();
  $('[name=host]', base).focus();
  $('[data-act=pick-key]', base).onclick = () =>
    run(async () => {
      const path = await open({ multiple: false, title: '选择 SSH 私钥' });
      if (path && base.isConnected) $('[name=key]', base).value = path;
    });
  if (!chooseSource) return;
  const picker = $('#config-picker');
  const submit = $('[type=submit]', modal);
  const toggle = (select) => {
    base.hidden = select;
    picker.hidden = !select;
    $('#new-manual').classList.toggle('on', !select);
    $('#new-config').classList.toggle('on', select);
    $$('input,select', base).forEach((el) => (el.disabled = select));
    if (!select) updateAuth();
    $('.form-error', modal)?.remove();
    submit.disabled = select && !selection.size;
    submit.textContent = select ? '添加所选设备 (' + selection.size + ')' : '添加设备';
  };
  $('#new-manual').onclick = () => toggle(false);
  $('#new-config').onclick = async () => {
    toggle(true);
    if ($('#alias-search', picker)) return;
    picker.innerHTML = '<p>正在读取本机配置…</p>';
    let names;
    try {
      names = await call('aliases');
    } catch (error) {
      picker.innerHTML = '<p class="danger">读取失败 · ' + esc(safeNotice(error)) + '</p>';
      return;
    }
    if (!picker.isConnected) return;
    picker.innerHTML =
      choices(group).replace('name="group"', 'name="destination"') +
      `<div class="line"><input id="alias-search" placeholder="搜索主机别名"><button type="button" class="text" id="check-visible">全选当前结果</button></div>
      <div class="aliases">${names.map((name) => `<label class="check"><input type="checkbox" value="${esc(name)}">${esc(name)}</label>`).join('') || '<p class="empty">没有可添加的 SSH 别名</p>'}</div>
      <small>只添加勾选的别名，连接时使用本机 SSH 配置。</small>`;
    const sync = () => {
      const visible = $$('.aliases label:not([hidden]) input', picker);
      $('#check-visible').disabled = !visible.length;
      $('#check-visible').textContent =
        visible.length && visible.every((el) => el.checked) ? '取消全选' : '全选当前结果';
      submit.textContent = '添加所选设备 (' + selection.size + ')';
      submit.disabled = !selection.size;
    };
    $('#alias-search').oninput = (e) => {
      const query = e.target.value.trim().toLowerCase();
      $$('.aliases label', picker).forEach(
        (el) => (el.hidden = !el.textContent.toLowerCase().includes(query)),
      );
      sync();
    };
    function check(el, state) {
      el.checked = state;
      if (state) selection.add(el.value);
      else selection.delete(el.value);
    }
    $('.aliases', picker).onchange = (e) => {
      check(e.target, e.target.checked);
      sync();
    };
    $('#check-visible').onclick = () => {
      const visible = $$('.aliases label:not([hidden]) input', picker);
      const select = !visible.every((el) => el.checked);
      visible.forEach((el) => check(el, select));
      sync();
    };
    if (!picker.hidden) {
      sync();
      $('#alias-search').focus();
    }
  };
}
export const hasCredentials = (value) => /(?:[:：]|%3a)[^@]*(?:@|%40)/i.test(value ?? '');
export function rejectCredentials(input) {
  if (!hasCredentials(input.value)) return false;
  input.value = '';
  toast(t('请勿在连接地址中包含密码'), true);
  return true;
}

export function deviceLink(dev) {
  const matches = panes().filter((p) => !p.closed && !p.resource && p.dev?.id === dev.id);
  const pane = matches.length === 1 ? matches[0] : matches.find((p) => p === app.current?.active);
  if (!pane) return matches.length ? matches.length + ' ' + t('会话') : '';
  const state = pane.ready ? 'online' : pane.retry || pane.automatic ? 'retrying' :
    pane.state === 'offline' ? 'offline' : 'connecting';
  return linkStrip({ state, latency: pane.sample?.latency, t });
}

// Refind a row after either a list refresh or a full snapshot replacement.
export function rememberRow() {
  const target = document.activeElement;
  const row = target.closest('#groups [data-id], #groups [data-folder]');
  if (!row || !target.dataset.act) return;
  const key = row.dataset.id ? 'id' : 'folder';
  const selector = '[data-' + key + '="' + CSS.escape(row.dataset[key]) + '"]';
  return () => {
    if (modal.open || document.activeElement !== document.body) return;
    const next = $('#groups ' + selector);
    const button = next && ($('[data-act="' + target.dataset.act + '"]', next) || $('button', next));
    (button || $('#groups button') || $('#search-dev'))?.focus();
  };
}
export function tree() {
  const restore = rememberRow();
  const query = $('#search-dev').value.toLowerCase().trim();
  const sessionIds = new Set(
    panes()
      .filter((p) => p.state !== 'offline')
      .filter((p) => !p.resource)
      .map((p) => p.dev?.id || (p.wsl ? '@wsl' : '@local')),
  );
  const match = (text) => text.toLowerCase().includes(query);
  const when = (ts) => {
    const mins = Math.max(0, Math.floor((Date.now() / 1000 - ts) / 60));
    return mins < 1
      ? '刚刚'
      : mins < 60
        ? mins + ' 分钟前'
        : mins < 1440
          ? Math.floor(mins / 60) + ' 小时前'
          : Math.floor(mins / 1440) + ' 天前';
  };
  function entry(dev, depth = 0, at = 0) {
    const endpoint = safeEndpoint(dev);
    const link = deviceLink(dev);
    const needsCredential = (dev.auth === 'password' && !dev.saved) || pendingCredentials.has(dev.id);
    return `<div class="side-device" data-id="${esc(dev.id)}" style="--depth:${depth}" draggable="true">
      <button data-act="connect" title="${esc(endpoint)}">
        <i class="device-mark">${icon('Server', 16)}</i>
        <span class="host-name"><strong>${esc(safeNotice(dev.name, endpoint))}</strong>${environmentBadge(dev)}</span>
        <small class="host-address tw-mono" translate="no">${esc(endpoint || '—')}</small>
        ${link ? '<span class="host-link">' + link + '</span>' : ''}
      </button>
      ${needsCredential ? btn('edit', null, '编辑设备并补录密码', '待补密码', 'credential-needed') :
        at && !link ? '<small class="last">' + when(at) + '</small>' : ''}
      <div class="host-actions">
        ${btn('duplicate', 'CirclePlus', '另开 SSH 标签')}
        ${btn('policy', 'ShieldCheck', '设备权限')}
        ${btn('favorite', 'Star', dev.favorite ? '取消收藏' : '收藏', '', dev.favorite ? 'star' : '')}
        ${btn('device-more', 'Ellipsis', '更多操作')}
      </div>
    </div>`;
  }
  function recentRow(item) {
    const dev = device(item.id);
    if (dev) return entry(dev, 0, item.at);
    if (!['@local', '@wsl'].includes(item.id)) return '';
    return `<div class="side-device" style="--depth:0"><button data-act="resume" data-key="${item.id}">
      <i class="device-mark local ${sessionIds.has(item.id) ? 'connected' : ''}">${icon('SquareTerminal', 16)}</i><span>${item.id === '@wsl' ? 'WSL' : app.platform && app.platform !== 'windows' ? '本地终端' : 'PowerShell'}</span><small>本地</small>
    </button><small>${sessionIds.has(item.id) ? '返回会话' : when(item.at)}</small></div>`;
  }
  function branch(parent, depth, matchParent) {
    const own = app.devices.filter(
      (dev) => dev.group === parent && (!app.starsOnly || dev.favorite),
    );
    let total = own.length;
    let html = '';
    for (const group of children(parent)) {
      const found = matchParent || match(group.name);
      const subtree = branch(group.id, depth + 1, found);
      total += subtree.total;
      if ((query && !found && !subtree.html) || (app.starsOnly && !subtree.html)) continue;
      const collapsed = !query && app.groups.has(group.id);
      html += `<div class="folder-line" data-folder="${group.id}" style="--depth:${depth}">
        <button class="group-title" data-act="fold" aria-expanded="${!collapsed}" title="${esc(safeNotice(group.name))}">${icon(collapsed ? 'ChevronRight' : 'ChevronDown', 13)}${icon(collapsed ? 'Folder' : 'FolderOpen', 15)}<span>${esc(group.name)}</span><small>${subtree.total}</small></button>
        <div class="row-actions">${btn('add', 'Plus', '在组内添加设备')}${btn('subgroup', 'FolderPlus', '新建子组')}${btn('edit-group', 'Pencil', '编辑设备组')}${btn('remove-group', 'Trash2', '移除设备组')}</div></div>`;
      if (!collapsed)
        html +=
          subtree.html ||
          `<button data-folder="${group.id}" data-act="add" class="empty-group" style="--depth:${depth}">${icon('Plus', 13)}添加设备</button>`;
    }
    html += own
      .filter((dev) => matchParent || match(dev.name + ' ' + safeEndpoint(dev)))
      .map((dev) => entry(dev, depth))
      .join('');
    return { html, total };
  }
  const root = $('#groups');
  const recent = app.listMode === 'recent' && !query && !app.starsOnly;
  $('[data-act=recent]').classList.toggle('selected', recent);
  $('[data-act=devices]').classList.toggle('selected', !recent);
  $('[data-act=recent]').setAttribute('aria-pressed', recent);
  $('[data-act=devices]').setAttribute('aria-pressed', !recent);
  root.innerHTML = recent
    ? app.recent.map(recentRow).join('') || '<p class="empty">还没有最近连接</p>'
    : branch('', 0, false).html ||
      (!query && !app.starsOnly
        ? `<div class="no-devices">${icon('FolderTree', 24)}<strong>还没有设备</strong><p>添加第一台设备，或先创建一个设备组。</p>${btn('add', 'Plus', '添加设备', '添加设备')}</div>`
        : `<div class="empty">没有匹配的设备${btn('reset-filter', null, '清除筛选', '清除筛选', 'text')}</div>`);
  $('[data-act=stars]').classList.toggle('star', app.starsOnly);
  $('[data-act=stars]').setAttribute('aria-pressed', app.starsOnly);
  restore?.();
}
export function bindTree() {
  const root = $('#groups');
  const search = $('#search-dev');
  search.oninput = () => {
    rejectCredentials(search);
    tree();
  };
  root.ondragstart = (e) => {
    const row = e.target.closest('[data-id]');
    if (!row) return;
    e.dataTransfer.setData('application/x-ssh-as-device', row.dataset.id);
    e.dataTransfer.effectAllowed = 'move';
  };
  root.ondragover = (e) => {
    if (!e.dataTransfer.types.includes('application/x-ssh-as-device')) return;
    e.preventDefault();
    const target = e.target.closest('[data-folder]');
    $$('.drop-target', root).forEach((el) => el.classList.remove('drop-target'));
    target?.classList.add('drop-target');
  };
  root.ondragend = () =>
    $$('.drop-target', root).forEach((el) => el.classList.remove('drop-target'));
  root.ondrop = (e) => {
    e.preventDefault();
    const dev = device(e.dataTransfer.getData('application/x-ssh-as-device'));
    const dest = e.target.closest('[data-folder]')?.dataset.folder;
    if (dev && dest && dev.group !== dest) run(() => move(dev, dest));
  };
}
async function move(dev, dest) {
  await call('organize', { ids: [dev.id], group: dest });
  reveal(dest);
  await reload();
  toast('已移至 ' + labelFor(dest));
}
export async function deviceAction(action, target, dev) {
  const id = target.closest('[data-folder]')?.dataset.folder || '';
  const group = folder(id);
  if ((action === 'edit-group' || action === 'remove-group' || action === 'subgroup') && !group) {
    await reload();
    return toast('设备组已不存在，列表已刷新');
  }
  switch (action) {
    case 'add':
      addDevice(id);
      break;
    case 'edit':
      if (!dev) {
        await reload();
        return toast('设备已不存在，列表已刷新');
      }
      addDevice(dev.group, false, dev);
      break;
    case 'device-more':
      if (!dev) return;
      actionMenu(target, [
        ['edit', '编辑设备', 'Pencil', () => deviceAction('edit', target, dev)],
        ['move', '移动到设备组', 'FolderInput', () => deviceAction('move', target, dev)],
        ['remove', '移除设备', 'Trash2', () => deviceAction('remove-device', target, dev)],
      ]);
      break;
    case 'policy':
      editPolicy(dev);
      break;
    case 'move':
      dialog('移动 ' + dev.name, choices(dev.group), '移动', (form) =>
        move(dev, form.get('group')),
      );
      break;
    case 'favorite':
      await call('organize', { ids: [dev.id], favorite: !dev.favorite });
      await reload();
      break;
    case 'stars':
      app.starsOnly = !app.starsOnly;
      tree();
      break;
    case 'reset-filter':
      reveal('');
      tree();
      break;
    case 'remove-device':
      confirmAction('移除设备', '移除 ' + dev.name + ' 及本机保存的登录凭据？', async () => {
        await call('delete', { id: dev.id });
        closePanel();
        forgetFiles(dev);
        await reload();
      });
      break;
    case 'new-group':
      app.listMode = 'devices';
      tree();
      editGroup('');
      break;
    case 'subgroup':
      editGroup(id);
      break;
    case 'edit-group':
      editGroup(group.parent, group);
      break;
    case 'remove-group':
      confirmAction(
        '移除设备组',
        '移除“' +
          group.name +
          '”后，组内设备和子组会移到' +
          (group.parent ? '“' + labelFor(group.parent) + '”' : '顶层') +
          '。',
        async () => {
          if (!folder(id)) {
            await reload();
            toast('设备组已不存在，列表已刷新');
            return;
          }
          const parent = await call('remove_group', { id });
          reveal(parent);
          await reload();
        },
      );
      break;
    case 'fold':
      if (app.groups.has(id)) app.groups.delete(id);
      else app.groups.add(id);
      localStorage.setItem('collapsed', JSON.stringify([...app.groups]));
      tree();
      break;
  }
}
