# TernTTY · TernWeb 家族精密工作台设计规范

**场景假设**　运维人员在同名主机、生产与测试、SSH/WSL、本地终端、Docker、SFTP、MCP 请求之间往返。先核对目标，再执行，再确认结果。视觉取冷石墨、纸白、雾灰、连接青、晴昼蓝、告警琥珀、生产红。环境风险用紧凑文字标记，设备与文件保持列位稳定，终端优先保证可读性。

**首页品牌区**　搜索框上方保留一行 TernTTY 图标、字标与波浪丝带。图标 40px，字标 24px，仅此处使用品牌字号。容器宽度不超过 580px 时分别缩至 32px 和 20px。右侧 21 条曲线随剩余宽度伸缩，使用主题信息色和强调色，两端渐隐。丝带只作装饰，不承载连接状态，不接收点击，也不覆盖搜索框。入场时扫光一次，高对比或减动模式保持静态。设备列表与其他页面沿用工作台字阶。

### 共享语义层

所有下列名称加 --tw-，每行按顺序对应。主 UI 与独立插件窗复用纯函数，根节点维护 data-mode、color-scheme、.contrast 与 --scale；原 --bg/panel/text/muted/accent/ink/terminal/term-*、六主题 id 顺序、外部包结构和 validatePack 均冻结。新增样式挂 data-tw 根下独立表面，旧 .btn/.icon/input/select 不全局覆盖。mirror 只消费终端配置。避免固定主题色绕开用户选择。

|名称|lagoon|paper|
|---|---|---|
|bg-canvas / bg-shell|#0d0f12 同底|#f5f8fc 同底|
|bg-surface / bg-hover / bg-active / bg-input|#13161b #181c22 #1e232c #090b0e|#fff #eef2f8 #e3eaf4 #fff|
|selected-row / selected-row-hover / signal-track|#122423 #16302d #3f454e|#e5effb #d8e7f9 #bcc6d6|
|border-subtle / border-default / border-strong|白 6/11/18%|#0f172a 8/14/22%|
|border-control / border-focus / border-focus-soft|#5f697a #2eb897 同焦点 42%|#7c8aa0 #1859b0 同焦点 42%|
|ink-primary / ink-secondary / ink-tertiary / ink-muted|#edf0f5 #b4bccb #8d97a8 #646f82|#162033 #3a4961 #53647d #738298|
|accent / accent-hover / accent-text / accent-ink|#2eb897 #38c7a4 #3dd6b0 #07130f|#1859b0 #144b96 #1859b0 #fff|
|status-live / status-warn / status-danger / status-info|#34d399 #eab34c #f26b73 #60a5fa|#13714f #975400 #b72c43 #1d4ed8|

以上是家族起始值。其余主题以 pack.ui 为种子混色，再按实际背景逐对校准，包括 hover/selected/输入/弹层。显式 status-*-border，禁用无效 opacity 拼接。正文 ≥7，次级 ≥5.5，三级、可读状态及 CTA 字 ≥4.5，muted ≥3 仅禁用或纯装饰，焦点与必要控件边界对相邻面 ≥3。失败就调整前景明度，高对比强化边线与文字，不改包文件。

**尺寸**　UI 字号/行高/字重 16/22/600 标题，14/20/500–600 对象名，13/18/400–500 正文，12/16/400–500 控件，11/14/500 时间与元信息。mono、tabular-nums、translate=no 用于地址、路径、端口、RTT、时间及尺寸。保留终端自定义 10–28px、设备覆盖、预览和文档内容字号。间距基数 4，行内 4/8、组间 12/16。圆角 4 微按钮、6 控件、8 菜单与单层容器、12 弹窗，内层小于外层；全圆限状态点和进度。顶栏保留单层 42px 含 30px 标签，状态栏 26px，工具栏 36px，按钮输入选择器 30px，插件轨 34px，设备 56px，文件 30px，状态栏按钮可视 20px、命中至少 24px。只画一条 1px 分隔，2px focus-visible 不裁切。每个活动视图实心 CTA ≤1，终端可为 0。禁止光晕、眉标、装饰盒、嵌套卡片、每行药丸/实心、伪快捷键、跳动、全属性过渡、无限装饰脉冲、凭据外泄。所有操作覆盖 hover/active/disabled/busy/focus/error/empty，状态不能只靠颜色。

