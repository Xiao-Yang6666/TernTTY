// Versioned data-only extensions. Never treat package values as code or CSS.
const UI = ['bg', 'panel', 'text', 'muted', 'accent'];
const TERM = ['background', 'foreground', 'cursor', 'selectionBackground'];
export const widgets = {
  'utc-clock': 'UTC 时钟',
  'local-clock': '本地时钟',
  'session-duration': '当前会话时长',
};
const common = ['api', 'kind', 'id', 'name'];
function check(ok, message) {
  if (!ok) throw new Error(message);
}
function shape(obj, keys) {
  check(
    obj &&
      typeof obj === 'object' &&
      !Array.isArray(obj) &&
      Object.keys(obj).length === keys.length &&
      keys.every((k) => Object.hasOwn(obj, k)),
    '扩展字段缺失或包含未支持的内容',
  );
}
function color(hex) {
  check(typeof hex === 'string' && /^#[0-9a-f]{6}$/i.test(hex), '颜色必须是六位十六进制值');
}
export function luminance(hex) {
  const channels = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}
export function contrast(a, b) {
  const x = luminance(a),
    y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
export function validatePack(pack, builtin = false) {
  check(pack?.api === 1, '只支持扩展格式 v1');
  check(['theme', 'widget'].includes(pack.kind), '只支持主题包和状态栏组件');
  check(
    typeof pack.id === 'string' && /^[a-z][a-z0-9-]{0,30}\.[a-z][a-z0-9-]{0,30}$/.test(pack.id),
    '扩展 ID 应为 author.name',
  );
  check(builtin || !pack.id.startsWith('tern.'), 'tern 命名空间保留给内置扩展');
  check(
    typeof pack.name === 'string' &&
      pack.name.trim() &&
      pack.name.length <= 32 &&
      !/[<>\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(pack.name),
    '扩展名应为 1 至 32 个可见字符',
  );
  const fields = [...common];
  if (Object.hasOwn(pack, 'version')) {
    check(
      typeof pack.version === 'string' &&
        /^(0|[1-9]\d{0,5})(\.(0|[1-9]\d{0,5})){2}$/.test(pack.version),
      '扩展版本号无效',
    );
    fields.push('version');
  }
  if (pack.kind === 'widget') {
    shape(pack, [...fields, 'widget']);
    check(
      typeof pack.widget === 'string' && Object.hasOwn(widgets, pack.widget),
      '该状态栏组件尚未支持',
    );
  } else {
    shape(pack, [...fields, 'mode', 'ui', 'terminal']);
    check(['dark', 'light'].includes(pack.mode), '缺少明暗模式');
    const { ui, terminal: t } = pack;
    shape(ui, UI);
    shape(t, [...TERM, 'ansi']);
    Object.values(ui).forEach(color);
    TERM.forEach((k) => color(t[k]));
    check(Array.isArray(t.ansi) && t.ansi.length === 16, '需要 16 个 ANSI 颜色');
    t.ansi.forEach(color);
    for (const bg of [ui.bg, ui.panel]) {
      check(luminance(bg) > 0.45 === (pack.mode === 'light'), '界面底色与明暗模式不符');
      check(
        contrast(bg, ui.text) >= 4.5 && contrast(bg, ui.muted) >= 3 && contrast(bg, ui.accent) >= 3,
        '界面文字或强调色对比度不足',
      );
    }
    check(
      contrast(t.background, t.foreground) >= 4.5 && contrast(t.background, t.cursor) >= 3,
      '终端文字或光标对比度不足',
    );
  }
  return pack;
}
export function parsePack(text) {
  check(
    typeof text === 'string' && new TextEncoder().encode(text).length <= 32768,
    '扩展文件不能超过 32 KB',
  );
  let data;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw Error('无法解析 JSON 扩展文件');
  }
  return validatePack(data);
}
export function restorePacks(packs) {
  const accepted = new Map();
  if (Array.isArray(packs))
    for (const item of packs.slice(0, 32)) {
      try {
        const pack = validatePack(item);
        accepted.set(pack.id, pack);
      } catch {
        /* Ignore obsolete packages without losing the rest of the user's settings. */
      }
    }
  return [...accepted.values()];
}
export function widgetText(kind, now, startedAt) {
  if (kind === 'session-duration') {
    if (!startedAt) return '';
    const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
    return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
      .map((v) => String(v).padStart(2, '0'))
      .join(':');
  }
  const date = new Date(now);
  if (kind === 'utc-clock') return 'UTC ' + date.toISOString().slice(11, 16);
  if (kind === 'local-clock') return date.toTimeString().slice(0, 5);
  return '';
}
