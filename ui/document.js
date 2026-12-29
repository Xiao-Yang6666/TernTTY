import { $, app, icon, esc, safeEndpoint, safeNotice, toast, bytes, confirmAction } from './common.js';
import './document.css';

let bundle, current;
const documents = new Set();
export const documentBusy = () => [...documents].some((d) => d.busy || d.dirty);
export function showPending() {
  [...documents].find((d) => d.dirty || d.busy)?.show();
}
function loadEditor() {
  if (!bundle)
    bundle = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'editor.js';
      script.onload = () => resolve(window.TernEditor);
      script.onerror = () => {
        bundle = null;
        reject(Error('无法加载本地编辑器'));
      };
      document.head.append(script);
    });
  return bundle;
}
export function minimizeDocument() {
  if (!current) return;
  current.box.hidden = true;
  current.resume.hidden = false;
  if (app.page === 'term') app.current?.active?.term.focus();
}
export async function openDocument({ dev, path, entry, read, write, refresh }) {
  const found = [...documents].find((d) => d.id === dev.id && d.path === path);
  if (found) return found.show();
  if (documents.size >= 10) throw Error('最多打开 10 个文档，请先关闭部分标签');
  if (entry.size > 2097152 && !entry.link) throw Error('文件超过 2 MiB，请下载后打开');
  const box = document.createElement('section');
  const resume = document.createElement('button');
  box.id = 'document-window';
  resume.id = 'resume-document';
  resume.hidden = true;
  const endpoint = safeEndpoint(dev) || 'SSH';
  resume.title = endpoint + ' · ' + path;
  box.innerHTML = `<div class="line doc-heading">${icon('FileText', 18)}<strong>${esc(entry.name)}</strong><small class="doc-device tw-mono" translate="no">${esc(endpoint)} · ${esc(path)}</small>
    <button class="icon push" id="doc-find" title="查找与替换 Ctrl+F">${icon('Search')}</button>
    <button class="btn" id="doc-preview" hidden>预览</button>
    <button class="btn primary" id="doc-save" disabled title="保存至远端 Ctrl+S">保存</button>
    <button class="icon" id="doc-min" title="收起并保留草稿 Esc">${icon('Minus')}</button>
    <button class="icon" id="doc-max" title="切换全屏">${icon('Maximize2')}</button>
    <button class="icon" id="doc-close" title="关闭">${icon('X')}</button></div>
    <div class="doc-tabs"></div><div class="doc-diff" translate="no" hidden></div>
    <div id="doc-source"></div><article id="doc-render" hidden tabindex="0"></article>
    <div class="line doc-footer"><span id="doc-status" role="status">正在读取文件…</span><span id="doc-mode" class="push"></span><span id="doc-pos"></span></div>`;
  current?.box.remove();
  current?.resume.remove();
  document.body.append(box, resume);
  const source = $('#doc-source'),
    preview = $('#doc-preview'),
    rendered = $('#doc-render'),
    status = $('#doc-status'),
    save = $('#doc-save'),
    pos = $('#doc-pos'),
    find = $('#doc-find');
  const doc = (current = {
    name: entry.name,
    device: endpoint,
    id: dev.id,
    path,
    box,
    resume,
    busy: true,
    dirty: false,
    show,
    destroy,
  });
  documents.add(doc);
  const diff = $('.doc-diff', box);
  function tabs() {
    const bar = $('.doc-tabs', box);
    bar.hidden = documents.size < 2;
    bar.replaceChildren();
    for (const d of documents) {
      const b = document.createElement('button');
      b.textContent = (d.dirty ? '● ' : '') + d.name;
      b.title = d.device + ' · ' + d.path;
      b.setAttribute('aria-pressed', String(d === doc));
      b.onclick = d.show;
      bar.append(b);
    }
    $('.doc-tabs [aria-pressed=true]', box)?.scrollIntoView({
      block: 'nearest',
      inline: 'nearest',
    });
  }
  doc.tabs = tabs;
  let editor, original, revision, ending, bom, savedDoc;
  function show() {
    if (!documents.has(doc)) return;
    if (current !== doc) {
      current?.box.remove();
      current?.resume.remove();
      current = doc;
      document.body.append(box, resume);
    }
    box.hidden = false;
    tabs();
    resume.hidden = true;
    if (!rendered.hidden) rendered.focus();
    else editor?.focus();
  }
  function destroy() {
    editor?.destroy();
    box.remove();
    resume.remove();
    documents.delete(doc);
    window.dispatchEvent(new Event('work-change'));
    if (current === doc) {
      current = null;
      [...documents].at(-1)?.show();
    } else current?.tabs();
  }
  function finish() {
    if (doc.busy && editor) return;
    if (doc.dirty)
      confirmAction('放弃未保存的修改？', entry.name + ' 的草稿将被丢弃。', () => destroy());
    else {
      destroy();
      if (!current && app.page === 'term') app.current?.active?.term.focus();
    }
  }
  function message(text, err = false) {
    status.textContent = text;
    status.classList.toggle('danger', err);
  }
  function update() {
    window.dispatchEvent(new Event('work-change'));
    box.dataset.dirty = String(doc.dirty);
    save.disabled = entry.readonly || entry.link || doc.busy || !doc.dirty;
    current?.tabs();
    resume.textContent = (doc.dirty ? '● ' : '') + entry.name;
  }
  function mode(viewing) {
    if (viewing) {
      if (editor.read().length > 524288) return message('文档超过预览上限，可继续源码编辑', true);
      rendered.innerHTML = editor.preview();
    }
    source.hidden = viewing;
    rendered.hidden = !viewing;
    preview.textContent = viewing ? '编辑' : '预览';
    if (!box.hidden && current === doc) show();
  }
  async function persist() {
    if (save.disabled) return;
    const snapshotDoc = editor.document();
    const snapshot = editor.read(),
      content = bom + snapshot.replace(/\n/g, ending);
    if (new TextEncoder().encode(content).length > 2097152)
      return message('内容超过 2 MiB，未保存', true);
    doc.busy = true;
    update();
    message('正在保存并校验远端版本…');
    try {
      const result = await write(content, revision);
      doc.conflict = false;
      diff.hidden = true;
      diff.replaceChildren();
      revision = result.revision;
      savedDoc = snapshotDoc;
      doc.dirty = !editor.document().eq(savedDoc);
      message(doc.dirty ? '仍有未保存的修改' : '已保存到远端 · ' + bytes(result.size));
      refresh();
    } catch (e) {
      message(safeNotice(e, '保存失败，未覆盖远端文件'), true);
      if (String(e).includes('远端内容已更改')) {
        doc.conflict = true;
        try {
          const remote = await read();
          const local = editor.read().split('\n'),
            other = remote.content
              .replace(/^\uFEFF/, '')
              .replace(/\r\n?/g, '\n')
              .split('\n');
          const rows = [];
          const visible = (s) => esc((s ?? '').slice(0, 500));
          let count = 0;
          for (let i = 0; i < Math.max(local.length, other.length); i++) {
            if (local[i] === other[i]) continue;
            if (++count <= 300)
              rows.push(
                '<div><small>' +
                  (i + 1) +
                  '</small><code>' +
                  visible(local[i]) +
                  '</code><code>' +
                  visible(other[i]) +
                  '</code></div>',
              );
          }
          diff.innerHTML = `<div class="line"><strong>按行对比 · ${count} 处变化${count > 300 ? '，仅显示前 300 处' : ''}</strong><button class="text push">收起</button></div><div><span></span><b>本地草稿</b><b>远程最新</b></div>${rows.join('')}`;
          $('button', diff).onclick = () => {
            diff.hidden = true;
          };
          diff.hidden = false;
        } catch (error) {
          message('未覆盖，读取最新版本失败 · ' + safeNotice(error), true);
        }
      }
    } finally {
      doc.busy = false;
      update();
    }
  }
  resume.onclick = show;
  $('#doc-min').onclick = minimizeDocument;
  $('#doc-max').onclick = () => box.classList.toggle('full');
  $('#doc-close').onclick = finish;
  save.onclick = persist;
  find.disabled = true;
  box.onkeydown = (e) => {
    if (e.key === 'Escape' && !$('.cm-panels', box) && !$('.cm-tooltip', box)) {
      e.preventDefault();
      minimizeDocument();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void persist();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      find.click();
    }
  };
  update();
  try {
    const [api, data] = await Promise.all([loadEditor(), read()]);
    if (!documents.has(doc)) return;
    if (data.readonly) entry.readonly = true;
    revision = data.revision;
    bom = data.content.startsWith('\uFEFF') ? '\uFEFF' : '';
    ending = data.content.match(/\r\n|\r|\n/)?.[0] || '\n';
    original = data.content.slice(bom.length).replace(/\r\n?/g, '\n');
    editor = api.create(
      source,
      entry.name,
      original,
      !!(entry.readonly || entry.link),
      (changed, line, col) => {
        pos.textContent = '行 ' + line + ' · 列 ' + col;
        if (!changed) return;
        doc.dirty = !editor.document().eq(savedDoc);
        if (!doc.busy && !doc.conflict) message(doc.dirty ? '● 未保存' : '未修改');
        update();
      },
    );
    savedDoc = editor.document();
    doc.busy = false;
    update();
    $('#doc-mode', box).textContent =
      editor.label +
      ' · UTF-8' +
      (bom ? ' BOM' : '') +
      ' · ' +
      { '\n': 'LF', '\r\n': 'CRLF', '\r': 'CR' }[ending];
    message(
      entry.readonly
        ? '容器文件 · 只读'
        : entry.link
          ? '符号链接 · 只读'
          : bytes(data.size) + ' · Ctrl+S 保存到远端',
    );
    preview.hidden = !editor.preview;
    preview.onclick = () => mode(rendered.hidden);
    find.disabled = false;
    find.onclick = () => {
      mode(false);
      editor.find();
    };
    mode(!!editor.preview);
  } catch (e) {
    if (documents.has(doc)) {
      destroy();
      throw e;
    }
  }
}
