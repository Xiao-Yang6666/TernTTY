import { contrast } from './extension-api.js';

const white = '#ffffff', black = '#000000';
function mix(a, b, weight) {
  return '#' + [1, 3, 5].map((i) => {
    const channel = (hex) => parseInt(hex.slice(i, i + 2), 16);
    return Math.round(channel(a) * (1 - weight) + channel(b) * weight)
      .toString(16).padStart(2, '0');
  }).join('');
}

// Search rounded sRGB values, checking the actual CSS output at each step.
function tune(seed, pole, surfaces, minimum) {
  const passes = (color) => surfaces.every((bg) => contrast(color, bg) >= minimum);
  if (passes(seed)) return seed;
  let low = 0, high = 1;
  for (let i = 0; i < 12; i++) {
    const mid = (low + high) / 2;
    if (passes(mix(seed, pole, mid))) high = mid;
    else low = mid;
  }
  return mix(seed, pole, high);
}

export function workbenchTokens({ id, mode, ui }, high = false) {
  const light = mode === 'light';
  const [ink, paper] = light ? [black, white] : [white, black];
  const family = id === 'tern.lagoon' || id === 'tern.paper';
  const accent = family ? (light ? '#1859b0' : '#2eb897') : ui.accent;
  const backgrounds = family
    ? light
      ? ['#f5f8fc', white, '#eef2f8', '#e3eaf4', white, '#e5effb', '#d8e7f9']
      : ['#0d0f12', '#13161b', '#181c22', '#1e232c', '#090b0e', '#122423', '#16302d']
    : [ui.bg, ui.panel, mix(ui.panel, ink, .04), mix(ui.panel, ink, .08),
       mix(ui.bg, paper, .25), mix(ui.panel, accent, .1), mix(ui.panel, accent, .16)];
  // Mid-tone imported surfaces may not support 7:1 even against pure white/black.
  const surfaces = backgrounds.map((bg) => tune(bg, paper, [ink], high ? 12 : 7));
  const tokens = {};
  const set = (key, value) => (tokens['--tw-' + key] = value);
  ['bg-canvas', 'bg-surface', 'bg-hover', 'bg-active', 'bg-input', 'selected-row',
    'selected-row-hover'].forEach((key, i) => set(key, surfaces[i]));
  set('bg-shell', surfaces[0]);
  const readable = (color, ratio) => tune(color, ink, surfaces, ratio);
  const text = family
    ? light ? ['#162033', '#3a4961', '#53647d', '#738298']
            : ['#edf0f5', '#b4bccb', '#8d97a8', '#646f82']
    : [ui.text, mix(ui.text, ui.muted, .6), ui.muted, mix(ui.muted, ui.panel, .3)];
  ['primary', 'secondary', 'tertiary', 'muted'].forEach((name, i) =>
    set('ink-' + name, readable(text[i], (high ? [11, 9, 7, 4.5] : [7, 5.5, 4.5, 3])[i])));
  const line = light ? '#0f172a' : white;
  ['subtle', 'default', 'strong'].forEach((name, i) => {
    const alpha = (light ? [8, 14, 22] : [6, 11, 18])[i] * (high ? 2 : 1);
    set('border-' + name, line + Math.round(alpha * 2.55).toString(16).padStart(2, '0'));
  });
  const control = family ? (light ? '#7c8aa0' : '#5f697a') : ui.muted;
  set('border-control', readable(control, high ? 5.5 : 3));
  set('signal-track', family ? (light ? '#bcc6d6' : '#3f454e') : mix(ui.panel, ink, .22));
  const focus = set('border-focus', readable(accent, high ? 7 : 3));
  set('border-focus-soft', focus + '6b');
  const fill = set('accent', readable(accent, high ? 7 : 4.5));
  const hover = family ? (light ? '#144b96' : '#38c7a4') : mix(fill, ink, .1);
  const over = set('accent-hover', readable(hover, high ? 7 : 4.5));
  set('accent-ink', tune(family && !light ? '#07130f' : paper, paper, [fill, over], high ? 7 : 4.5));
  set('accent-text', readable(family && !light ? '#3dd6b0' : accent, high ? 7 : 4.5));
  const status = light ? ['#13714f', '#975400', '#b72c43', '#1d4ed8']
                       : ['#34d399', '#eab34c', '#f26b73', '#60a5fa'];
  ['live', 'warn', 'danger', 'info'].forEach((name, i) => {
    const key = 'status-' + name;
    set(key, readable(status[i], high ? 7 : 4.5));
    set(key + '-border', readable(mix(status[i], surfaces[1], .28), high ? 5.5 : 3));
  });
  return tokens;
}

