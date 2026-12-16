import {
  createElement,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  FolderTree,
  House,
  Pencil,
  Trash2,
  FolderInput,
  ListFilter,
  Bell,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Clock3,
  Columns2,
  Command,
  Copy,
  CornerDownLeft,
  Download,
  Ellipsis,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderSync,
  Inbox,
  LayoutGrid,
  Link2,
  Cpu,
  MemoryStick,
  HardDrive,
  Network,
  ArrowRight,
  Monitor,
  History,
  Cable,
  CirclePlus,
  Square,
  Play,
  PlugZap,
  Plus,
  Power,
  RefreshCw,
  RotateCw,
  Rows2,
  Search,
  Server,
  Settings,
  Settings2,
  ShieldCheck,
  SquareTerminal,
  Star,
  Terminal,
  Upload,
  X,
} from 'lucide';
import { invoke } from '@tauri-apps/api/core';
export const $ = (query, parent = document) => parent.querySelector(query);
export const $$ = (query, parent = document) => [...parent.querySelectorAll(query)];
const icons = {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  FolderTree,
  House,
  Pencil,
  Trash2,
  FolderInput,
  ListFilter,
  Bell,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Clock3,
  Columns2,
  Command,
  Copy,
  CornerDownLeft,
  Download,
  Ellipsis,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderSync,
  Inbox,
  LayoutGrid,
  Link2,
  Cpu,
  MemoryStick,
  HardDrive,
  Network,
  ArrowRight,
  Monitor,
  History,
  Cable,
  CirclePlus,
  Square,
  Play,
  PlugZap,
  Plus,
  Power,
  RefreshCw,
  RotateCw,
  Rows2,
  Search,
  Server,
  Settings,
  Settings2,
  ShieldCheck,
  SquareTerminal,
  Star,
  Terminal,
  Upload,
  X,
};
export const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
  );
export const icon = (name, size = 16) =>
  createElement(icons[name], { width: size, height: size, 'stroke-width': 1.75 }).outerHTML;
export const btn = (action, glyph, title, label = '', extra = '') =>
  `<button type="button" data-act="${action}" title="${esc(title)}" aria-label="${esc(title)}" class="${label ? 'btn' : 'icon'} ${extra}">${glyph ? icon(glyph) : ''}${label}</button>`;
export const call = (op, data = {}) => invoke('control', { op, data });
export const app = {
  devices: [],
  prefs: {},
  tabs: [],
  current: null,
  queue: [],
  page: 'home',
  listMode: 'recent',
  security: 'connect',
  drawer: '',
  folders: [],
  groups: new Set(JSON.parse(localStorage.getItem('collapsed') || '[]')),
  starsOnly: false,
};
export const device = (id) => app.devices.find((dev) => dev.id === id);
export const address = (dev) =>
  (dev.user ? dev.user + '@' : '') + dev.host + (dev.port ? ':' + dev.port : '');
export const access = { off: '未开放', read: '只读', write: '读写', all: '全部' };
export const modes = { auto: '帮我审批', ask: '逐次确认', full: '完全访问' };
export const bytes = (n) =>
  n < 1024
    ? n + ' B'
    : n < 1048576
      ? (n / 1024).toFixed(1) + ' KB'
      : (n / 1048576).toFixed(1) + ' MB';
export const time = (n) => new Date(n * 1000).toLocaleString('zh-CN', { hour12: false });
let timer;
export function toast(text, failed = false) {
  const el = $('#toast');
  el.textContent = String(text);
  el.hidden = false;
  el.classList.toggle('error', failed);
  clearTimeout(timer);
  timer = setTimeout(() => (el.hidden = true), failed ? 6500 : 2900);
}
export const fail = (err) => toast(err?.message || err, true);
export const modal = $('#modal');
export function dialog(title, body, confirm, submit, wide = false) {
  modal.className = wide ? 'wide' : '';
  modal.innerHTML = `<form><div class="heading"><h2>${esc(title)}</h2>${btn('cancel', 'X', '关闭')}</div>
    <div class="formbody">${body}</div>
    <div class="actions">${btn('cancel', null, '取消', '取消')}<button class="btn primary" type="submit">${esc(confirm)}</button></div></form>`;
  $('form', modal).onsubmit = async (e) => {
    e.preventDefault();
    const submitButton = $('[type=submit]', modal);
    submitButton.disabled = true;
    try {
      await submit(new FormData(e.target));
      if (e.target.isConnected) modal.close();
    } catch (err) {
      if (!e.target.isConnected) return;
      let alert = $('.form-error', modal);
      if (!alert) {
        alert = document.createElement('p');
        alert.className = 'form-error danger break';
        $('.actions', modal).prepend(alert);
      }
      alert.textContent = String(err);
    } finally {
      submitButton.disabled = false;
    }
  };
  if (!modal.open) modal.showModal();
  $('[autofocus]', modal)?.focus();
}
export function panel(title, body) {
  app.cancelPanel?.();
  app.cancelPanel = null;
  const el = $('#drawer');
  el.hidden = false;
  el.innerHTML = `<div class="heading"><h2>${esc(title)}</h2>${btn('close-panel', 'X', '收起')}</div>${body}`;
}
export function closePanel() {
  app.cancelPanel?.();
  app.cancelPanel = null;
  app.drawer = '';
  $('#drawer').hidden = true;
  $('#drawer').innerHTML = '';
}
export function field(title, name, value = '', hint = '', type = 'text', required = false) {
  return `<label>${esc(title)}<input type="${type}" name="${name}" value="${esc(value)}" placeholder="${esc(hint)}" autocomplete="off" ${required ? 'required' : ''}/></label>`;
}
export function segmented(name, selected, options) {
  return `<div class="segment">${Object.entries(options)
    .map(
      ([key, label]) =>
        `<label><input type="radio" name="${name}" value="${key}" ${selected === key ? 'checked' : ''}><span>${label}</span></label>`,
    )
    .join('')}</div>`;
}
export const confirmAction = (title, detail, submit) =>
  dialog(title, `<p class="break">${esc(detail)}</p>`, '确认', submit);
export function run(action) {
  return Promise.resolve().then(action).catch(fail);
}
