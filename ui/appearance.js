import { invoke } from '@tauri-apps/api/core';
import { $, $$, app, applyWorkbench, call, esc, icon, run, toast } from './common.js';
import { importPack, extensionsPage } from './extensions.js';
import { refreshTerminal, active } from './sessions.js';
import { contrast, validatePack, restorePacks, widgetText } from './extension-api.js';
import library from './themes.json';
import { workbenchTokens } from './tw.js';
import './appearance.css';
import './settings.css';

const themes = library.map((p) => validatePack(p, true));
const widgetsBuiltIn = [
  { api: 1, kind: 'widget', id: 'tern.clock', name: '本地时间', widget: 'local-clock' },
  { api: 1, kind: 'widget', id: 'tern.duration', name: '会话时长', widget: 'session-duration' },
];
const fonts = [
  'Cascadia Mono',
  'Consolas',
  'JetBrains Mono',
  'Cascadia Code',
  'Fira Code',
  'Sarasa Mono SC',
  'SF Mono',
  'Menlo',
  'DejaVu Sans Mono',
  'Lucida Console',
];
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
  followSystem: false,
  lightTheme: 'tern.paper',
  darkTheme: 'tern.lagoon',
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
export const palettes = () => [...themes, ...installed().filter((item) => item.kind === 'theme')];
export const catalog = () => [
  ...widgetsBuiltIn,
  ...installed().filter((item) => item.kind === 'widget'),
];
const findTheme = (id) => palettes().find((p) => p.id === id);
const systemDark = matchMedia('(prefers-color-scheme: dark)');
const preferredMode = () => (systemDark.matches ? 'dark' : 'light');
export function uiTheme() {
  const prefs = app.prefs;
  if (!prefs.followSystem) return findTheme(prefs.theme) || themes[0];
  const mode = preferredMode(),
    key = mode + 'Theme';
  const pack = findTheme(prefs[key]);
  return pack?.mode === mode ? pack : findTheme(defaults[key]);
}
systemDark.addEventListener('change', () => {
  if (!app.prefs.followSystem) return;
  apply();
  if ($('#appearance')) paintAppearance();
});
const termTheme = () => findTheme(app.prefs.terminalTheme) || uiTheme();

