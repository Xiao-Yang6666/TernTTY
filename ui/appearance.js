import { invoke } from '@tauri-apps/api/core';
import { $, $$, app, call, esc, icon, run, toast } from './common.js';
import { importPack, extensionsPage } from './extensions.js';
import { refreshTerminal, active } from './sessions.js';
import { contrast, validatePack, restorePacks, widgetText } from './extension-api.js';
import library from './themes.json';
import './appearance.css';

const themes = library.map((p) => validatePack(p, true));
const widgetsBuiltIn = [
  { api: 1, kind: 'widget', id: 'tern.clock', name: '本地时间', widget: 'local-clock' },
  { api: 1, kind: 'widget', id: 'tern.duration', name: '会话时长', widget: 'session-duration' },
];
const fonts = ['Cascadia Mono', 'Consolas', 'JetBrains Mono', 'Cascadia Code', 'Lucida Console'];
const cursors = { block: '方块', bar: '竖线', underline: '下划线' };
const prompts = { native: '系统默认', compact: '短路径', clock: '时间与路径' };
const ansiNames = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
];
export const defaults = {
  theme: themes[0].id,
  terminalTheme: 'match',
  font: 14,
  typeface: fonts[0],
  lineHeight: 1.17,
  cursor: 'block',
  blink: true,
  bold: false,
  prompt: 'native',
};
export const installed = () => app.prefs.packs || [];
const palettes = () => [...themes, ...installed().filter((item) => item.kind === 'theme')];
export const catalog = () => [
  ...widgetsBuiltIn,
  ...installed().filter((item) => item.kind === 'widget'),
];
const findTheme = (id) => palettes().find((p) => p.id === id);
const uiTheme = () => findTheme(app.prefs.theme) || themes[0];
const termTheme = () => findTheme(app.prefs.terminalTheme) || uiTheme();

