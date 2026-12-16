import { $, app, icon, esc, toast, bytes, confirmAction } from './common.js';
import './document.css';

let bundle, current;
export const documentBusy = () => !!(current?.busy || current?.dirty);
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
  if (current) {
    if (current.id === dev.id && current.path === path) return current.show();
    if (current.busy || current.dirty) {
      current.show();
      toast('请先保存或关闭当前文档');
      return;
    }
    current.destroy();
  }
  if (entry.size > 2097152 && !entry.link) throw Error('文件超过 2 MiB，请下载后打开');
  const box = document.createElement('section');
  const resume = document.createElement('button');
  box.id = 'document-window';
  resume.id = 'resume-document';
  resume.hidden = true;
  resume.title = dev.name + ' · ' + path;
  box.innerHTML = `<div class="line doc-heading">${icon('FileText', 18)}<strong>${esc(entry.name)}</strong><small class="doc-device">${esc(dev.name)} · ${esc(path)}</small>
    <button class="icon push" id="doc-find" title="查找与替换 Ctrl+F">${icon('Search')}</button>
    <button class="btn" id="doc-preview" hidden>预览</button>
    <button class="btn primary" id="doc-save" disabled title="保存至远端 Ctrl+S">保存</button>
    <button class="icon" id="doc-min" title="收起并保留草稿 Esc">${icon('Minus')}</button>
    <button class="icon" id="doc-max" title="切换全屏">${icon('Maximize2')}</button>
    <button class="icon" id="doc-close" title="关闭">${icon('X')}</button></div>
    <div id="doc-source"></div><article id="doc-render" hidden tabindex="0"></article>
    <div class="line doc-footer"><span id="doc-status">正在读取文件…</span><span id="doc-mode" class="push"></span><span id="doc-pos"></span></div>`;
  document.body.append(box, resume);
  const source = $('#doc-source'),
    preview = $('#doc-preview'),
    rendered = $('#doc-render'),
    status = $('#doc-status'),
    save = $('#doc-save'),
    pos = $('#doc-pos'),
    find = $('#doc-find');
  const doc = (current = {
    id: dev.id,
    path,
    box,
    resume,
    busy: true,
    dirty: false,
    show,
    destroy,
  });
  let editor, original, revision, ending, bom, savedDoc;
  function show() {
    box.hidden = false;
    resume.hidden = true;
    if (!rendered.hidden) rendered.focus();
    else editor?.focus();
  }
  function destroy() {
    editor?.destroy();
    box.remove();
    resume.remove();
    current = null;
  }
  function finish() {
    if (doc.busy && editor) return;
    if (doc.dirty)
      confirmAction('放弃未保存的修改？', entry.name + ' 的草稿将被丢弃。', () => destroy());
    else {
      destroy();
      if (app.page === 'term') app.current?.active?.term.focus();
    }
  }
  function message(text, err = false) {
    status.textContent = text;
    status.classList.toggle('danger', err);
  }
  function update() {
    save.disabled = entry.link || doc.busy || !doc.dirty;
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
    if (!box.hidden) show();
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
      revision = result.revision;
      savedDoc = snapshotDoc;
      doc.dirty = !editor.document().eq(savedDoc);
      message(doc.dirty ? '仍有未保存的修改' : '已保存到远端 · ' + bytes(result.size));
      refresh();
    } catch (e) {
      message(String(e), true);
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
    if (current !== doc) return;
    revision = data.revision;
    bom = data.content.startsWith('\uFEFF') ? '\uFEFF' : '';
    ending = data.content.match(/\r\n|\r|\n/)?.[0] || '\n';
    original = data.content.slice(bom.length).replace(/\r\n?/g, '\n');
    editor = api.create(source, entry.name, original, !!entry.link, (changed, line, col) => {
      pos.textContent = '行 ' + line + ' · 列 ' + col;
      if (!changed) return;
      doc.dirty = !editor.document().eq(savedDoc);
      if (!doc.busy) message(doc.dirty ? '● 未保存' : '未修改');
      update();
    });
    savedDoc = editor.document();
    doc.busy = false;
    update();
    $('#doc-mode').textContent =
      editor.label +
      ' · UTF-8' +
      (bom ? ' BOM' : '') +
      ' · ' +
      { '\n': 'LF', '\r\n': 'CRLF', '\r': 'CR' }[ending];
    message(entry.link ? '符号链接 · 只读' : bytes(data.size) + ' · Ctrl+S 保存到远端');
    preview.hidden = !editor.preview;
    preview.onclick = () => mode(rendered.hidden);
    find.disabled = false;
    find.onclick = () => {
      mode(false);
      editor.find();
    };
    mode(!!editor.preview);
  } catch (e) {
    if (current === doc) {
      destroy();
      throw e;
    }
  }
}
