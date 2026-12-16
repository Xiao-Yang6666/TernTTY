import { invoke } from '@tauri-apps/api/core';
import { $$, esc, icon } from './common.js';
import './docker.css';
import { logRows, filterRows } from './log-lines.js';

export function dockerPanel(root, { tool, id, name, access }) {
  const $ = (selector) => root.querySelector(selector);
  root.className = 'docker';
  root.innerHTML = `<div id="docker-body">
       <aside><div class="line"><input id="docker-filter" type="search" placeholder="筛选容器、镜像或状态" aria-label="筛选容器">
       <button class="icon" id="docker-refresh" title="刷新容器 · ${esc(name)}" aria-label="刷新容器">${icon('RefreshCw')}</button></div>
       <div id="docker-summary"></div><div id="containers"></div></aside>
       <section><div id="docker-pick-row" class="line"><select id="docker-pick" aria-label="选择容器"></select><button class="icon" id="docker-pick-refresh" title="刷新容器">${icon('RefreshCw')}</button></div><div id="docker-meta"></div>
       <div class="line" id="docker-search" hidden>
         <input type="search" id="log-search" placeholder="搜索当前日志" aria-label="搜索当前日志">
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
         <button class="icon" id="log-refresh" title="刷新日志" aria-label="刷新日志">${icon('RefreshCw')}</button>
         <button class="btn" id="log-analysis" title="在远端搜索、统计日志和查看上下文" aria-pressed="false">分析</button>
       </div>
       <div class="line" id="log-options" hidden>
         <select id="log-since" aria-label="分析时间范围"><option value="5m">近 5 分钟</option><option value="15m">近 15 分钟</option><option value="1h" selected>近 1 小时</option><option value="6h">近 6 小时</option><option value="24h">近 24 小时</option></select>
         <select id="log-context" aria-label="匹配行上下文"><option value="0">仅匹配行</option><option value="3">上下文 ±3</option><option value="10">上下文 ±10</option><option value="20">上下文 ±20</option></select>
         <button class="btn" id="log-run">搜索</button><button class="btn" id="log-stats">统计</button>
       </div>
       <pre id="docker-log" tabindex="0"></pre>
       <small role="status" id="docker-status"></small></section></div>`;
  const body = $('#docker-body');
  if (!body) return;
  const output = $('#docker-log'),
    status = $('#docker-status'),
    meta = $('#docker-meta'),
    list = $('#containers'),
    filter = $('#docker-filter'),
    search = $('#log-search'),
    analysis = $('#log-analysis'),
    options = $('#log-options'),
    since = $('#log-since'),
    context = $('#log-context'),
    tail = $('#docker-tail');
  let entries = [],
    current,
    logs = [],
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
      if (!entries.length) $('#docker-summary').textContent = '容器列表不可用';
      status.textContent = String(e);
    } finally {
      setBusy(false);
    }
  }
  let pendingScroll;
  function applyScroll() {
    if (pendingScroll === undefined || !root.isConnected) return;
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
  function renderLogs() {
    if (!loaded || remote) return;
    const q = search.value.trim();
    const match = filterRows(logs, level, q);
    const filtered = q || level !== 'all';
    status.textContent =
      (filtered ? '匹配 ' + match.length + ' / ' : '') + logs.length + ' 行 · 标准输出和错误输出';
    drawLevels();
    output.innerHTML =
      match
        .map(
          (r) =>
            `<span class="log-${r.level}"><span class="log-time">${esc(r.stamp)}</span>${esc(r.body)}</span>`,
        )
        .join('\n') || (filtered ? '没有匹配的日志' : '暂无日志');
    pendingScroll = !!filtered;
    applyScroll();
  }
  function setAnalysis(enabled) {
    remote = enabled;
    summary = false;
    options.hidden = !remote;
    tail.hidden = remote;
    analysis.setAttribute('aria-pressed', String(remote));
    analysis.textContent = remote ? '返回日志' : '分析';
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
    report(await query('analyze', { mode, query: input }));
  }
  async function getLogs() {
    loaded = false;
    logs = [];
    output.textContent = '';
    status.textContent = '正在读取日志…';
    const data = await query('logs', { id: current.id, tail: Number(tail.value) });
    logs = logRows(data.logs);
    loaded = true;
    renderLogs();
  }
  function drawList() {
    const q = filter.value.trim().toLowerCase();
    const visible = entries.filter((c) =>
      [c.name, c.image, c.state, c.id, c.status].join(' ').toLowerCase().includes(q),
    );
    const pick = $('#docker-pick');
    pick.innerHTML =
      '<option value="">选择容器</option>' +
      entries
        .map((c) => `<option value="${esc(c.id)}">${esc(c.name)} · ${esc(c.state)}</option>`)
        .join('');
    pick.value = current?.id || '';
    pick.onchange = () => {
      if (pick.value) job(() => select(entries.find((c) => c.id === pick.value)));
    };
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
    if (current?.id !== c.id) {
      search.value = '';
      level = 'all';
      setAnalysis(false);
    }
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
    meta.innerHTML = `<div class="line"><h3 title="${esc(c.name)}">${esc(c.name)}</h3><small class="docker-host">${esc(name)}</small>
    <button class="text" id="container-details" aria-expanded="false" title="镜像、容器 ID、创建时间和端口">详情 ${icon('ChevronDown', 13)}</button><small class="push">${esc(states.get(c.state) || c.state)}</small>
      ${!write ? '<small>只读</small>' : c.state === 'running' ? action('restart', '重启') + action('stop', '停止') : ['created', 'exited'].includes(c.state) ? action('start', '启动') : ''}</div>
      <div id="docker-info" hidden><p title="${esc(c.id)}">${esc(c.id.slice(0, 12))} · ${esc(c.image)} · ${esc(c.created)}</p>
      <small>端口　${esc(c.ports || '无映射')}</small></div>`;
    $('#container-details').onclick = (e) => {
      const info = $('#docker-info');
      info.hidden = !info.hidden;
      e.currentTarget.setAttribute('aria-expanded', String(!info.hidden));
    };
    $('#docker-search').hidden = false;
    for (const b of $$('[data-container-op]', meta))
      b.onclick = () =>
        job(async () => {
          status.textContent = '等待系统确认…';
          await query(b.dataset.containerOp, { id: c.id });
          await refresh(c.id);
        });
    setBusy(true);
    if (remote) await analyze(summary);
    else await getLogs();
  }
  async function refresh(keep) {
    entries = [];
    logs = [];
    loaded = false;
    list.replaceChildren();
    $('#docker-pick').replaceChildren();
    meta.replaceChildren();
    output.textContent = '';
    $('#docker-search').hidden = true;
    options.hidden = true;
    $('#docker-summary').textContent = '正在读取…';
    status.textContent = '';
    const data = await query('list');
    entries = data.containers;
    $('#docker-summary').textContent = data.summary.headline;
    const previous = entries.find((c) => c.id === keep);
    if (previous) {
      options.hidden = !remote;
      return select(previous);
    }
    current = null;
    drawList();
    output.textContent = entries.length ? '选择容器查看详情和日志' : '当前设备暂无容器';
    status.textContent = (data.summary.rows || []).map(([k, v]) => k + ' ' + v).join(' · ');
  }
  $('#docker-pick-refresh').onclick = $('#docker-refresh').onclick = () =>
    job(() => refresh(current?.id));
  filter.oninput = drawList;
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
  void job(() => refresh());
  return applyScroll;
}
