import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import './mirror.css';

// This view has no native IPC permissions. The main pane owns the session.
const channel = new BroadcastChannel('terminal-' + window.terminalView);
const status = document.querySelector('footer'),
  host = document.querySelector('#terminal');
let term,
  fit,
  active = false,
  typing = false;
const send = (data) => channel.postMessage(data);
let lastSize;
function resize() {
  if (!active) return;
  fit.fit();
  const size = term.cols + 'x' + term.rows;
  if (size === lastSize) return;
  lastSize = size;
  send({ cols: term.cols, rows: term.rows });
}
function paint(theme) {
  document.body.style.backgroundColor = theme.background;
  document.body.style.color = theme.foreground;
}
channel.onmessage = ({ data }) => {
  if (data.init) {
    if (term) return;
    term = new Terminal({ ...data.init, scrollback: 8000 });
    fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    paint(data.init.theme);
    term.write(data.screen);
    active = true;
    // Only forward keyboard input. Terminal replies originate in the owner.
    term.onData((input) => {
      if (active && typing) send({ input });
    });
    status.textContent = data.title + ' · 关闭此窗口可返回原标签';
    resize();
    term.focus();
  } else if (data.appearance && active) {
    term.options = data.appearance;
    paint(data.appearance.theme);
    resize();
  } else if (data.output && active) term.write(data.output);
  else if (data.end) {
    active = false;
    if (term) term.options.disableStdin = true;
    status.textContent = '会话已断开，请返回主窗口';
  }
};
for (const event of ['keydown', 'keypress', 'input', 'compositionend']) {
  host.addEventListener(
    event,
    (e) => {
      if (e.isTrusted) {
        typing = true;
        setTimeout(() => (typing = false), 0);
      }
    },
    true,
  );
}
host.addEventListener(
  'paste',
  (e) => {
    e.preventDefault();
    e.stopImmediatePropagation();
    const paste = e.clipboardData?.getData('text/plain');
    if (active && paste) send({ paste });
  },
  true,
);
new ResizeObserver(resize).observe(host);
window.addEventListener('pagehide', () => {
  send({ leave: true });
  channel.close();
});
send({ ready: true });