export function applyWorkbench(pack, high = false, root = globalThis.document?.documentElement) {
  const tokens = workbenchTokens(pack, high);
  if (root) {
    root.dataset.tw = '';
    root.dataset.mode = pack.mode;
    root.style.colorScheme = pack.mode;
    root.classList.toggle('contrast', !!high);
    for (const [name, value] of Object.entries(tokens)) root.style.setProperty(name, value);
  }
  return tokens;
}

const sensitive = /[^\s:@](?:%3a|:(?!\/\/))[^@\r\n]*(?:@|%40)|(?:password|passwd|passphrase|token|secret|密码|口令|令牌)["']?\s*[:=]\s*\S|bearer\s+\S|-----BEGIN [\w ]*PRIVATE KEY/i;
export function safeNotice(value, fallback = '操作意外失败，请重试') {
  const message = String(value?.message ?? value ?? '');
  // Don't scan arbitrary-length server output with credential patterns.
  if (message.length > 8192 || sensitive.test(message)) return fallback;
  return message;
}

// Presentation only. Never pass the result to SSH or use it as a device id.
export function safeEndpoint(value, port) {
  if (typeof value === 'string') {
    if (value.length > 1024 || sensitive.test(value)) return '';
    const match = /^(?:ssh:\/\/)?(?:[^:@\s/]+@)?(\[[\da-f:.%]+\]|[^:@\s/]+)(?::(\d+))?$/i.exec(value);
    if (!match) return '';
    return safeEndpoint({ host: match[1], port: match[2] ?? port });
  }
  if (!value || /[:@\s]|%3a/i.test(value.user ?? '')) return '';
  let { host } = value;
  if (typeof host !== 'string' || !host || sensitive.test(host) || /[\s@/\\<>"'?#]/.test(host)) return '';
  if (host.includes(':') && !host.startsWith('[')) {
    if (!/^[\da-f:.]+(?:%[\w.-]+)?$/i.test(host) || !host.match(/:.*:/)) return '';
    host = '[' + host + ']';
  }
  if (/[[\]]/.test(host) && !/^\[[\da-f:.]+(?:%[\w.-]+)?\]$/i.test(host)) return '';
  const number = value.port ?? port;
  if (number == null || number === '') return host;
  return /^\d+$/.test(number) && +number > 0 && +number <= 65535 ? host + ':' + number : '';
}

const escape = (value) => String(value).replace(/[&<>"']/g, (ch) => '&#' + ch.charCodeAt(0) + ';');
export function linkStrip({ state, latency, kind = 'ssh', t = (s) => s }) {
  if (kind !== 'ssh') return '';
  const online = state === 'online';
  const label = online ? '在线' : state === 'connecting' ? '连接中' :
    state === 'retrying' ? '重试中' : '已断开';
  const valid = online && Number.isFinite(latency) && latency > 0;
  const bars = !valid ? 0 : latency <= 80 ? 3 : latency <= 200 ? 2 : 1;
  const reading = valid ? Math.max(1, Math.round(latency)) + ' ms' : '—';
  return '<span class="tw-link-strip" role="img" aria-label="' +
    escape(t(label) + ' · ' + t('SSH 往返') + ' ' + reading) + '">' +
    '<span class="tw-link-state" data-online="' + online + '">' + escape(t(label)) + '</span>' +
    '<span class="tw-signal" aria-hidden="true" data-bars="' + bars + '"><i></i><i></i><i></i></span>' +
    '<span class="tw-mono" translate="no">' + reading + '</span></span>';
}
