import './tw.css';
import { safeEndpoint, safeNotice } from './tw.js';
export { applyWorkbench, safeEndpoint, safeNotice, linkStrip } from './tw.js';
import { t, locale } from './locale.js';
import {
  createElement,
  Sun,
  Moon,
  SunMoon,
  ArrowLeft,
  ArrowDown,
  Boxes,
  ChartColumn,
  PanelRightOpen,
  PanelBottomOpen,
  Maximize2,
  Minimize2,
  PanelsTopLeft,
  Minus,
  ExternalLink,
  Puzzle,
  ScanLine,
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
  Sun,
  Moon,
  SunMoon,
  ArrowLeft,
  ArrowDown,
  Boxes,
  ChartColumn,
  PanelRightOpen,
  PanelBottomOpen,
  Maximize2,
  Minimize2,
  PanelsTopLeft,
  Minus,
  ExternalLink,
  Puzzle,
  ScanLine,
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
export function shortcutTitle(title) {
  return title.replace(
    /Ctrl Shift ([A-Z])\b/g,
    (_, key) =>
      (app.platform === 'macos' ? '⌘' : 'Ctrl') +
      ' Shift ' +
      (app.prefs.shortcuts?.[key.toLowerCase()] || key).toUpperCase(),
  );
}
const display = (value) => safeNotice(value, t('操作意外失败，请重试'));
export const btn = (action, glyph, title, label = '', extra = '') =>
  `<button type="button" data-act="${action}" title="${esc(shortcutTitle(display(t(title))))}" aria-label="${esc(shortcutTitle(display(t(title))))}" class="${label ? 'btn' : 'icon'} ${extra}">${glyph ? icon(glyph) : ''}${t(label)}</button>`;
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
export const address = (dev) => {
  const endpoint = safeEndpoint(dev);
  return endpoint && dev.user ? dev.user + '@' + endpoint : endpoint;
};
export const access = { off: '未开放', read: '只读', write: '读写', all: '全部权限' };
export const uiAccess = { read: '只读', write: '读写', all: '全部' };
export const modes = { auto: '帮我审批', ask: '逐次确认', full: '完全信任' };
export const bytes = (n) =>
  n < 1024
    ? n + ' B'
    : n < 1048576
      ? (n / 1024).toFixed(1) + ' KB'
      : (n / 1048576).toFixed(1) + ' MB';
export const time = (n) => new Date(n * 1000).toLocaleString(locale(), { hour12: false });
export const notices = [];
let timer;
export function toast(text, failed = false) {
  const el = $('#toast');
  if (!el) return;
  const message = display(text);
  notices.unshift({ at: Date.now(), message: message.slice(0, 350), failed });
  if (notices.length > 50) notices.pop();
  el.textContent = message;
  el.hidden = false;
  el.classList.toggle('error', failed);
  clearTimeout(timer);
  timer = setTimeout(() => (el.hidden = true), failed ? 6500 : 2900);
}
export const fail = (err) => toast(err?.message || err, true);
const reportedRejections = new WeakSet();
let lastUnhandled = -Infinity;
window.addEventListener('unhandledrejection', (event) => {
  event.preventDefault();
  const reason = event.reason;
  if ((reason && typeof reason === 'object') || typeof reason === 'function') {
    if (reportedRejections.has(reason)) return;
    reportedRejections.add(reason);
  }
  const now = performance.now();
  if (now - lastUnhandled < 3000) return;
  lastUnhandled = now;
  fail(t('操作意外失败，请重试'));
});
export async function copyText(text, okMsg = '') {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    fail(t('无法访问剪贴板，请检查剪贴板权限'));
    return false;
  }
  if (okMsg) toast(t(okMsg));
  return true;
}
export const modal = $('#modal');
// Keep original listeners, values and focus when a prompt opens over a form.
const parents = [];
function clearPasswords(container) {
  for (const input of $$('input[type=password]', container)) input.value = '';
}
function discardParents() {
  for (const parent of parents.splice(0)) clearPasswords(parent.content);
}
function back(event) {
  if (!parents.length) return;
  event.preventDefault();
  event.stopPropagation();
  clearPasswords(modal);
  const parent = parents.pop();
  modal.className = parent.classes;
  modal.replaceChildren(parent.content);
  if (parent.focus?.isConnected) parent.focus.focus({ preventScroll: true });
}
modal?.addEventListener('cancel', back);
modal?.addEventListener('click', (event) => {
  if (event.target.closest('[data-act=cancel]')) back(event);
});
modal?.addEventListener('close', () => {
  if (modal.open) return;
  clearPasswords(modal);
  discardParents();
});
export function dialog(title, body, confirm, submit, wide = false) {
  // A submitting form handing off to the next wizard step is a replacement.
  if (modal.open && !$('form [type=submit]:disabled', modal)) {
    const parent = { classes: modal.className, focus: document.activeElement,
      content: document.createDocumentFragment() };
    parent.content.append(...modal.childNodes);
    parents.push(parent);
  } else {
    clearPasswords(modal);
    if (!modal.open) discardParents();
  }
  modal.className = wide ? 'wide' : '';
  modal.innerHTML = `<form><div class="heading"><h2>${esc(display(t(title)))}</h2>${btn('cancel', 'X', '关闭')}</div>
    <div class="formbody">${body}</div>
    <div class="actions">${btn('cancel', null, '取消', '取消')}<button class="btn primary" type="submit">${esc(t(confirm))}</button></div></form>`;
  $('form', modal).onsubmit = async (e) => {
    e.preventDefault();
    if (!e.currentTarget.isConnected || !modal.open) return;
    const submitButton = $('[type=submit]', e.currentTarget);
    if (submitButton.disabled) return;
    submitButton.disabled = true;
    try {
      const done = await submit(new FormData(e.target));
      if (done !== false && e.target.isConnected) modal.close();
    } catch (err) {
      if (!e.target.isConnected) return;
      let alert = $('.form-error', modal);
      if (!alert) {
        alert = document.createElement('p');
        alert.className = 'form-error danger break';
        $('.actions', modal).prepend(alert);
      }
      alert.textContent = display(err);
    } finally {
      submitButton.disabled = false;
    }
  };
  if (!modal.open) modal.showModal();
  ($('[autofocus]', modal) || $('[data-act=cancel]', modal))?.focus();
}
export function updateDock() {
  const dock = $('#dock'),
    desk = $('#desk');
  const open = ['files', 'tunnels', 'docker'].includes(app.drawer);
  const remote = app.page === 'term' && app.current?.active?.dev;
  if (!open) desk.classList.remove('floating', 'maximized');
  dock.hidden = !remote;
  const right = open && app.prefs.dockRight && !desk.matches('.floating, .maximized');
  desk.classList.toggle('dock-bottom', open && !right);
  desk.classList.toggle('right', !!right);
  desk.classList.toggle('docked', open);
  for (const b of $$('#dock [data-act]')) {
    if (['files', 'tunnels', 'docker'].includes(b.dataset.act))
      b.setAttribute('aria-pressed', String(app.drawer === b.dataset.act));
  }
  for (const b of $$('[data-dock-open]', dock)) b.hidden = !open;
  for (const [act, cls, off, on] of [
    ['float-dock', 'floating', '悬浮面板', '停靠面板'],
    ['max-dock', 'maximized', '最大化面板', '还原面板'],
  ]) {
    const b = $('[data-act=' + act + ']', dock);
    if (!b) continue;
    const pressed = desk.classList.contains(cls);
    b.setAttribute('aria-pressed', String(pressed));
    b.title = t(pressed ? on : off);
    b.setAttribute('aria-label', b.title);
    if (act === 'max-dock') b.innerHTML = icon(pressed ? 'Minimize2' : 'Maximize2');
  }
}
export function panel(title, body) {
  app.cancelPanel?.();
  app.cancelPanel = null;
  const el = $('#drawer');
  el.hidden = false;
  updateDock();
  el.innerHTML = `<div class="heading"><h2>${esc(title)}</h2>${btn('close-panel', 'X', '收起')}</div>${body}`;
}
export function closePanel() {
  app.cancelPanel?.();
  app.cancelPanel = null;
  app.drawer = '';
  updateDock();
  $('#drawer').hidden = true;
  $('#drawer').innerHTML = '';
}
export function field(title, name, value = '', hint = '', type = 'text', required = false) {
  if (name === 'user' && /[:@]|%3a/i.test(value)) value = '';
  return `<label>${esc(t(title))}<input type="${type}" name="${name}" value="${esc(value)}" placeholder="${esc(hint)}" autocomplete="off" ${required ? 'required' : ''}/></label>`;
}
export function segmented(name, selected, options) {
  return `<div class="segment">${Object.entries(options)
    .map(
      ([key, label]) =>
        `<label><input type="radio" name="${name}" value="${key}" ${selected === key ? 'checked' : ''}><span>${t(label)}</span></label>`,
    )
    .join('')}</div>`;
}
export const confirmAction = (title, detail, submit) =>
  dialog(title, `<p class="break">${esc(display(detail))}</p>`, '确认', submit);
