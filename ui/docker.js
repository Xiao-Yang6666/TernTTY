import { t } from './locale.js';
import { invoke, Channel } from '@tauri-apps/api/core';
import { $$, esc, icon } from './common.js';
import './docker.css';
import { logRows, filterRows } from './log-lines.js';

export function dockerPanel(
  root,
  { tool, id, name, uiAccess, deviceId, workspace, restore, stars, saveStars, onEditPolicy },
) {
  const $ = (selector) => root.querySelector(selector);
  root.className = 'docker';
  root.innerHTML = `<div id="docker-body">
    <aside><div class="line"><input id="docker-filter" type="search" placeholder="${t('搜索名称、镜像、ID')}" aria-label="筛选容器">
      <button class="icon" id="docker-options" title="分组、资源与定时刷新">${icon('Settings2')}</button>
      <button class="icon" id="docker-refresh" title="刷新容器 · ${esc(name)}" aria-label="刷新容器">${icon('RefreshCw')}</button>
      <button class="icon narrow" id="docker-dismiss" title="收起列表">${icon('X')}</button></div>
      <div id="docker-prefs" hidden><label><input type="checkbox" id="docker-group" checked> Compose 分组</label><label><input type="checkbox" id="docker-resources"> CPU 和内存</label><label>刷新<select id="docker-interval" aria-label="容器刷新间隔"><option value="0">手动</option><option value="5">5 秒</option><option value="15">15 秒</option><option value="30">30 秒</option></select></label></div>
      <div id="docker-states" role="group" aria-label="容器状态"></div>
      <div id="containers" role="group" aria-label="容器列表"></div></aside>
    <section>
      <div id="docker-meta"></div>
      <div id="docker-summary" role="status"></div>
      <div id="docker-view"></div>
    </section></div>`;
  const body = $('#docker-body'),
    meta = $('#docker-meta'),
    list = $('#containers'),
    filter = $('#docker-filter'),
    slot = $('#docker-view'),
    notice = $('#docker-summary');
  const pageAccess = uiAccess || 'write';
  const write = ['all', 'write'].includes(pageAccess);
  const states = new Map([
    ['running', '运行中'],
    ['exited', '已退出'],
    ['paused', '已暂停'],
    ['created', '已创建'],
    ['restarting', '重启中'],
    ['dead', '已失效'],
    ['removing', '移除中'],
  ]);
  const stateName = (c) => t(states.get(c.state) || c.state);
  const views = new Map();
  const pinned = new Set(),
    collapsed = new Set();
  const favoriteKey = 'docker-stars:' + (deviceId || id);
  const favorites = new Set(
    stars ? stars() : JSON.parse(localStorage.getItem(favoriteKey) || '[]'),
  );
  const usage = new Map(),
    history = new Map();
  function trend(id) {
    const samples = history.get(id) || [];
    if (!resources.checked || samples.length < 2) return '';
    const graph = (k) => {
      const values = samples.map((s) => parseFloat(s[k]) || 0);
      const peak = Math.max(1, ...values);
      return values.map((v) => '▁▂▃▄▅▆▇█'[Math.min(7, Math.round((7 * v) / peak))]).join('');
    };
    return (
      '<small class="trend" title="最近 ' +
      samples.length +
      ' 次 · CPU / 内存占用率 · 各自峰值归一化">' +
      graph('cpu') +
      ' / ' +
      graph('percent') +
      '</small>'
    );
  }
  const prefs = $('#docker-prefs'),
    group = $('#docker-group'),
    resources = $('#docker-resources'),
    interval = $('#docker-interval');
  let nextRefresh = 0,
    first = true,
    comparison;
  $('#docker-options').onclick = () => {
    prefs.hidden = !prefs.hidden;
  };
  group.onchange = () => drawList();
  resources.onchange = () => {
    if (resources.checked) void sample();
    else drawList();
  };
  interval.onchange = () => {
    nextRefresh = Date.now() + Number(interval.value) * 1000;
  };
  async function sample() {
    if (locked || activity || !resources.checked) return;
    activity++;
    syncButtons();
    try {
      const data = await query('stats');
      usage.clear();
      for (const r of data.stats) {
        usage.set(r.id, r);
        history.set(r.id, [...(history.get(r.id) || []), r].slice(-10));
      }
      drawList();
    } catch (e) {
      notice.textContent = '资源采样失败 · ' + String(e);
      resources.checked = false;
    } finally {
      activity--;
      syncButtons();
    }
  }
  const limit = 10;
  let entries = [],
    current,
    scope,
    locked = false,
    activity = 0,
    queue = Promise.resolve(),
    headline = '';
  const query = (op, params = {}) =>
    invoke('run_plugin', {
      request: {
        plugin: tool.id,
        revision: tool.revision,
        id,
        hours: 1,
        docker: { op, ...params },
      },
    });
  function stream(container, tail, receive, end) {
    const ticket = crypto.randomUUID(),
      output = new Channel();
    let stopped = false;
    output.onmessage = (data) => {
      if (!stopped) receive(data);
    };
    invoke('follow_logs', {
      ticket,
      output,
      request: {
        plugin: tool.id,
        revision: tool.revision,
        id,
        hours: 1,
        docker: { op: 'logs', id: container, tail },
      },
    }).then(
      () => {
        if (!stopped) end('日志流已结束');
      },
      (e) => {
        if (!stopped) end(String(e));
      },
    );
    return () => {
      stopped = true;
      invoke('stop_follow', { ticket }).catch(() => {});
    };
  }
  const selected = () => views.get(current?.id);
  function syncButtons() {
    for (const b of $$('[data-container-op],#docker-refresh', root))
      b.disabled = locked || activity > 0;
    list.inert = locked;
    for (const b of $$('[data-close-view],[data-view],[data-pin]', meta)) b.disabled = locked;
    slot.inert = locked;
  }
  // Host allows only one request for a plugin and target. Switching a tab never changes the target of a pending request.
  function read(key, view, op, params) {
    activity++;
    syncButtons();
    const task = queue.then(() => {
      if (views.get(key) !== view) throw Error('标签已关闭');
      return query(op, params);
    });
    queue = task.catch(() => {});
    return task.finally(() => {
      activity--;
      syncButtons();
    });
  }
  function showPicker(open) {
    if (open) selected()?.leave();
    body.classList.toggle('picking', open);
    if (open) {
      filter.focus();
    } else selected()?.attach();
  }
  $('#docker-dismiss').onclick = () => showPicker(false);
  filter.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing) list.querySelector('[data-container]')?.click();
    if (e.key === 'Escape') {
      e.stopPropagation();
      showPicker(false);
    }
  };
  function drawList() {
    const q = filter.value.trim().toLowerCase();
    const match = (c) =>
      [c.name, c.image, c.state, c.id, c.status, c.project, c.service, stateName(c)]
        .join(' ')
        .toLowerCase()
        .includes(q);
    const matches = entries.filter(match);
    const running = matches.filter((c) => c.state === 'running');
    const stopped = matches.filter((c) => c.state !== 'running');
    const groups = { running, other: stopped, all: [...running, ...stopped] };
    $('#docker-states').innerHTML = Object.entries({
      running: '运行中',
      other: '未运行',
      all: '全部',
    })
      .map(
        ([key, label]) =>
          `<button data-state="${key}" aria-pressed="${key === scope}">${t(label)} <span>${groups[key].length}</span></button>`,
      )
      .join('');
    const rows = groups[scope] || [];
    rows.sort((a, b) => Number(favorites.has(b.name)) - Number(favorites.has(a.name)));
    const grouped = group.checked && rows.some((c) => c.project);
    const sections = new Map();
    for (const c of rows) {
      const key = grouped ? c.project || '独立容器' : '';
      if (!sections.has(key)) sections.set(key, []);
      sections.get(key).push(c);
    }
    const detail = (c) => {
      const stat = resources.checked && usage.get(c.id);
      return esc(
        stat ? 'CPU ' + stat.cpu + ' · ' + stat.memory.split(' / ')[0] + ' · ' + c.status : c.image,
      );
    };
    const top = list.scrollTop;
    list.innerHTML =
      [...sections]
        .map(([key, items]) => {
          const total = grouped ? entries.filter((c) => (c.project || '独立容器') === key) : items;
          const heading = grouped
            ? `<button class="compose-group" data-project="${esc(key)}" aria-expanded="${!collapsed.has(key)}"><strong>${icon(collapsed.has(key) ? 'ChevronRight' : 'ChevronDown', 12)} ${esc(key)}</strong><span title="运行中 / 项目总数">${total.filter((c) => c.state === 'running').length}/${total.length}</span></button>`
            : '';
          return (
            heading +
            (grouped && collapsed.has(key) && !q
              ? ''
              : items
                  .map(
                    (c) =>
                      `<button data-container="${esc(c.id)}" title="${esc([c.name, c.status, c.image, c.service, usage.get(c.id)?.memory].filter(Boolean).join(' · '))}" aria-pressed="${c.id === current?.id}"><strong><i class="dot ${c.state === 'running' ? 'live' : ''}"></i>${esc(c.name)}</strong><small>${detail(c)}</small>${trend(c.id)}<em>${esc(stateName(c))}${favorites.has(c.name) ? icon('Star', 12) : ''}</em></button>`,
                  )
                  .join(''))
          );
        })
        .join('') ||
      (matches.length
        ? '<button data-state="all">查看全部匹配项 (' + matches.length + ')</button>'
        : '<p>没有匹配的容器</p>');
    list.scrollTop = top;
  }
  function highlight(key) {
    list.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
    list
      .querySelector('[data-container="' + CSS.escape(key) + '"]')
      ?.setAttribute('aria-pressed', 'true');
  }
  filter.oninput = () => {
    list.scrollTop = 0;
    drawList();
  };
  $('aside').onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.project) {
      const key = b.dataset.project;
      collapsed.has(key) ? collapsed.delete(key) : collapsed.add(key);
      drawList();
    }
    if (b.dataset.state) {
      scope = b.dataset.state;
      list.scrollTop = 0;
      drawList();
    }
    if (b.dataset.container) open(b.dataset.container);
  };
  function tabOrder() {
    return [...views.keys()].sort((a, b) => Number(pinned.has(b)) - Number(pinned.has(a)));
  }
  function drawMeta() {
    const c = current;
    const picker = `<button class="btn narrow" id="docker-pick" title="搜索或切换容器">${icon('Boxes', 15)}${c ? '' : '选择容器'}${icon('ChevronDown', 12)}</button>`;
    if (!c) {
      meta.innerHTML = picker;
      return;
    }
    const action = (op, label) =>
      `<button class="btn" data-container-op="${op}" title="${label} ${esc(c.name)}">${label}</button>`;
    const tabs = tabOrder()
      .map((key) => {
        const item = entries.find((x) => x.id === key);
        return `<div class="container-tab ${key === c.id ? 'chosen' : ''}">
        <button data-view="${esc(key)}" aria-pressed="${key === c.id}" title="${esc(item.name + ' · ' + stateName(item))}">${pinned.has(key) ? icon('Star', 12) : '<i class="dot ' + (item.state === 'running' ? 'live' : '') + '"></i>'}<span>${esc(item.name)}</span></button>
        ${pinned.has(key) ? '' : `<button data-close-view="${esc(key)}" aria-label="关闭 ${esc(item.name)} 日志" title="关闭日志标签">${icon('X', 12)}</button>`}</div>`;
      })
      .join('');
    meta.innerHTML = `<div class="line">${picker}<div id="container-tabs" role="group" aria-label="已打开的容器">${tabs}</div>
      ${workspace && c.state === 'running' && tool.workspace?.files ? `<button class="icon" data-resource="files" title="容器文件（${pageAccess === 'read' ? '只读' : '可读写'}）" aria-label="容器文件">${icon('FolderOpen', 15)}</button>` : ''}
      ${workspace && c.state === 'running' && tool.workspace?.terminal ? `<button class="icon" data-resource="terminal" aria-label="容器终端" ${pageAccess === 'all' && tool.terminalScopes?.includes(deviceId) ? 'title="容器终端"' : 'disabled title="需将设备页面手动权限设为「全部」，并在插件管理中授权容器终端"'}>${icon('Terminal', 15)}</button>` : ''}
      <button class="icon" data-pin="${esc(c.id)}" aria-pressed="${pinned.has(c.id)}" title="${pinned.has(c.id) ? '取消固定' : '固定当前容器'}">${icon('Star', 14)}</button>
      <button class="icon" id="docker-compare" title="与另一个已打开的容器对比" aria-pressed="${!!comparison}">${icon('Columns2', 14)}</button>
      <button class="text" id="container-details" aria-expanded="false" title="镜像、容器 ID、创建时间和端口">${t('详情')} ${icon('ChevronDown', 13)}</button>
      <small class="container-state ${c.state === 'running' ? 'active' : ''}">${esc(stateName(c))}</small>
      ${
        !write
          ? onEditPolicy
            ? `<button type="button" class="read-badge" data-open-policy title="设备页面手动权限为只读，点击调整权限（不影响 MCP）">${icon('ShieldCheck', 12)}只读</button>`
            : `<small class="read-badge" title="设备页面手动权限为只读，请在主窗口的设备权限中调整">${icon('ShieldCheck', 12)}只读</small>`
          : c.state === 'running'
            ? action('restart', '重启') + action('stop', '停止')
            : ['created', 'exited'].includes(c.state)
              ? action('start', '启动')
              : ''
      }</div>
      <div id="docker-info" hidden><strong>${esc(c.name)} · ${esc(c.status)}</strong><p title="${esc(c.id)}">${esc(c.id.slice(0, 12))} · ${esc(c.image)} · ${esc(c.created)}</p>
      <small>端口　${esc(c.ports || '无映射')}</small><p id="extra-details"></p></div>`;
    syncButtons();
    revealTab();
  }
  function revealTab() {
    const strip = $('#container-tabs'),
      tab = $('.container-tab.chosen');
    if (strip && tab) {
      strip.scrollLeft = tab.offsetLeft - (strip.clientWidth - tab.offsetWidth) / 2;
      strip.onwheel = (e) => {
        if (!e.deltaY || e.deltaX || strip.scrollWidth <= strip.clientWidth) return;
        e.preventDefault();
        strip.scrollLeft += e.deltaY;
      };
    }
  }
  meta.onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.openPolicy && onEditPolicy) return onEditPolicy();
    if (b.dataset.resource && current?.state === 'running')
      return workspace(b.dataset.resource, current);
    if (b.id === 'docker-pick') return showPicker(true);
    if (b.id === 'docker-compare') {
      if (comparison) {
        comparison = null;
        drawCompare();
        drawMeta();
        return;
      }
      const keys = tabOrder().filter((k) => k !== current.id);
      if (!keys.length) {
        notice.textContent = '先打开另一个容器标签，再进行对比';
        return;
      }
      comparison = keys[0];
      drawCompare();
      drawMeta();
      return;
    }
    if (b.id === 'container-details') {
      const info = $('#docker-info');
      info.hidden = !info.hidden;
      b.setAttribute('aria-expanded', String(!info.hidden));
      const target = $('#extra-details');
      if (!info.hidden && !target.textContent && !locked) {
        target.textContent = '正在读取健康状态、网络和挂载…';
        read(current.id, selected(), 'details', { id: current.id })
          .then((data) => {
            const [health, net, ...mounts] = data.details.split(' | ');
            target.textContent =
              '健康 ' + health + '　网络 ' + (net || '—') + '　挂载 ' + (mounts.join(' | ') || '—');
          })
          .catch((e) => (target.textContent = String(e)));
      }
      return;
    }
    if (locked) return;
    const { view, closeView, pin, containerOp } = b.dataset;
    if (view) return open(view);
    if (closeView) return close(closeView);
    if (pin) {
      if (pinned.has(pin)) {
        pinned.delete(pin);
        favorites.delete(current.name);
      } else {
        pinned.add(pin);
        favorites.add(current.name);
      }
      if (saveStars) saveStars([...favorites]);
      else localStorage.setItem(favoriteKey, JSON.stringify([...favorites]));
      drawList();
      drawMeta();
    }
    if (containerOp && write) void refresh(containerOp);
  };
  function empty() {
    current = null;
    slot.replaceChildren();
    notice.textContent = entries.length ? headline + ' · 选择容器查看日志' : '当前设备暂无容器';
    drawMeta();
    drawList();
  }
  function close(key) {
    const keys = tabOrder(),
      index = keys.indexOf(key);
    views.get(key)?.leave();
    views.delete(key);
    pinned.delete(key);
    drawCompare();
    if (current?.id === key) {
      current = null;
      const next = keys[index + 1] || keys[index - 1];
      return next ? open(next) : empty();
    }
    drawMeta();
    drawList();
  }
  function open(key, reload = false) {
    const item = entries.find((c) => c.id === key);
    if (!item || locked) return;
    if (body.classList.contains('picking')) showPicker(false);
    notice.textContent = '';
    if (current?.id === key && !reload && selected()) {
      revealTab();
      return;
    }
    if (!views.has(key)) {
      if (views.size >= limit) {
        const victim =
          [...views.keys()].find((k) => !pinned.has(k) && k !== current?.id) ||
          (!pinned.has(current?.id) ? current?.id : null);
        if (!victim) {
          notice.textContent = '已固定 10 个容器，请先取消一个固定。';
          return;
        }
        views.delete(victim);
      }
      const view = createLogView(
        item,
        (op, params) => read(key, view, op, params),
        stream,
        !!saveStars,
      );
      views.set(key, view);
      if (favorites.has(item.name)) pinned.add(key);
      reload = true;
    }
    selected()?.leave();
    current = item;
    const view = selected();
    slot.replaceChildren(view.root);
    drawCompare();
    drawMeta();
    highlight(key);
    view.attach();
    if (reload) view.reload();
  }
  function drawCompare() {
    $('#docker-second')?.remove();
    if (!current || !views.has(comparison) || current.id === comparison || !views.has(current.id)) {
      comparison = null;
      return;
    }
    const side = document.createElement('div');
    side.id = 'docker-second';
    const choices = tabOrder()
      .filter((k) => k !== current.id)
      .map((k) => entries.find((c) => c.id === k))
      .filter(Boolean);
    side.innerHTML = `<div class="line"><select aria-label="对比容器">${choices.map((c) => `<option value="${esc(c.id)}" ${c.id === comparison ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select><button class="icon" title="刷新对比日志">${icon('RefreshCw', 14)}</button></div><pre tabindex="0" aria-label="对比日志" translate="no"></pre>`;
    slot.append(side);
    side.querySelector('select').onchange = (e) => {
      comparison = e.target.value;
      drawCompare();
    };
    const view = views.get(comparison),
      output = side.querySelector('pre');
    const draw = () => {
      output.innerHTML = view.content() || '暂无日志';
      output.scrollTop = output.scrollHeight;
    };
    side.querySelector('button').onclick = () => view.reload().then(draw);
    draw();
  }
  async function refresh(operation, auto = false) {
    if (locked || activity) return;
    if (operation) selected()?.suspend();
    const key = current?.id;
    if (!auto) locked = true;
    else activity++;
    syncButtons();
    let done = false;
    const target = current?.name;
    try {
      if (operation) {
        notice.textContent = '等待系统确认 · ' + current.name;
        await query(operation, { id: key });
        done = true;
        notice.textContent = current.name + ' · 正在确认容器状态…';
      }
      if (!auto && !operation) notice.textContent = '正在读取容器…';
      const data = await query('list');
      const running = new Set(entries.filter((c) => c.state === 'running').map((c) => c.id));
      entries = data.containers;
      for (const id of history.keys()) if (!entries.some((e) => e.id === id)) history.delete(id);
      if (!operation && !first) {
        const failed = entries.filter(
          (c) => running.has(c.id) && ['exited', 'dead', 'restarting'].includes(c.state),
        );
        if (failed.length)
          window.dispatchEvent(
            new CustomEvent('container-alert', {
              detail:
                name +
                ' · 容器状态变化 · ' +
                failed.map((c) => c.name + ' ' + stateName(c)).join('，'),
            }),
          );
      }
      headline = data.summary.headline;
      scope ??= entries.some((c) => c.state === 'running') ? 'running' : 'all';
      for (const k of views.keys())
        if (!entries.some((c) => c.id === k)) {
          views.get(k)?.leave();
          views.delete(k);
          pinned.delete(k);
        }
      locked = false;
      if (first && restore?.names) {
        for (const n of restore.names.slice(0, 10)) {
          const row = entries.find((c) => c.name === n);
          if (row) open(row.id);
        }
        const chosen = entries.find((c) => c.name === restore.active);
        if (chosen) open(chosen.id);
      }
      const focus = auto || first ? current?.id : key;
      first = false;
      const keep = views.has(focus) ? focus : views.keys().next().value;
      if (keep) {
        drawList();
        if (auto && keep === current?.id) {
          current = entries.find((c) => c.id === keep);
          if ($('#docker-info')?.hidden) drawMeta();
          if (comparison && !views.has(comparison)) drawCompare();
        } else open(keep, !auto && !(restore && focus !== key));
        if (done && operation !== 'stop' && keep === key) selected()?.follow();
      } else empty();
      if (done) {
        const state = entries.find((c) => c.id === key);
        notice.textContent =
          target +
          ' · ' +
          { start: '已启动', restart: '已重启', stop: '已停止' }[operation] +
          (state ? ' · ' + state.status : '');
      }
    } catch (error) {
      notice.textContent = done ? '操作已执行，刷新失败 · ' + String(error) : String(error);
      if (!current) drawMeta();
    } finally {
      locked = false;
      if (auto) activity--;
      syncButtons();
      if (resources.checked) void sample();
    }
  }
  $('#docker-refresh').onclick = () => refresh();
  void refresh();
  let clock;
  function watch() {
    clearInterval(clock);
    clock = setInterval(() => {
      if (!root.isConnected) {
        clearInterval(clock);
        selected()?.leave();
        return;
      }
      if (document.hidden || !root.clientHeight) {
        selected()?.suspend();
        return;
      }
      if (
        document.hidden ||
        !root.clientHeight ||
        locked ||
        activity ||
        body.classList.contains('picking')
      )
        return;
      if (interval.value !== '0' && Date.now() >= nextRefresh) {
        nextRefresh = Date.now() + Number(interval.value) * 1000;
        void refresh(null, true);
      } else selected()?.tick();
    }, 1000);
  }
  const attach = () => {
    revealTab();
    selected()?.attach();
    watch();
  };
  attach.detach = () => {
    clearInterval(clock);
    selected()?.leave();
  };
  attach.snapshot = () => ({
    names: tabOrder()
      .map((k) => entries.find((c) => c.id === k)?.name)
      .filter(Boolean),
    active: current?.name,
  });
  watch();
  return attach;
}
function createLogView(current, query, stream, desktop) {
  const root = document.createElement('div');
  root.className = 'log-view';
  const $ = (selector) => root.querySelector(selector);
  root.innerHTML = `       <div class="line" id="docker-search">
         <input type="search" id="log-search" placeholder="${t('搜索当前日志')}" aria-label="搜索当前日志">
         <button id="log-find-options" title="大小写、正则与匹配导航" class="icon" aria-pressed="false">${icon('ListFilter', 14)}</button>
         <div id="log-levels" role="group" aria-label="日志级别">${Object.entries({
           all: '全部',
           error: 'ERR',
           warn: 'WARN',
           info: 'INFO',
           debug: 'DEBUG',
         })
           .map(([k, v]) => `<button data-level="${k}" aria-pressed="${k === 'all'}">${v}</button>`)
           .join('')}</div>
         <select id="docker-tail" aria-label="日志行数">${[100, 200, 500, 1000].map((n) => `<option ${n === 200 ? 'selected' : ''} value="${n}">最近 ${n} 行</option>`).join('')}</select>
         <button class="btn" id="log-follow" title="持续接收容器日志 · 上滚暂停跟随" aria-pressed="false">${t('跟随')}</button>
         <button class="icon" id="log-refresh" title="刷新日志" aria-label="刷新日志">${icon('RefreshCw')}</button>
         <button class="btn" id="log-analysis" title="在远端搜索、统计日志和查看上下文" aria-pressed="false">${t('分析')}</button>
       </div>
       <div class="line" id="log-advanced" hidden>
       <button id="log-case" aria-pressed="false" title="区分大小写">Aa</button><button id="log-regex" title="正则表达式" aria-pressed="false">.*</button>
       <button id="log-prev" title="上一个匹配">${icon('ArrowUp', 14)}</button><button id="log-next" title="下一个匹配">${icon('ArrowDown', 14)}</button>
       <small id="log-position"></small>
       <button id="log-wrap" aria-pressed="true">换行</button><button id="log-clock" aria-pressed="true" title="显示或隐藏原始日志自带的时间戳">时间戳</button>
       <button id="log-save-query" title="收藏当前搜索到本机">${icon('Star', 14)}</button><select id="log-queries" aria-label="常用搜索"></select>
       <button id="log-export" title="导出筛选结果 · 包含原始时间戳" ${desktop ? '' : 'hidden'}>${icon('Download', 14)}</button></div>
       <div class="line" id="log-options" hidden>
         <select id="log-since" aria-label="分析时间范围"><option value="5m">近 5 分钟</option><option value="15m">近 15 分钟</option><option value="1h" selected>近 1 小时</option><option value="6h">近 6 小时</option><option value="24h">近 24 小时</option></select>
         <select id="log-context" aria-label="匹配行上下文"><option value="0">仅匹配行</option><option value="3">上下文 ±3</option><option value="10">上下文 ±10</option><option value="20">上下文 ±20</option></select>
         <button class="btn" id="log-run">搜索</button><button class="btn" id="log-stats">统计</button>
       </div>
       <pre id="docker-log" tabindex="0" aria-label="容器日志" translate="no"></pre>
       <button id="log-new" hidden></button>
       <small role="status" id="docker-status"></small>`;
  let stamp = '',
    scroll = 0;
  const output = $('#docker-log'),
    status = $('#docker-status'),
    search = $('#log-search'),
    analysis = $('#log-analysis'),
    options = $('#log-options'),
    since = $('#log-since'),
    context = $('#log-context'),
    tail = $('#docker-tail');
  const follow = $('#log-follow'),
    advanced = $('#log-advanced'),
    jump = $('#log-new');
  let following = false,
    paused = false,
    stopStream,
    unseen = 0,
    pendingLogs,
    filterTask,
    index = 0,
    matched = [],
    timer;
  let logs = [],
    level = 'all',
    busy = false,
    loaded = false,
    remote = false,
    summary = false;
  function setBusy(value) {
    busy = value;
    for (const b of $$('button,select', root)) b.disabled = value;
    search.disabled = value || (!loaded && !remote);
    context.disabled = value || summary;
  }

  async function job(task) {
    if (busy) return;
    setBusy(true);
    try {
      await task();
    } catch (e) {
      output.textContent = '';
      status.textContent = String(e);
    } finally {
      setBusy(false);
    }
  }
  let pendingScroll;
  function applyScroll() {
    if (pendingScroll === undefined || !root.isConnected || !output.clientHeight) return;
    output.scrollTop = pendingScroll ? 0 : output.scrollHeight;
    pendingScroll = undefined;
  }
  function drawLevels() {
    for (const button of $$('[data-level]', root)) {
      const key = button.dataset.level;
      button.setAttribute('aria-pressed', String(key === level));
      if (remote) {
        button.title = button.textContent;
        delete button.dataset.count;
        continue;
      }
      const count = key === 'all' ? logs.length : logs.filter((r) => r.level === key).length;
      button.title = button.textContent + ' · ' + count + ' 行';
      if (key === 'error' || key === 'warn') button.dataset.count = count || '';
    }
  }
  const enabled = (b) => b.getAttribute('aria-pressed') === 'true';
  const toggle = (b) => b.setAttribute('aria-pressed', String(!enabled(b)));
  const saved = $('#log-queries'),
    saveQuery = $('#log-save-query');
  const queries = () => JSON.parse(localStorage.getItem('docker-queries') || '[]');
  function drawQueries() {
    saved.replaceChildren(new Option('常用搜索', ''), ...queries().map((q) => new Option(q, q)));
  }
  saved.onchange = () => {
    if (saved.value) {
      search.value = saved.value;
      renderLogs();
      saved.value = '';
    }
  };
  saveQuery.onclick = () => {
    const q = search.value.trim();
    if (!q || q.length > 256) {
      status.textContent = '请输入 1 到 256 个字符的搜索内容';
      return;
    }
    const list = queries(),
      exists = list.includes(q);
    localStorage.setItem(
      'docker-queries',
      JSON.stringify(exists ? list.filter((s) => s !== q) : [q, ...list].slice(0, 24)),
    );
    drawQueries();
    status.textContent = exists ? '已移除收藏' : '已收藏到本机 · 再次点击移除';
  };
  $('#log-wrap').onclick = (e) => {
    toggle(e.currentTarget);
    output.style.whiteSpace = enabled(e.currentTarget) ? 'pre-wrap' : 'pre';
  };
  $('#log-clock').onclick = (e) => {
    toggle(e.currentTarget);
    output.classList.toggle('hide-time', !enabled(e.currentTarget));
  };
  $('#log-export').onclick = async () => {
    if (!matched.length || filterTask || remote) return;
    try {
      if (
        await invoke('export_logs', {
          content: matched.map((r) => r.stamp + r.body).join('\n') + '\n',
        })
      )
        status.textContent = '已导出匹配日志';
    } catch (e) {
      status.textContent = String(e);
    }
  };
  output.oncontextmenu = async (e) => {
    const row = e.target.closest('#docker-log > span');
    if (!row || remote || getSelection()?.toString()) return;
    e.preventDefault();
    try {
      await navigator.clipboard.writeText(row.textContent);
      status.textContent = '已复制整行';
    } catch {
      status.textContent = '无法访问剪贴板';
    }
  };
  const more = $('#log-find-options');
  more.onclick = () => {
    drawQueries();
    toggle(more);
    advanced.hidden = !enabled(more);
  };
  for (const b of [$('#log-case'), $('#log-regex')])
    b.onclick = () => {
      toggle(b);
      renderLogs();
    };
  function navigate(delta) {
    if (!matched.length) return;
    const rows = output.children;
    rows[index]?.classList.remove('found');
    index = (index + delta + matched.length) % matched.length;
    rows[index]?.classList.add('found');
    rows[index]?.scrollIntoView({ block: 'nearest' });
    $('#log-position').textContent = index + 1 + ' / ' + matched.length;
  }
  $('#log-prev').onclick = () => navigate(-1);
  $('#log-next').onclick = () => navigate(1);
  function stopFilter() {
    clearTimeout(timer);
    filterTask?.terminate();
    filterTask = null;
  }
  function renderLogs() {
    if (!loaded || remote) return;
    const q = search.value.trim();
    stopFilter();
    const rows = filterRows(logs, level, '');
    const sensitive = enabled($('#log-case'));
    if (q && enabled($('#log-regex'))) {
      let worker;
      try {
        worker = filterTask = new Worker('log-search.js');
      } catch {
        status.textContent = '此环境无法加载正则搜索';
        return;
      }
      const error = (message) => {
        stopFilter();
        status.textContent = message;
        output.textContent = '';
        matched = [];
      };
      worker.onmessage = (e) => {
        if (worker !== filterTask) return;
        stopFilter();
        if (e.data.error) return error('正则无效 · ' + e.data.error);
        drawMatches(
          q,
          e.data.matches.map((i) => rows[i]),
        );
      };
      worker.onerror = () => error('无法加载正则搜索');
      timer = setTimeout(() => error('表达式耗时过长，已停止搜索'), 700);
      worker.postMessage({ query: q, lines: rows.map((r) => r.stamp + r.body), sensitive });
      return;
    }
    drawMatches(
      q,
      sensitive ? rows.filter((r) => (r.stamp + r.body).includes(q)) : filterRows(rows, 'all', q),
    );
  }
  function drawMatches(q, match) {
    output.setAttribute('aria-label', '容器日志');
    matched = match;
    index = 0;
    $('#log-position').textContent = match.length ? '1 / ' + match.length : '0 / 0';
    const filtered = q || level !== 'all';
    status.textContent =
      stamp +
      ' · ' +
      (filtered ? '匹配 ' + match.length + ' / ' : '') +
      logs.length +
      ' 行 · 标准输出和错误输出';
    drawLevels();
    output.innerHTML =
      match
        .map(
          (r) =>
            `<span class="log-${r.level}"><span class="log-time">${esc(r.stamp)}</span>${esc(r.body)}</span>`,
        )
        .join('\n') || (filtered ? '没有匹配的日志' : '暂无日志');
    pendingScroll = !!filtered && !following;
    if (!advanced.hidden && filtered && !following)
      output.firstElementChild?.classList.add('found');
    applyScroll();
  }
  function setAnalysis(enabled) {
    stopFilter();
    setFollow(false);
    follow.hidden = more.hidden = enabled;
    advanced.hidden = enabled || !more.matches('[aria-pressed=true]');
    remote = enabled;
    summary = false;
    options.hidden = !remote;
    tail.hidden = remote;
    analysis.setAttribute('aria-pressed', String(remote));
    analysis.textContent = t(remote ? '返回日志' : '分析');
    search.placeholder = remote ? '关键词 · 回车搜索' : '搜索当前日志';
    search.setAttribute('aria-label', search.placeholder);
    search.maxLength = remote ? 128 : 2048;
    status.classList.remove('partial');
    drawLevels();
  }
  function report(data) {
    const cap = data.scanLimited ? ' · 仅扫描最近 ' + data.scanned + ' 行' : '';
    const limited = data.resultLimited ? ' · 结果已精简，请缩小范围' : '';
    status.textContent =
      stamp +
      ' · ' +
      '近 ' +
      data.since +
      ' · 扫描 ' +
      data.scanned +
      ' 行 · 命中 ' +
      data.matched +
      ' 行' +
      cap +
      limited;
    status.classList.toggle('partial', !!data.truncated);
    output.setAttribute('aria-label', summary ? '日志摘要' : '日志搜索与上下文');
    if (summary) {
      const counts = ['ERROR', 'FATAL', 'WARN', 'INFO', 'DEBUG', 'OTHER'].map(
        (k) =>
          '<span class="log-' +
          (k === 'FATAL' ? 'error' : k.toLowerCase()) +
          '">' +
          k +
          ' ' +
          Number(data.counts[k] || 0) +
          '</span>',
      );
      const group = (title, items) =>
        '\n\n' +
        title +
        '\n' +
        (items.map((x) => '  ' + Number(x.count) + ' × ' + esc(x.name ?? x.message)).join('\n') ||
          '  无');
      output.innerHTML =
        counts.join('   ') +
        group('异常类型', data.exceptions) +
        group('重复错误与警告', data.repeated);
    } else {
      output.innerHTML =
        data.rows
          .map((r, i) => {
            const gap = i && data.rows[i - 1].line + 1 !== r.line ? '···\n' : '';
            const kind =
              { ERROR: 'error', FATAL: 'error', WARN: 'warn', INFO: 'info', DEBUG: 'debug' }[
                r.level
              ] || 'plain';
            return (
              gap +
              '<span class="log-' +
              kind +
              '"><span class="log-time">' +
              (r.hit ? '› ' : '  ') +
              String(Number(r.line)).padStart(4) +
              '  </span>' +
              esc(r.text) +
              (r.clipped ? ' …' : '') +
              '</span>'
            );
          })
          .join('\n') || '扫描范围内没有匹配的日志';
    }
    pendingScroll = true;
    applyScroll();
  }
  async function analyze(stats = false) {
    summary = stats;
    $('#log-stats').setAttribute('aria-pressed', String(stats));
    $('#log-run').setAttribute('aria-pressed', String(!stats));
    const radius = Number(context.value);
    const mode = stats ? 'summary' : radius ? 'context' : 'search';
    const levels =
      level === 'error' ? ['ERROR', 'FATAL'] : level === 'all' ? [] : [level.toUpperCase()];
    const input = {
      container: current.id,
      since: since.value,
      levels,
      keyword: search.value.trim(),
    };
    if (!stats) Object.assign(input, { context: radius, limit: radius ? 10 : 50 });
    output.textContent = '';
    status.classList.remove('partial');
    status.textContent = '正在远端分析，最多扫描 10,000 行…';
    const data = await query('analyze', { mode, query: input });
    stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    report(data);
  }
  function suspend() {
    stopStream?.();
    stopStream = null;
  }
  function tick() {
    if (
      !following ||
      stopStream ||
      remote ||
      busy ||
      !root.isConnected ||
      document.hidden ||
      !root.clientHeight
    )
      return;
    let initial = true;
    stopStream = stream(
      current.id,
      Number(tail.value),
      (data) => {
        const rows = logRows(data);
        const previous = initial ? [] : pendingLogs || logs;
        const next = previous.concat(rows).slice(-Number(tail.value));
        // Bound memory even when the source emits very long lines.
        let size = 0;
        for (let i = next.length - 1; i >= 0; i--) {
          size += next[i].body.length + next[i].stamp.length;
          if (size > 1048576) {
            next.splice(0, i + 1);
            break;
          }
        }
        stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
        if (paused) {
          const last = logs.at(-1);
          const cut =
            initial && last
              ? rows.findLastIndex((r) => r.stamp === last.stamp && r.body === last.body)
              : -1;
          unseen += rows.length - cut - 1;
          pendingLogs = next;
          jump.textContent = '↓ 新增 ' + unseen + ' 行';
        } else {
          loaded = true;
          logs = next;
          renderLogs();
        }
        initial = false;
      },
      (message) => {
        setFollow(false);
        status.textContent = message;
      },
    );
  }
  function setFollow(value) {
    if (!value) suspend();
    following = value;
    paused = false;
    unseen = 0;
    follow.textContent = t(value ? '暂停' : '跟随');
    follow.setAttribute('aria-pressed', String(value));
    jump.hidden = true;
    if (pendingLogs) {
      logs = pendingLogs;
      pendingLogs = null;
      renderLogs();
    }
    if (value) {
      output.scrollTop = output.scrollHeight;
      tick();
    }
  }
  follow.onclick = () => setFollow(!following);
  jump.onclick = () => setFollow(true);
  output.onscroll = () => {
    if (!following || !output.clientHeight || !loaded) return;
    const up = output.scrollHeight - output.scrollTop - output.clientHeight > 10;
    if (!up && paused) return setFollow(true);
    paused = up;
    if (up) {
      jump.hidden = false;
      jump.textContent = unseen ? '↓ 新增 ' + unseen + ' 行' : '↓ 回到最新';
    }
  };
  async function getLogs() {
    suspend();
    stopFilter();
    pendingLogs = null;
    unseen = 0;
    paused = false;
    jump.hidden = true;
    loaded = false;
    logs = [];
    output.textContent = '';
    status.textContent = '正在读取日志…';
    const data = await query('logs', { id: current.id, tail: Number(tail.value) });
    stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    logs = logRows(data.logs);
    loaded = true;
    renderLogs();
  }

  analysis.onclick = () => {
    setAnalysis(!remote);
    if (remote) job(() => analyze());
    else job(getLogs);
  };
  $('#log-run').onclick = () => job(() => analyze());
  $('#log-stats').onclick = () => job(() => analyze(true));
  since.onchange = () => job(() => analyze(summary));
  context.onchange = () => job(() => analyze());
  search.oninput = () => {
    if (!remote) return renderLogs();
    output.textContent = '';
    status.textContent = '按回车搜索，或点击统计';
    status.classList.remove('partial');
  };
  search.onkeydown = (event) => {
    if (!remote && event.key === 'Enter' && !event.isComposing) navigate(event.shiftKey ? -1 : 1);
    if (remote && event.key === 'Enter' && !event.isComposing) job(() => analyze());
  };
  for (const b of $$('[data-level]', root))
    b.onclick = () => {
      level = b.dataset.level;
      if (remote) {
        drawLevels();
        job(() => analyze(summary));
      } else renderLogs();
    };
  root.onkeydown = (e) => {
    if (
      (e.ctrlKey || e.metaKey) &&
      e.key.toLowerCase() === 'f' &&
      !search.disabled &&
      !$('#docker-search').hidden
    ) {
      e.preventDefault();
      search.select();
      search.focus();
    }
  };
  tail.onchange = $('#log-refresh').onclick = () =>
    job(() => (remote ? analyze(summary) : getLogs()));

  return {
    root,
    tick,
    suspend,
    content: () => output.innerHTML,
    follow: () => {
      if (!remote) setFollow(true);
    },
    leave() {
      suspend();
      scroll = output.scrollTop;
    },
    attach() {
      tick();
      if (pendingScroll === undefined) output.scrollTop = scroll;
      else applyScroll();
    },
    reload() {
      return job(() => (remote ? analyze(summary) : getLogs()));
    },
  };
}
