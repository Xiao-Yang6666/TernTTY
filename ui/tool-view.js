import { esc, time } from './common.js';
export function alertRow(a) {
  return `<div class="tool-event ${a.priority === 2 ? 'urgent' : ''}"><strong>${a.read === false ? '● ' : ''}${esc(a.title)}</strong><div>${esc(a.detail)}</div><small>${a.name ? esc(a.name) + ' · ' : ''}${esc(a.source)} · ${esc(time(a.at))}</small></div>`;
}
const rows = (items) =>
  (items || [])
    .map(
      ([a, b]) =>
        `<div class="tool-source"><span>${esc(a)}</span><span class="tw-mono" translate="no">${esc(typeof b === 'number' ? time(b) : b)}</span></div>`,
    )
    .join('');
export function result(t, s, directory = '') {
  const v = s.view;
  if (!v) return `<section><p>${esc(t.description)}</p></section>`;
  return `<section aria-label="运行结果"><strong>${esc(v.headline)}</strong>
 <small class="tw-mono">${t.capability === 'events.read' ? '近 ' + s.range + ' 小时 · ' : ''}${esc(time(s.at))}${s.resultPath ? ' · ' + esc(s.resultPath) : ''}</small>
 ${(v.alerts || []).map(alertRow).join('')}
 ${rows(v.rows)}
 ${(v.notes || [])
   .filter(Boolean)
   .map((n) => `<p class="plugin-text">${esc(n)}</p>`)
   .join('')}
 ${(v.details || []).map((d) => `<details><summary>${esc(d.title)}</summary><p class="plugin-text">${esc(d.text)}</p>${rows(d.rows)}</details>`).join('')}
 ${t.capability === 'files.clamav' && v.ready === true ? `<div class="line tool-controls"><input id="scan-path" aria-label="扫描路径" value="${esc(s.path ?? directory)}" placeholder="具体绝对路径"><button class="btn" id="scan-start" ${s.busy ? 'disabled' : ''}>扫描</button></div>` : ''}</section>`;
}
