import { $, app, esc, icon } from './common.js';

const remote = [
  ['ls -la', '详细列出文件'],
  ['ls -lh', '显示易读的文件大小'],
  ['pwd', '当前目录'],
  ['cd ..', '返回上级目录'],
  ['cat ', '查看文本文件'],
  ['head -n 20 ', '查看开头 20 行'],
  ['tail -f ', '实时查看日志'],
  ['tail -n 100 ', '查看最后 100 行'],
  ['grep -n ', '搜索文本'],
  ['find . -name ', '按名称查找'],
  ['df -h', '磁盘空间'],
  ['du -sh ', '目录大小'],
  ['free -h', '内存占用'],
  ['uptime', '运行时间和负载'],
  ['uname -a', '系统信息'],
  ['whoami', '当前用户'],
  ['hostname', '主机名'],
  ['ps aux', '进程列表'],
  ['systemctl status ', '服务状态'],
  ['systemctl list-units', '服务列表'],
  ['journalctl -u ', '服务日志'],
  ['journalctl -f', '实时系统日志'],
  ['docker ps', '运行中的容器'],
  ['docker ps -a', '所有容器'],
  ['docker compose ps', 'Compose 服务'],
  ['docker logs --tail 200 ', '查看最近 200 行日志'],
  ['docker logs -f ', '查看容器日志'],
  ['docker images', '镜像列表'],
  ['docker stats', '容器资源占用'],
  ['git status', '工作区状态'],
  ['git log --oneline', '提交记录'],
  ['git diff', '查看改动'],
  ['git branch', '本地分支'],
  ['history', '命令历史'],
  ['clear', '清空终端'],
];
const local = [
  ['Get-ChildItem', '列出文件'],
  ['Get-Content ', '读取文件'],
  ['Get-Location', '当前目录'],
  ['Set-Location ', '切换目录'],
  ['Get-Process', '进程列表'],
  ['Get-Service', '服务状态'],
  ['Get-Date', '当前时间'],
  ['Get-History', '命令历史'],
  ['Get-Command ', '查找命令'],
  ['Get-Help ', '查看帮助'],
  ['Clear-Host', '清空终端'],
  ['Select-String ', '搜索文本'],
  ['git status', '工作区状态'],
  ['git log --oneline', '提交记录'],
  ['git diff', '查看改动'],
  ['ssh ', 'SSH 连接'],
  ['cd ..', '返回上级目录'],
];

