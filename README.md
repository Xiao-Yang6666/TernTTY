<div align="center">
  <img src="icons/terntty.png" width="100" alt="TernTTY">
  <h1>TernTTY</h1>
  <p><strong>SSH for you. Per-device permissions for your AI agents.</strong></p>
  <p>
    <a href="https://github.com/Xiao-Yang6666/TernTTY/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/Xiao-Yang6666/TernTTY?style=flat-square&color=37b898&label=download"></a>
    <a href="https://github.com/Xiao-Yang6666/TernTTY/actions/workflows/release.yml"><img alt="Desktop build" src="https://img.shields.io/github/actions/workflow/status/Xiao-Yang6666/TernTTY/release.yml?style=flat-square&label=desktop"></a>
    <a href="LICENSE"><img alt="MITNC-1.0" src="https://img.shields.io/badge/license-MITNC--1.0-7e8cda?style=flat-square"></a>
    <img alt="Rust and Tauri" src="https://img.shields.io/badge/Rust-Tauri_2-303743?style=flat-square&logo=rust">
  </p>
  <p>简体中文 · <a href="README.en.md">English</a></p>
  <p><a href="https://github.com/Xiao-Yang6666/TernTTY/releases/latest">下载安装</a>　·　<a href="docs/guide.md">使用指南</a>　·　<a href="https://github.com/Xiao-Yang6666/TernTTY-Plugins/blob/main/plugins/README.md">插件 SDK</a>　·　<a href="CONTRIBUTING.md">参与贡献</a></p>
</div>

**燕鸥终端**把 SSH、SFTP、隧道和 Linux 主机指标放在同一个工作区。连接设备后，你可以一边查看终端输出，一边打开远程文件。智能体通过本机 MCP 服务访问你明确开放的设备，每台机器都能单独设置权限。

![在一个工作区查看 SSH 终端、CPU、内存、磁盘和 SFTP 文件](docs/images/workspace.png)

<sub>截图由真实前端配合示例数据渲染。主机、命令输出和监控读数均为模拟数据。</sub>

## 先连接一台机器