export function loadAppearance() {
  const prefs = app.prefs;
  prefs.packs = restorePacks(prefs.packs);
  prefs.widgets = Array.isArray(prefs.widgets)
    ? prefs.widgets.filter((id) => catalog().some((p) => p.id === id)).slice(0, 3)
    : [];
  if (!findTheme(prefs.theme)) prefs.theme = defaults.theme;
  if (!findTheme(prefs.terminalTheme)) prefs.terminalTheme = 'match';
  if (!fonts.includes(prefs.typeface)) prefs.typeface = defaults.typeface;
  if (!Object.hasOwn(cursors, prefs.cursor)) prefs.cursor = defaults.cursor;
  if (!Object.hasOwn(prompts, prefs.prompt)) prefs.prompt = defaults.prompt;
  if (![1, 1.1, 1.17, 1.25, 1.35, 1.5].includes(prefs.lineHeight))
    prefs.lineHeight = defaults.lineHeight;
  if (!Number.isInteger(prefs.font) || prefs.font < 10 || prefs.font > 28)
    prefs.font = defaults.font;
  apply();
}
export function terminalOptions() {
  const { ansi, ...palette } = termTheme().terminal;
  ansiNames.forEach((name, i) => (palette[name] = ansi[i]));
  palette.cursorAccent = palette.background;
  const prefs = app.prefs;
  return {
    theme: palette,
    fontFamily: '"' + prefs.typeface + '",Consolas,"Microsoft YaHei UI",monospace',
    fontSize: prefs.font,
    lineHeight: prefs.lineHeight,
    fontWeight: prefs.bold ? 'bold' : 'normal',
    cursorStyle: prefs.cursor,
    cursorBlink: prefs.blink !== false,
    minimumContrastRatio: 4.5,
  };
}
let lastMode;
function apply() {
  const root = document.documentElement;
  const { mode, ui } = uiTheme();
  root.dataset.mode = mode;
  root.style.colorScheme = mode;
  for (const [key, value] of Object.entries(ui)) root.style.setProperty('--' + key, value);
  root.style.setProperty(
    '--ink',
    contrast(ui.accent, '#101319') > contrast(ui.accent, '#ffffff') ? '#101319' : '#fff',
  );
  root.style.setProperty('--terminal', termTheme().terminal.background);
  if (mode !== lastMode) {
    lastMode = mode;
    invoke('window_style', { light: mode === 'light' }).catch(() => {
      lastMode = null;
    });
  }
  refreshTerminal();
  renderWidgets();
}
let saving = Promise.resolve();
export function save(changes) {
  const previous = app.prefs;
  const next = { ...previous, ...changes };
  app.prefs = next;
  apply();
  saving = saving
    .catch(() => {})
    .then(() => call('prefs', next))
    .catch((e) => {
      if (app.prefs === next) {
        app.prefs = previous;
        apply();
        if ($('#appearance')) appearancePage();
        if ($('#extensions')) extensionsPage();
      }
      throw e;
    });
  return saving;
}
export function preview(pack, options = terminalOptions(), prompt = app.prefs.prompt) {
  const t = pack.terminal;
  const path =
    prompt === 'native'
      ? 'PS C:&#92;work&gt;'
      : prompt === 'compact'
        ? 'work ❯'
        : '10:42  C:&#92;work ❯';
  return `<div class="sample" style="background:${t.background};color:${t.foreground};font-family:${esc(options.fontFamily)};font-size:${options.fontSize}px;line-height:${options.lineHeight};font-weight:${options.fontWeight}">
    <div><b style="color:${t.ansi[6]}">${path}</b> git status</div>
    <div><span style="color:${t.ansi[2]}">main</span> <span style="color:${t.ansi[4]}">+12</span> <span style="color:${t.ansi[1]}">-3</span>  <span style="color:${t.ansi[3]}">README.md</span></div>
    <div><b style="color:${t.ansi[6]}">${path}</b> <i class="preview-${options.cursorStyle} ${options.cursorBlink ? 'pulse' : ''}" style="background:${t.cursor}"></i></div>
  </div>`;
}
function card(pack) {
  const { ui, terminal: t } = pack;
  return `<button class="swatch" data-theme="${pack.id}" aria-pressed="${pack.id === app.prefs.theme}" title="${esc(pack.name)}" style="background:${ui.panel};color:${ui.text}">
    <span class="theme-name">${esc(pack.name)}${icon('Check', 14)}</span>
    <div style="background:${t.background}"><code style="color:${t.cursor}">❯</code>
    ${[2, 4, 5, 3, 1].map((index) => `<i style="background:${t.ansi[index]}"></i>`).join('')}</div>
  </button>`;
}
function select(label, key, choices) {
  return `<label>${label}<select name="${key}">${Object.entries(choices)
    .map(
      ([value, name]) =>
        `<option value="${value}" ${String(app.prefs[key]) === value ? 'selected' : ''}>${esc(name)}</option>`,
    )
    .join('')}</select></label>`;
}
export function appearancePage() {
  const prefs = app.prefs;
  const list = palettes();
  $('#security-content').innerHTML = `<div id="appearance">
   <div class="line"><h3>主题包</h3><button class="push" id="import-theme">${icon('Upload', 14)}导入</button>
   <button id="export-theme">${icon('Download', 14)}导出配色</button><button id="reset-appearance">恢复默认</button></div>
   <div class="theme-grid">${list.map(card).join('')}</div>
   <div class="line terminal-heading"><h3>终端预览</h3><small class="push">更改自动保存</small></div>
   <div id="sample">${preview(termTheme())}</div>
   <div class="type-grid">
    ${select('终端配色', 'terminalTheme', { match: '跟随界面', ...Object.fromEntries(list.map((t) => [t.id, t.name])) })}
    ${select('等宽字体', 'typeface', Object.fromEntries(fonts.map((f) => [f, f])))}
    <label>字号<input type="number" min="10" max="28" name="font" value="${prefs.font}"></label>
    ${select('光标', 'cursor', cursors)}
    ${select('行距', 'lineHeight', { 1: '1.00 ×', 1.1: '1.10 ×', 1.17: '1.17 ×', 1.25: '1.25 ×', 1.35: '1.35 ×', 1.5: '1.50 ×' })}
    ${app.platform && app.platform !== 'windows' ? '' : select('PowerShell 提示符', 'prompt', prompts)}
   </div>
   <div class="line type-checks"><label class="check"><input name="blink" type="checkbox" ${prefs.blink !== false ? 'checked' : ''}>光标闪烁</label>
    <label class="check"><input name="bold" type="checkbox" ${prefs.bold ? 'checked' : ''}>加粗文字</label></div>
    <small>${app.platform && app.platform !== 'windows' ? '本地和远程终端沿用 Shell 提示符。' : '未安装的字体回退到 Consolas。提示符只在新建 PowerShell 时生效，SSH 和 WSL 沿用原有提示符。'}</small>
   </div>`;
  const box = $('#appearance');
  const repaint = () => {
    for (const el of $$('[data-theme]', box))
      el.setAttribute('aria-pressed', el.dataset.theme === app.prefs.theme);
    $('#sample', box).innerHTML = preview(termTheme());
  };
  for (const el of $$('[data-theme]', box))
    el.onclick = () =>
      run(async () => {
        const done = save({ theme: el.dataset.theme });
        repaint();
        await done;
      });
  box.onchange = (e) =>
    run(async () => {
      const { type, name, value, checked } = e.target;
      const option =
        type === 'checkbox'
          ? checked
          : name === 'font'
            ? Math.min(28, Math.max(10, Math.round(Number(value) || 14)))
            : name === 'lineHeight'
              ? Number(value)
              : value;
      if (name === 'font') e.target.value = option;
      const done = save({ [name]: option });
      repaint();
      await done;
    });
  $('#reset-appearance').onclick = () =>
    run(async () => {
      const done = save(defaults);
      appearancePage();
      await done;
    });
  $('#import-theme').onclick = () => run(() => importPack(true));
  $('#export-theme').onclick = () =>
    run(async () => {
      const chosen = uiTheme();
      const pack = {
        ...chosen,
        id: 'local.' + chosen.id.split('.')[1],
        terminal: termTheme().terminal,
      };
      if (await invoke('export_palette', { data: pack })) toast('已导出配色，不包含设备或个人设置');
    });
}
let timer;
export function renderWidgets() {
  clearInterval(timer);
  const slot = $('#widgets');
  if (!slot) return;
  const activeItems = catalog().filter((item) => app.prefs.widgets?.includes(item.id));
  slot.replaceChildren();
  slot.hidden = true;
  if (!activeItems.length) return;
  const pane = app.page === 'term' && active();
  const start = pane?.ready ? pane.startedAt : null;
  const draw = () => {
    const now = Date.now();
    slot.textContent = activeItems
      .map((p) => widgetText(p.widget, now, start))
      .filter(Boolean)
      .join('  ·  ');
    slot.hidden = !slot.textContent;
  };
  draw();
  timer = setInterval(draw, 1000);
}