export function loadAppearance() {
  const prefs = app.prefs;
  prefs.packs = restorePacks(prefs.packs);
  prefs.widgets = Array.isArray(prefs.widgets)
    ? prefs.widgets.filter((id) => catalog().some((p) => p.id === id)).slice(0, 3)
    : [];
  if (prefs.followSystem == null) prefs.followSystem = !!app.firstRun && !prefs.theme;
  if (!findTheme(prefs.theme)) prefs.theme = defaults.theme;
  for (const mode of ['light', 'dark']) {
    const key = mode + 'Theme';
    if (findTheme(prefs[key])?.mode !== mode)
      prefs[key] = findTheme(prefs.theme)?.mode === mode ? prefs.theme : defaults[key];
  }
  if (prefs.followSystem) prefs.theme = uiTheme().id;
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
export function terminalOptions(dev) {
  const { ansi, ...palette } = (findTheme(dev?.color_scheme) || termTheme()).terminal;
  ansiNames.forEach((name, i) => (palette[name] = ansi[i]));
  palette.cursorAccent = palette.background;
  const prefs = app.prefs;
  return {
    theme: palette,
    fontFamily:
      '"' + prefs.typeface + '",Consolas,Menlo,"DejaVu Sans Mono","Microsoft YaHei UI",monospace',
    fontSize: dev?.font_size || prefs.font,
    lineHeight: prefs.lineHeight,
    fontWeight: prefs.bold ? 'bold' : 'normal',
    cursorStyle: prefs.cursor,
    cursorBlink: prefs.blink !== false,
    minimumContrastRatio: 4.5,
  };
}
// Keep command inputs and the space around xterm in sync with the effective palette.
export function applyTerminalStyle(el, options) {
  const { theme, fontFamily, fontSize, lineHeight, fontWeight } = options;
  el.style.setProperty('--terminal', theme.background);
  el.style.setProperty('--term-fg', theme.foreground);
  el.style.setProperty('--term-cursor', theme.cursor);
  el.style.setProperty('--term-font', `${fontWeight} ${fontSize}px/${lineHeight} ${fontFamily}`);
}
let lastMode;
// plugin_context is a launch snapshot. Share only display preferences with live windows.
const displayChannel = globalThis.BroadcastChannel && new BroadcastChannel('tern-appearance');
function shareAppearance() {
  const pack = uiTheme();
  displayChannel?.postMessage({
    theme: themes.includes(pack) ? pack.id : pack,
    followSystem: !!app.prefs.followSystem,
    highContrast: !!app.prefs.highContrast,
    scale: app.prefs.scale,
  });
}
displayChannel?.addEventListener('message', ({ data }) => {
  if (data === 'ready') shareAppearance();
});

function apply() {
  const root = document.documentElement;
  const pack = uiTheme();
  const { mode, ui } = pack;
  for (const [key, value] of Object.entries(ui)) root.style.setProperty('--' + key, value);
  root.style.setProperty(
    '--ink',
    contrast(ui.accent, '#101319') > contrast(ui.accent, '#ffffff') ? '#101319' : '#fff',
  );
  applyWorkbench(pack, !!app.prefs.highContrast);
  shareAppearance();
  const scale = ([90, 100, 110, 125, 150].includes(app.prefs.scale) ? app.prefs.scale : 100) / 100;
  root.style.zoom = String(scale);
  root.style.setProperty('--scale', scale);
  applyTerminalStyle(root, terminalOptions());
  const nativeMode = app.prefs.followSystem ? 'system' : mode;
  if (nativeMode !== lastMode) {
    lastMode = nativeMode;
    invoke('window_style', { light: nativeMode === 'system' ? null : mode === 'light' }).catch(
      () => {
        lastMode = null;
      },
    );
  }
  refreshTerminal();
  renderWidgets();
}
let saving = Promise.resolve();
export function save(changes) {
  const previous = app.prefs;
  const next = { ...previous, ...changes };
  app.prefs = next;
  if (changes.theme && changes.followSystem === undefined) next.followSystem = false;
  if (changes.theme && !next.followSystem) {
    const pack = findTheme(changes.theme);
    if (pack) next[pack.mode + 'Theme'] = pack.id;
  }
  if (next.followSystem) next.theme = uiTheme().id;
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
    <div><b style="color:${t.ansi[6]}">${path}</b> <i class="preview-${options.cursorStyle}" style="background:${t.cursor}"></i></div>
  </div>`;
}
function chosen(pack) {
  return app.prefs.followSystem
    ? app.prefs[pack.mode + 'Theme'] === pack.id
    : uiTheme().id === pack.id;
}
function paintAppearance() {
  const box = $('#appearance');
  if (!box) return;
  for (const el of $$('[data-theme]', box))
    el.setAttribute('aria-pressed', chosen(findTheme(el.dataset.theme)));
  const active = uiTheme();
  for (const el of $$('[data-scheme]', box))
    el.setAttribute(
      'aria-pressed',
      el.dataset.scheme === (app.prefs.followSystem ? 'system' : active.mode),
    );
  $('#scheme-caption', box).textContent = app.prefs.followSystem
    ? '当前使用「' + active.name + '」，可分别选择一款浅色和深色主题。'
    : '当前使用「' + active.name + '」，终端可单独设置配色。';
  $('#sample', box).innerHTML = preview(termTheme());
  $('#match-terminal', box).hidden = app.prefs.terminalTheme === 'match';
}
function card(pack) {
  const { terminal: t } = pack;
  const colors = workbenchTokens(pack, app.prefs.highContrast);
  return `<button class="swatch" data-theme="${pack.id}" aria-pressed="${chosen(pack)}" title="${esc(pack.name)}" style="background:${colors['--tw-bg-surface']};color:${colors['--tw-ink-primary']}">
    <span class="theme-name"><span>${icon(pack.mode === 'dark' ? 'Moon' : 'Sun', 13)} ${esc(pack.name)}</span>${icon('Check', 14)}</span>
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
   <div class="scheme"><div class="line"><h3>外观模式</h3><div class="scheme-choices push" role="group" aria-label="外观模式">${[
     ['system', 'SunMoon', '跟随系统'],
     ['light', 'Sun', '浅色'],
     ['dark', 'Moon', '深色'],
   ]
     .map(
       ([mode, glyph, label]) =>
         `<button data-scheme="${mode}">${icon(glyph, 14)}${label}</button>`,
     )
     .join('')}</div></div><small id="scheme-caption"></small></div>
   <div class="line"><h3>主题配色</h3><button class="push" id="import-theme">${icon('Upload', 14)}导入</button>
   <button id="export-theme">${icon('Download', 14)}导出配色</button><button id="reset-appearance">恢复默认</button></div>
   <div class="theme-grid">${list.map(card).join('')}</div>
   <div class="line terminal-heading"><h3>终端预览</h3><button class="text" id="match-terminal">恢复跟随界面</button><small class="push">更改自动保存</small></div>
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
    <small>字体与配色实时应用到终端和命令输入框。设备单独设置的字号和配色优先。未安装的字体会回退到系统等宽字体。${app.platform && app.platform !== 'windows' ? '' : '提示符仅影响新建的 PowerShell。'}</small>
   </div>`;
  const box = $('#appearance');
  paintAppearance();
  $('#match-terminal').onclick = () => {
    const select = $('[name=terminalTheme]', box);
    select.value = 'match';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  };
  for (const el of $$('[data-scheme]', box))
    el.onclick = () =>
      run(async () => {
        const mode = el.dataset.scheme;
        const done = save(
          mode === 'system'
            ? { followSystem: true }
            : { followSystem: false, theme: app.prefs[mode + 'Theme'] },
        );
        paintAppearance();
        await done;
      });
  for (const el of $$('[data-theme]', box))
    el.onclick = () =>
      run(async () => {
        const pack = findTheme(el.dataset.theme);
        const done = save(
          app.prefs.followSystem ? { [pack.mode + 'Theme']: pack.id } : { theme: pack.id },
        );
        paintAppearance();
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
      paintAppearance();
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
