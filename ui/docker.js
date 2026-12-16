import { invoke } from '@tauri-apps/api/core';
import { $, $$, esc, icon } from './common.js';
import './docker.css';

export function dockerPanel(root, { tool, id, name, access }) {
  root.className = 'docker';
  root.innerHTML = `<div class="heading"><h2>${icon('Boxes', 18)} Docker 容器</h2>
    <span class="push">${esc(name)}</span>
    <button class="icon" id="docker-refresh" title="刷新容器" aria-label="刷新容器">${icon('RefreshCw')}</button></div>
    <div id="docker-body">
       <aside><input id="docker-filter" type="search" placeholder="筛选名称、镜像或状态" aria-label="筛选容器">
       <div id="docker-summary"></div><div id="containers"></div></aside>
       <section><div id="docker-meta"></div>
       <div class="line" id="docker-search" hidden>
         <input type="search" id="log-search" placeholder="搜索当前日志" aria-label="搜索当前日志">
         <select id="docker-tail" aria-label="日志行数">${[100, 200, 500, 1000].map((n) => `<option ${n === 200 ? 'selected' : ''} value="${n}">最近 ${n} 行</option>`).join('')}</select>
         <button class="icon" id="log-refresh" title="刷新日志" aria-label="刷新日志">${icon('RefreshCw')}</button>
       </div>
       <small role="status" id="docker-status"></small>
       <pre id="docker-log" tabindex="0"></pre></section></div>`;
  const body = $('#docker-body');
  if (!body) return;
  const output = $('#docker-log'),
    status = $('#docker-status'),
    meta = $('#docker-meta'),
    list = $('#containers'),
    filter = $('#docker-filter'),
    search = $('#log-search'),
    tail = $('#docker-tail');
  let entries = [],
    current,
    logs = '',
    busy = false,
    loaded = false;
  function setBusy(value) {
    busy = value;
    for (const b of $$('button,select', root)) b.disabled = value;
    search.disabled = value || !loaded;
  }
  function query(op, params = {}) {
    return invoke('run_plugin', {
      request: {
        plugin: tool.id,
        revision: tool.revision,
        id,
        hours: 1,
        docker: { op, ...params },
      },
    });
  }
  async function job(task) {
    if (busy) return;
    setBusy(true);
    try {
      await task();
    } catch (e) {
      if (body.isConnected) {
        if (!entries.length) $('#docker-summary').textContent = '容器列表不可用';
        status.textContent = String(e);
      }
    } finally {
      if (body.isConnected) setBusy(false);
    }
  }
  function renderLogs() {
    if (!loaded) return;
    const q = search.value.toLowerCase();
    const lines = logs ? logs.split('\n') : [];
    const match = q ? lines.filter((l) => l.toLowerCase().includes(q)) : lines;
    status.textContent = q
      ? `匹配 ${match.length} / ${lines.length} 行`
      : `${lines.length} 行 · 标准输出和错误输出`;
    output.textContent = match.join('\n') || (q ? '没有匹配的日志' : '暂无日志');
    output.scrollTop = q ? 0 : output.scrollHeight;
  }
  async function getLogs() {
    loaded = false;
    logs = '';
    output.textContent = '';
    status.textContent = '正在读取日志…';
    const data = await query('logs', { id: current.id, tail: Number(tail.value) });
    logs = data.logs
      .replace(/\x1b\[[0-9;]*m/g, '')
      .replace(/\r\n/g, '\n')
      .replace(/\n$/, '');
    loaded = true;
    renderLogs();
  }
  function drawList() {
    const q = filter.value.trim().toLowerCase();
    const visible = entries.filter((c) =>
      [c.name, c.image, c.state, c.id, c.status].join(' ').toLowerCase().includes(q),
    );
    list.innerHTML =
      visible
        .map(
          (c) =>
            `<button data-container="${esc(c.id)}" aria-pressed="${current?.id === c.id}" ${busy ? 'disabled' : ''}><strong><i class="dot ${c.state === 'running' ? 'live' : ''}"></i>${esc(c.name)}</strong><small>${esc(c.image)}</small><small>${esc(c.status)}</small></button>`,
        )
        .join('') || '<p>没有匹配的容器</p>';
    for (const b of $$('button', list))
      b.onclick = () => job(() => select(visible.find((c) => c.id === b.dataset.container)));
  }
  async function select(c) {
    if (current?.id !== c.id) search.value = '';
    current = c;
    drawList();
    const write = ['all', 'write'].includes(access);
    const states = new Map([
      ['running', '运行中'],
      ['exited', '已退出'],
      ['paused', '已暂停'],
      ['created', '已创建'],
      ['restarting', '重启中'],
    ]);
    const action = (op, label) => `<button class="btn" data-container-op="${op}">${label}</button>`;
    meta.innerHTML = `<div class="line"><h3>${esc(c.name)}</h3><small class="push">${esc(states.get(c.state) || c.state)}</small>
      ${!write ? '<small>只读</small>' : c.state === 'running' ? action('restart', '重启') + action('stop', '停止') : ['created', 'exited'].includes(c.state) ? action('start', '启动') : ''}</div>
      <p title="${esc(c.id)}">${esc(c.id.slice(0, 12))} · ${esc(c.image)} · ${esc(c.created)}</p>
      <small>端口　${esc(c.ports || '无映射')}</small>`;
    $('#docker-search').hidden = false;
    for (const b of $$('[data-container-op]', meta))
      b.onclick = () =>
        job(async () => {
          status.textContent = '等待系统确认…';
          await query(b.dataset.containerOp, { id: c.id });
          await refresh(c.id);
        });
    setBusy(true);
    await getLogs();
  }
  async function refresh(keep) {
    entries = [];
    current = null;
    logs = '';
    loaded = false;
    list.replaceChildren();
    meta.replaceChildren();
    output.textContent = '';
    $('#docker-search').hidden = true;
    $('#docker-summary').textContent = '正在读取…';
    status.textContent = '';
    const data = await query('list');
    entries = data.containers;
    $('#docker-summary').textContent = data.summary.headline;
    const previous = entries.find((c) => c.id === keep);
    if (previous) return select(previous);
    drawList();
    output.textContent = entries.length ? '选择左侧容器查看详情和日志' : '当前设备暂无容器';
    status.textContent = (data.summary.rows || []).map(([k, v]) => k + ' ' + v).join(' · ');
  }
  $('#docker-refresh').onclick = () => job(() => refresh(current?.id));
  filter.oninput = drawList;
  search.oninput = renderLogs;
  tail.onchange = $('#log-refresh').onclick = () => job(getLogs);
  void job(() => refresh());
}