export function run(action) {
  return Promise.resolve().then(action).catch(fail);
}
export function actionMenu(anchor, items) {
  const menu = document.createElement('div');
  const native = typeof menu.showPopover === 'function';
  menu.className = 'action-menu';
  menu.setAttribute('role', 'menu');
  if (native) menu.setAttribute('popover', 'auto');
  menu.innerHTML = items
    .filter(Boolean)
    .map(
      ([action, label, glyph, fn, disabled]) =>
        `<button role="menuitem" data-${action}="${esc(anchor.dataset.more || '')}" ${disabled ? 'disabled' : ''} class="${action === 'remove' ? 'danger' : ''}">${icon(glyph, 15)}${esc(t(label))}</button>`,
    )
    .join('');
  anchor.setAttribute('aria-expanded', 'true');
  document.body.append(menu);
  const stop = new AbortController();
  const cleanup = () => {
    anchor.setAttribute('aria-expanded', 'false');
    stop.abort();
    queueMicrotask(() => menu.remove());
  };
  const close = () => (native ? menu.hidePopover() : cleanup());
  menu.dismiss = close;
  if (native)
    menu.onbeforetoggle = (e) => {
      if (e.newState === 'closed') cleanup();
    };
  else
    document.addEventListener(
      'pointerdown',
      (e) => {
        if (!menu.contains(e.target)) close();
      },
      { signal: stop.signal, capture: true },
    );
  menu.addEventListener('focusout', (e) => {
    if (e.relatedTarget && !menu.contains(e.relatedTarget)) close();
  });
  const buttons = $$('button', menu);
  items.filter(Boolean).forEach(
    (item, i) =>
      (buttons[i].onclick = () => {
        close();
        if (anchor.isConnected) run(item[3]);
      }),
  );
  menu.onkeydown = (e) => {
    const choices = buttons.filter((b) => !b.disabled);
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      anchor.focus();
    }
    if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
      e.preventDefault();
      choices[
        (choices.indexOf(e.target) + (e.key === 'ArrowDown' ? 1 : -1) + choices.length) %
          choices.length
      ]?.focus();
    }
  };
  if (native) menu.showPopover();
  const box = anchor.getBoundingClientRect();
  menu.style.left =
    Math.max(8, Math.min(innerWidth - menu.offsetWidth - 8, box.right - menu.offsetWidth)) + 'px';
  menu.style.top =
    Math.max(
      8,
      box.bottom + menu.offsetHeight + 10 > innerHeight
        ? box.top - menu.offsetHeight - 4
        : box.bottom + 4,
    ) + 'px';
  window.addEventListener('resize', close, { signal: stop.signal });
  document.addEventListener(
    'scroll',
    (e) => {
      if (!menu.contains(e.target)) close();
    },
    { capture: true, signal: stop.signal },
  );
  buttons.find((b) => !b.disabled)?.focus({ preventScroll: true });
}