**专属签名 · SSH 链路行**　设备名 + 生产/测试文字，次行安全 host:port、6px 状态点与“连接中/在线/已断开/重试中”、等宽 RTT。workspace.js:102 已有 p.sample.latency，直接复用当前设备真实样本，禁额外探测。三柱宽 2、高 4/6/8、间隔 2、底对齐、数值槽 7ch。建议 ≤80ms 三柱、81–200 两柱、>200 一柱，作为视觉分档，非故障判据。无有效样本显示 —，不报 0；离线清旧值，local/WSL 不显示 SSH RTT。同设备多连接按活动 pane 匹配，无确定对应仅显示会话数。设备行、启动器、活动标签详情、#instruments、SFTP 目标头共享安全身份；窄窗先省 CPU 图与柱，保留目标、生产、断线和权限。使用可读 aria-label，指标变化不循环播报。

**终端硬门槛**　保留 terminalOptions、cursorAccent=background、minimumContrastRatio 4.5、ANSI16、blink 偏好、镜像和设备独立主题。光标/底 ≥3，选区文字 ≥4.5，选区与底目标 ≥1.5，逐主题测实际混色。xterm 父级不加 padding/border/transform，外 gutter 建议 8/4/4/8，分屏只用 1px gap，活动态仅改色。不得重建 Terminal、丢 scrollback、遮末行或改变鼠标坐标捕获。单窗无 pane-top，分屏头等高。根缩放 90/100/110/125/150%，DPR 1/1.5/2，窄 920×600、1024×768、中 1280×720、宽 1440×900，中文/英文、明暗与高对比。每轮 20 次切标签、横纵分屏、拖 dock、切主题与隐藏后恢复，逐帧查白闪/空帧 0；固定容器连续 10 秒采样，指标/焦点变动引起 cols/rows 漂移与 resize IPC 均 0，拖动每帧最多一次有效 fit，稳定后无重复同尺寸 IPC。镜像独占 PTY resize。只允许文件列表、日志、标签轨内部按需滚动，页面无横向溢出。Esc 只关最上层，Tab 困焦后回原触发器，终端搜索、IME、Alt+/、Ctrl+C、Shell Ctrl+K 不被全局劫持。

## 接入与验收

- S3 在主窗与独立插件窗的主题、系统模式和高对比度变更时调用 `applyWorkbench(pack, highContrast)`。它写入当前根节点并返回完整 CSS 属性表。只计算时调用 `workbenchTokens(pack, highContrast)`。极端底色即使使用纯黑或纯白仍无法达标时，仅调整派生表面，保持包和终端原色。
- S1、S2 从 `common.js` 取 `safeEndpoint(device)` 或 `safeEndpoint('ops@host:22')` 得到纯文本地址。空串表示拒绝显示。合法用户名仅在需要核对身份时由 `address(device)` 保留。拒绝含口令的输入须在解析前完成，不能将显示值用于连接或区分同名主机。错误进入通知前使用 `safeNotice(error, t('操作意外失败，请重试'))`，不得传入口令或令牌原文。插入 HTML 仍须使用 `esc()`。
- `linkStrip({ kind: 'ssh', state: 'online', latency: pane.sample?.latency, t })` 返回完整 HTML。状态取 `connecting / online / offline / retrying`，毫秒值必须为正数。非 SSH 传 `local / wsl`。调用方负责选择当前 pane、无歧义匹配与清除过期样本。
- 字阶变量依次为 `--tw-font-title/name/body/control/meta`，圆角为 `--tw-radius-sm/control/panel/dialog`。分隔用 `--tw-hairline`，输入边界用 `--tw-border-control`。单层警示用 `.tw-alert` 与可选 `data-tone="danger"`，在正文写明风险与下一步。
- 运行 `node --test tests/tw.test.mjs`。可设置 `TW_SHOTS` 为工作区外目录，在 Edge 中保存菜单、确认框、复制失败与高对比焦点的合成样例。