export function attachCompletion(pane, send) {
  const { term, el } = pane;
  const templates =
    pane.resource || pane.dev || pane.wsl || (app.platform && app.platform !== 'windows')
      ? remote
      : local;
  const list = document.createElement('div');
  list.className = 'suggestions';
  list.hidden = true;
  list.setAttribute('aria-label', '命令补全');
  list.setAttribute('role', 'listbox');
  el.append(list);
  let choices = [],
    index = 0,
    prefix = '',
    shownLine = '',
    timer;
  const hide = () => {
    clearTimeout(timer);
    list.hidden = true;
    choices = [];
  };
  function currentLine() {
    const buffer = term.buffer.active;
    if (buffer.type !== 'normal' || buffer.viewportY !== buffer.baseY) return null;
    const line = buffer.getLine(buffer.baseY + buffer.cursorY);
    if (!line || line.isWrapped || line.translateToString(true, buffer.cursorX)) return null;
    return line.translateToString(false, 0, buffer.cursorX);
  }
  function show(manual = false) {
    hide();
    if (!pane.id || !el.clientWidth) return;
    const line = currentLine();
    if (line === null || /password|passphrase|口令|密码|verification code/i.test(line)) return;
    const match = line.match(/(?:^|[#$%>❯➜➤λ»❱])\s*([\w .-]*)$/u);
    if (!match) return;
    prefix = match[1];
    if (!manual && prefix.trim().length < 2) return;
    const custom =
      app.prefs[
        pane.resource || pane.dev || pane.wsl || (app.platform && app.platform !== 'windows')
          ? 'shell'
          : 'powershell'
      ] || [];
    const candidates = [
      ...custom.map((cmd) => [cmd, '常用']),
      ...templates.filter(([cmd]) => !custom.includes(cmd)),
    ];
    choices = candidates.filter(
      ([command]) =>
        command.toLowerCase().startsWith(prefix.toLowerCase()) && command.length > prefix.length,
    );
    if (!choices.length) return;
    shownLine = line;
    index = 0;
    list.hidden = false;
    const screen = $('.xterm-screen', el).getBoundingClientRect();
    const rect = el.getBoundingClientRect();
    const buffer = term.buffer.active;
    const scale = rect.width / el.offsetWidth;
    const x = (screen.x - rect.x + (buffer.cursorX * screen.width) / term.cols) / scale;
    const y = (screen.y - rect.y + (buffer.cursorY * screen.height) / term.rows) / scale;
    const below = y + screen.height / scale / term.rows + 5;
    list.innerHTML =
      '<div class="matches">' +
      choices
        .map(
          ([command, label], i) =>
            `<button role="option" type="button" data-suggestion="${i}">${icon('Terminal', 14)}<code translate="no">${esc(command)}</code><small>${label}</small></button>`,
        )
        .join('') +
      '</div><small>↑ ↓ 选择　Tab 补全　Esc 关闭</small>';
    const rows = $('.matches', list);
    const rowHeight = rows.firstElementChild.offsetHeight;
    const room = Math.max(y, el.clientHeight - below) - 6 - (list.offsetHeight - rows.offsetHeight);
    const count = Math.min(5, Math.floor(room / rowHeight));
    if (count < 1) return hide();
    rows.style.maxHeight = count * rowHeight + 'px';
    list.style.left = Math.max(4, Math.min(x, el.clientWidth - list.offsetWidth - 6)) + 'px';
    list.style.top =
      (el.clientHeight - below >= list.offsetHeight
        ? below
        : Math.max(2, y - list.offsetHeight - 4)) + 'px';
    highlight();
  }
  function highlight() {
    const rows = $('.matches', list);
    for (const [i, item] of [...rows.children].entries())
      item.setAttribute('aria-selected', i === index);
    const item = rows.children[index];
    const top = item.offsetTop;
    if (top < rows.scrollTop) rows.scrollTop = top;
    if (top + item.offsetHeight > rows.scrollTop + rows.clientHeight)
      rows.scrollTop = top + item.offsetHeight - rows.clientHeight;
  }
  function accept() {
    const line = currentLine();
    if (line === shownLine && choices[index]) send(choices[index][0].slice(prefix.length));
    hide();
    term.focus();
  }
  list.onpointerdown = (e) => {
    e.preventDefault();
    const option = e.target.closest('button');
    if (option) {
      index = Number(option.dataset.suggestion);
      accept();
    }
  };
  let pending = false;
  term.onData((data) => {
    hide();
    pending = app.prefs.completion !== false && /^[\w .\x7f-]$/.test(data);
  });
  term.onWriteParsed(() => {
    if (!pending) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      pending = false;
      if (el.contains(document.activeElement)) show();
    }, 65);
  });
  term.onResize(hide);
  term.onScroll(hide);
  term.textarea.addEventListener('blur', () => {
    pending = false;
    hide();
  });
  function onKey(e) {
    if (e.type !== 'keydown' || e.isComposing) return false;
    if (e.altKey && e.code === 'Slash') {
      pending = false;
      show(true);
      return true;
    }
    if (list.hidden || e.ctrlKey || e.altKey || e.shiftKey) return false;
    if (e.key === 'Tab') {
      accept();
      return true;
    }
    if (e.key === 'Escape') {
      hide();
      return true;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      index = (index + (e.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length;
      highlight();
      return true;
    }
    hide();
    return false;
  }
  return {
    onKey,
    hide,
    open() {
      term.focus();
      show(true);
    },
  };
}
