## TernTTY v0.6.5

- 状态栏提示稳定版更新，设置中支持手动检查和关闭自动检查。Windows 安装版可验证签名并确认重启。其他发行包支持验证后下载。
- 插件源码和 SDK 迁至 [TernTTY-Plugins](https://github.com/Xiao-Yang6666/TernTTY-Plugins)。已安装列表显示可更新版本，更新需重新授权。
- Docker 1.2.0 增加远端日志搜索、统计和上下文。使用 MCP 时需重新选择设备、勾选「开放 MCP」并刷新工具列表。

## TernTTY v0.6.4

- 首页隐藏插件栏，移除设备行的文件侧栏快捷入口。待审批请求改用居中对话框。
- SSH 底栏常驻，收起、悬浮、右侧停靠和查看审批时仍可切换工具。插件栏宽度缩至 34 像素，Docker 只在底栏显示。
- Windows 安装器沿用当前用户上次的安装目录。点击安装时自动关闭对应安装版，断开其中的 SSH 会话。升级前请先保存工作。其他目录的绿色版需要单独退出。

## TernTTY v0.6.3

- 文件、隧道和 Docker 默认停靠在终端底部，支持拖动调整大小、右侧停靠、悬浮移动与最大化。插件中心悬浮打开，关闭后回到终端。
- SFTP 内置文档编辑器，支持 Markdown 预览、YAML 等语法高亮、查找替换、收起草稿和保存前冲突检测。
- Docker 日志按级别着色，支持 ERR、WARN、INFO、DEBUG 快筛和关键词组合查询。容器详情默认折叠。
- 插件可在签名清单中声明只读 MCP 工具。Docker 1.1.0 提供容器列表和近期日志，需手动更新插件并按设备授权，沿用设备审批与审计。

## TernTTY v0.6.2

- 启用的功能插件集中在左侧窄栏，显示未读提醒。没有启用的功能插件时自动隐藏。
- Docker 容器在独立窗口打开，查看日志时仍能操作终端、文件和其他标签。同一设备重复点击会回到原窗口，不同设备可并排查看。
- 普通功能插件可从侧面板或右键菜单单独打开。社区插件可用清单字段 `presentation` 指定默认展示方式。
- 独立窗口绑定插件授权和目标。断开对应 SSH 会话、停用插件或更改授权时自动关闭。

## TernTTY v0.6.1

- 标签栏「＋」直接打开最近连接、本地终端、WSL 和新建 SSH 选择器。
- SFTP 默认按需打开，文件操作支持右键菜单，刷新期间防止误改缓存条目。
- 发现页隐藏已安装插件，授权、更新、停用和卸载集中到已安装页。
- 新增独立 Docker 容器插件，支持查看状态、筛选日志和人工确认启停。MCP 增加受限的 Docker 只读查询。
- Windows 未配置 Hello 时支持锁屏验证。切换到已打开的终端时也会撤销备份授权。

## TernTTY v0.6.0 · 首个公开版本

**一个工作区管理 SSH、SFTP 与隧道，每台设备独立决定智能体能做什么。**

- 设备分组、收藏、最近连接、复用标签、终端分屏和命令补全。
- SSH 登录后加载 SFTP 文件浏览器与 Linux 主机指标，支持快速添加本地隧道。
- 本机 MCP 服务支持 stdio 与 HTTP，按设备授权、逐次审批并记录操作。
- 六套内置主题，支持社区配色、状态栏组件和签名的 Rust/Wasm 插件。
- 加密备份、定时任务和冲突合并。设备密码、私钥内容和 MCP 令牌不随备份迁移。

### Downloads

| Platform | File |
| --- | --- |
| Windows x64 | `Windows-x64-Setup.exe` installer or `Windows-x64-Portable.zip` |
| macOS Apple silicon / Intel | `macOS-arm64.dmg` / `macOS-x86_64.dmg` |
| Ubuntu 22.04 desktop | `Linux-amd64.deb` |
| Developers | `plugin-sdk.zip` and `source.zip` |

请核对 `SHA256SUMS.txt`。Windows 未使用发行者证书签名，macOS 为临时签名且未公证。界面当前为简体中文。OneDrive 和 Google Drive 需要配置桌面 OAuth 客户端。跨平台打包通过不代表已在每个平台完成交互测试。

[使用指南](https://github.com/Xiao-Yang6666/TernTTY/blob/v0.6.0/docs/guide.md) · [English](https://github.com/Xiao-Yang6666/TernTTY/blob/v0.6.0/README.en.md) · [插件 SDK](https://github.com/Xiao-Yang6666/TernTTY/tree/v0.6.0/plugins)