| 平台 | [前往 Releases 下载](https://github.com/Xiao-Yang6666/TernTTY/releases/latest) | 运行条件 |
| --- | --- | --- |
| Windows x64 | `Setup.exe` 安装版或 `Portable.zip` 绿色版 | OpenSSH、WebView2，支持 PowerShell 和 WSL |
| macOS | `arm64.dmg` 适用于 Apple 芯片，`x86_64.dmg` 适用于 Intel | 将应用拖入 Applications，首版未公证 |
| Linux x64 | `amd64.deb` | 面向 Ubuntu 22.04 图形桌面，需 Secret Service 和 polkit |

1. 打开 **新建 SSH**，手动填写主机、用户名和登录方式，或勾选需要导入的 SSH 别名。
2. 连接前核对主机指纹。登录后顶部显示 Linux 主机指标，点击「文件」按需加载 SFTP。点击标签栏「＋」可选最近连接、本地终端或 WSL。
3. 再次点选同一台设备会回到现有会话。用 `Ctrl + Shift + D` 左右分屏，或点设备旁的加号新开标签。

<details>
<summary><strong>查看首页 · 设备分组、收藏和最近连接</strong></summary>

![最近连接和常用入口](docs/images/home.png)

</details>

## 日常工作区

- 按 **Ctrl + Shift + P** 搜索命令或命名工作空间。标签右键可以固定、复制或在独立窗口操作当前终端。
- 文件面板选择 **双栏**，左侧为远程、右侧为本机，文件和文件夹可双向拖动。目录切换后按回车确认，传输中心可单独重试失败任务。
- Docker 面板支持 Compose 分组、日志跟随、正则搜索、左右对比和导出筛选结果。桌面端的容器启停仍需要设备写权限和手动确认。
- Windows 安装时可分别选择桌面快捷方式和登录自启。MCP 自启在应用内独立设置。备份恢复工作空间后由你手动连接。

<details>
<summary><strong>双栏文件与容器日志</strong></summary>

![双栏 SFTP 文件管理](docs/images/dual.png)
![Docker 容器与日志](docs/images/docker.png)

</details>

## 给智能体一台只读服务器

例如，你想让智能体查磁盘空间，同时保留生产环境的变更审批。

1. 点击设备行的盾牌，把权限设为 **只读**，审批模式选 **逐次确认**。
2. 在 **设置 → MCP 接入** 启用服务，将 stdio 或 HTTP 配置复制到你的 MCP 客户端。配置中含本机令牌，请勿公开。
3. 让智能体运行 `df -h`。核对目标主机和命令后点 **批准一次**。超时请求会被拒绝。

![在 SSH 会话旁查看一条待审批的 MCP 请求](docs/images/approval.png)

| 设备权限 | 智能体可请求的操作 |
| --- | --- |
| 未开放（默认） | 设备不会出现在智能体可见列表中 |
| 只读 | 允许清单内的查询、指定根目录内的列表和读取 |
| 读写 | 增加创建目录和写入文本文件 |
| 全部 | 增加内置模板支持的服务管理操作 |

审批模式与设备权限分开设置。即使智能体客户端开启完全访问，TernTTY 仍会检查设备权限、命令模板和文件路径，**覆盖文件与服务变更始终需要逐次确认**。这些限制只作用于经过 TernTTY 的 MCP 请求。手动终端使用远端 SSH 账号本身的权限。

## 换电脑时，保留工作习惯

- **加密备份**　通过系统身份验证后，可手动或定时保存到本地、WebDAV、OneDrive、Google Drive、GitHub 和 Gitee。云盘登录需要配置桌面 OAuth 应用。公开仓库需再次确认，定时任务只写入私有仓库。
- **增量恢复**　两边新增的设备都会保留，冲突时才需要选择。备份包含设备配置、分组、偏好、常用命令、工作空间、目录收藏、容器星标和插件清单。登录密码、私钥内容与 MCP 令牌留在原机。
- **工作区**　文件、隧道与 Docker 入口常驻 SSH 终端下方，面板可移至右侧、悬浮或最大化。直接编辑 YAML 等远程文本，预览 Markdown，按级别和关键词筛选容器日志。
- **版本更新**　状态栏提示新版本，在「设置 → 通用」检查并下载。Windows 安装版支持确认后重启升级。插件中心列出当前版本、可升级版本和更新按钮。
- **发行与恢复**　Windows 安装版和绿色版都使用签名的 `Portable.zip` 原地替换，完成后重启应用。Linux 与 macOS 用户手动安装经过 SHA-256 校验的发行包。离线恢复前请完全退出应用，保留当前数据库及其 sidecar 文件的整套副本，并在隔离目录校验快照，恢复时不要把新主库和旧 WAL 混用。凭据仍依赖原系统账户，本机安全快照不能当作跨机备份。
- **主题与插件**　六套内置配色，按需安装 Docker 容器、日志检测、ClamAV 文件检查和会话概览。插件中心悬浮打开。Docker 1.2.1 支持容器终端、文件管理及日志分析。按设备开放 MCP 工具，默认关闭。文件覆盖、服务启停与重启必须审批。恢复备份时只读取插件清单，安装和授权由你确认。

MCP 模板仅开放固定查询和受限文件路径。审批票据默认 90 秒，可在 30 至 300 秒内设置，待审批队列最多保留 24 条。设备可见列表包含环境和风险能力范围，审批通知可从托盘入口打开，权限关闭或票据过期后仍需重新审批。SSH 网络重连默认关闭，开启后最多按 3、7、15 秒重试三次，tmux 会话按 pane key 隔离。

## 从源码运行

安装 Rust 稳定版、Node.js 22 和[平台构建依赖](docs/guide.md#发行包构建)后执行以下命令。

```sh
git clone https://github.com/Xiao-Yang6666/TernTTY.git
cd TernTTY
npm ci
npm run dev
```

想贡献一个配色、状态栏组件或插件？从[外观扩展格式](extensions/README.md)、[Rust 插件示例](https://github.com/Xiao-Yang6666/TernTTY-Plugins/tree/main/plugins/overview)和[贡献指南](CONTRIBUTING.md)开始。

[版本记录](CHANGELOG.md) · [安全反馈](SECURITY.md) · [MITNC-1.0 许可证](LICENSE)
