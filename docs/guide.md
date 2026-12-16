<p align="center"><img src="../icons/terntty.png" alt="TernTTY" width="92"></p>

# TernTTY 使用与构建指南

一个窗口管理 SSH、SFTP、本地终端和本机 MCP 服务。Windows 支持 PowerShell 和 WSL，Linux 和 macOS 使用本机 Shell。核心由 Rust 和 Tauri 2 实现，终端使用 xterm.js。

## 开始使用

- Windows x64 双击 Setup.exe 安装，0.6.4 起安装程序会读取当前用户上次的安装目录，点击安装时自动结束该安装版并断开 SSH 会话，请先保存工作。绿色版请单独退出并解压更新。依赖系统 OpenSSH、WebView2 和 ConPTY。安装版沿用本机 SSH-AS 数据目录，卸载保留数据。Portable.zip 解压到可写目录，保留 WebView2Loader.dll 和 portable-data。绿色版与安装版数据独立，保存的凭据依赖原系统账号，不要分享用过的绿色版目录。
- Ubuntu 22.04 x64 使用 `sudo apt install ./TernTTY-0.6.0-Linux-amd64.deb`。需要有图形桌面、Secret Service 和 polkit 身份验证代理。其他发行版未验证。
- macOS 在对应平台构建 DMG 后，将 TernTTY.app 拖到应用程序。使用系统钥匙串。macOS 本机日志检测暂不可用。
- 首次运行可选择主题、添加设备、进入本地终端或恢复备份。老用户在「设置 → 通用」重看引导。登录系统时后台启动和启动时启用 MCP 独立设置。后台启动不自动恢复 SSH 标签。MCP 接入页的开关只影响当前运行。

## 备份与恢复

在「设置 → 备份」通过系统身份验证解锁。Windows 优先使用 Windows Hello 或 PIN。未配置或缺少验证设备时，按提示在两分钟内按 Win + L 锁屏，再通过 Windows 解锁。应用仅检查同一登录会话的锁定与解锁状态，解锁方式由 Windows 管理，请确保系统要求登录验证。系统策略禁用或验证取消时不会切换验证方式。macOS 使用设备所有者认证，Linux 使用 polkit 的 auth_self。用户取消或系统验证不可用时保持锁定。验证通过后 5 分钟、切页或隐藏窗口自动锁定。此验证只保护应用内的备份操作，不加密整台电脑或当前 SQLite 配置库。

手动备份和定时备份都使用 .ternbak。备份密码至少 10 个字符，请保存在独立的密码管理器中。使用 Zstd 22 级压缩、Argon2id 派生密钥（64 MiB，3 轮，并行度 4）与 AES-256-GCM 认证加密。每包独立生成盐和随机数，解压上限 8 MiB。请只导入可信备份。

- 只备份设备连接配置、分组、偏好、常用命令和插件清单。常用命令请勿写入密码。密钥路径与 SSH 别名是引用，实际密钥文件、SSH 配置和登录密码需另行配置。不会导出 MCP 令牌、审批权限、计划凭据、日志、会话或插件程序。
- 点击「解密并合并」后保留本地新增设备。相同设备以 ID 匹配，同名同组且连接相同的副本去重。普通新增项直接合并，分组、设备或偏好冲突时可逐项或批量保留本地或用备份覆盖。连接变化时清空旧凭据并关闭该设备的 MCP 权限。已有会话不会切换目标，修改后请重新连接。插件在「插件 → 从备份恢复插件」逐个查找、检查签名和重新授权。
- WebDAV 需要已存在的 HTTPS 目录及应用密码。GitHub 和 Gitee 使用 owner/repo 和仅对目标仓库授权的令牌，写入默认分支的 terntty-backups 目录。请使用私有仓库。公开仓库需再次输入仓库全名，无法核实可见性时拒绝写入。云端手动恢复先读取文件列表。服务端可能限制文件大小和单次列表数量。
- OneDrive 仅使用 [应用文件夹](https://learn.microsoft.com/en-us/graph/onedrive-sharepoint-appfolder)，Google Drive 使用 [应用数据目录](https://developers.google.com/workspace/drive/api/guides/appdata)。请始终使用相同应用 ID 和账号。可在界面指定桌面 OAuth 客户端，或构建时设置 TERN_MICROSOFT_CLIENT_ID、TERN_GOOGLE_CLIENT_ID 和 TERN_GOOGLE_CLIENT_SECRET。使用 [微软公共客户端](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow) 配置 localhost 重定向，Google 启用 Drive API 和 [桌面 OAuth 客户端](https://developers.google.com/identity/protocols/oauth2/native-app)。桌面包中的客户端信息可以被提取，切勿嵌入服务账号密钥或服务端私密凭据。
- 默认不启用计划。可选每 1、6、12、24 或 168 小时一次，保存会替换当前计划。应用需运行，错过后下次运行补一次。明确勾选允许后，计划密码、目标和令牌由 Windows DPAPI 或系统钥匙串密钥保护，停用计划时移除。定时写入仓库每次复核私有状态。备份文件不自动删除，需自行管理空间和仓库历史。

## Docker 容器

在「插件中心 → 发现」安装 Docker 容器，选择允许访问的 SSH 设备。远端需有 `/usr/bin/docker`，登录用户需有访问 Docker 的权限。在已连接且授权的设备上点击底部 Docker 标签，容器列表和日志会在当前终端下方打开。切换到文件或隧道后再点 Docker，可继续查看之前的容器和筛选结果。要查看其他设备，请切换 SSH 标签。

- 点击容器查看状态与日志，展开「详情」查看镜像、端口和创建时间。可选最近 100、200、500 或 1,000 行。日志按常见关键词着色，ERR、WARN、INFO、DEBUG 快筛可叠加文本搜索。级别由文本推断，排查缺失行时切回「全部」。点击刷新重新获取。
- 插件读取需单独授权，关闭 MCP 不会关闭已授权的插件。设备权限为「读写」或「全部」时，允许在桌面端手动确认启动、停止、重启。插件不能自行执行命令。
- 想让智能体读取日志，先在设备权限中启用 MCP，建议从只读开始。已有旧插件时，打开「插件中心 → 已安装 → Docker 容器 → 更新至 v1.2.0」，重新勾选设备并按需选中「开放 MCP」。已更新的用户在「管理权限」设置。保存后让智能体刷新工具列表。日志可能包含敏感信息，请谨慎授权。
- Docker 1.2.0 与 TernTTY 0.6.5 增加 plugin_tern_docker_search_logs、plugin_tern_docker_log_summary 和 plugin_tern_docker_log_context。例如搜索时传入 {"device":"设备 ID","container":"api","since":"1h","levels":["ERROR","FATAL"],"keyword":"timeout","context":5,"limit":50}。统计不接受 context 和 limit。时间最多 24 小时，默认近 1 小时，扫描上限 10000 行、16 MiB。scanLimited 表示扫描窗口不完整，resultLimited 表示输出有省略。分析需要远端 /usr/bin/python3 和 /usr/bin/docker，缺少 Python 时仍可读普通日志。
- 新增的 plugin_tern_docker_list 和 `plugin_tern_docker_logs` 只提供容器列表与近期日志，沿用设备策略、审批与审计。取消「开放 MCP」会撤销该设备的插件工具。内置 `exec_command` 有独立的设备规则，仍可能允许 `docker ps -a`、`docker logs --tail 100 api` 等命令。若要关闭智能体对整台设备的访问，请在设备权限中关闭 MCP。

## 日常使用

- 点击「新建 SSH」手动录入设备，或只勾选需要的 SSH 配置别名。支持密码、私钥文件、SSH Agent 和系统 SSH 配置。
- 首页可搜索、收藏、拖动设备分组。点击设备返回已有会话，悬停后点击加号可另开标签。点击顶部「＋」弹出连接窗口，可搜索设备、选择最近连接、新建 SSH 或打开本地终端，Windows 另有 WSL。
- 首页不显示工具侧栏，待审批请求在居中弹窗中处理。连接 SSH 后，文件、隧道以及已授权的 Docker 入口常驻终端底部。拖动分隔线调整大小，使用底栏按钮切换右侧停靠、悬浮、最大化或收起。悬浮后拖动顶部短横条移动，再点悬浮按钮可停靠。应用记住底部或右侧的选择。
- 登录后默认收起文件，点击「文件」按需加载 SFTP。可在设置中启用自动打开。右键或点击「…」操作文件。Linux 指标来自当前设备的 /proc 和根分区。文件和指标各用独立的 SSH 连接，均可在设置中关闭。
- 单击文件打开内置编辑器，支持 2 MiB 以内的 UTF-8 文本，符号链接只读。支持 YAML、JSON、TOML、Shell 等语法高亮。Markdown 默认预览，不加载图片、执行 HTML 或跳转链接。超过 524,288 个 UTF-16 码元时使用纯文本编辑。
- Ctrl + F 查找替换，Ctrl + S 保存到远端。Esc 收起文档，草稿仅在当前进程内保留，一次编辑一个文件。保存前会重新核对远端内容，发现冲突时请先复制本地修改再重新打开。SFTP 的版本检查与替换分两步执行，无法排除同时写入的竞争。
- 隧道将本机回环端口转发到当前设备的回环端口。每条本地连接单独使用 OpenSSH，关闭对应会话后停止，无需开放局域网监听。
- 点击右下角齿轮配置终端、常用命令与 MCP。关闭窗口会保留会话，退出托盘程序会断开连接。

| 快捷键 | 作用 |
| --- | --- |
| Ctrl + Shift + T | 新建连接 |
| Ctrl + Shift + K | 搜索设备 |
| Ctrl + Shift + D | 左右分屏 |
| Ctrl + Shift + F | 搜索终端输出 |
| Ctrl + Shift + W | 关闭当前分屏 |
| F2 | 重命名当前标签 |
| Alt + / | 唤起命令补全 |
| ↑、↓、Tab、Esc | 选择、填入或关闭补全 |

## 插件中心

打开「设置 → 插件 → 发现」。初次使用不会安装任何功能插件。程序旁的 extensions 目录提供离线安装包，可单独移除。只保留 TernTTY.exe 与 WebView2Loader.dll 仍能使用终端和六套内置主题。

- 「日志检测」和「病毒扫描」可独立安装。安装时选择授权目标，未勾选则保持停用。日志支持本机 Windows、Linux 和已保存的 Linux SSH 设备，病毒扫描需要 Linux SSH 设备。
- 启用普通功能插件后，终端和设置页左侧会出现插件窄栏。底部的拼图按钮会在当前页面上方打开插件中心，按 Esc 关闭并回到终端。普通插件可右键选择「在独立窗口打开」，Docker 只出现在底栏。仅启用 Docker 时窄栏自动隐藏，可从「设置 → 插件」管理插件。
- 可在「已安装」中修改权限、停用或卸载。停用会撤销授权，卸载会清理本机该插件的提醒，操作记录仍然保留。0.4 版本的定时检查需重新授权并开启。
- 插件只接收指定能力的数据。宿主执行固定的数据采集或检查操作，签名的 WebAssembly 模块负责处理结果。插件可以声明受限的 MCP 工具，不能直接调用 Shell、网络、文件系统、凭据、MCP 服务或 DOM。自签名插件首次安装需要自行核对发布者和公钥指纹，签名不能证明插件判断正确。
- 支持从文件导入 .tern 或 .json。要读取社区仓库，选择「插件源」，填写公开 GitHub 仓库的 owner/repo。应用按需下载该仓库 main 分支 extensions 下的 index.json 和包，并校验 SHA-256。留空切回本地与官方目录。更新需要原签名密钥、更高版本和新的目标授权。不会自动更新。
- 「会话概览」是最小的 Rust 插件示例。参见[插件开发指南](https://github.com/Xiao-Yang6666/TernTTY-Plugins/blob/main/plugins/README.md)和[外观包说明](../extensions/README.md)。

### 日志检测

安装并授权后，从左侧窄栏打开「日志检测」，选择本机或已连接的 Linux 设备，点击「立即检查」。默认手动，可选近 1 小时和近 24 小时。时间使用电脑所在时区。

- 对每台需要关注的设备勾选「每 5 分钟检查」。启动或重新连接后自动恢复已启用的检查，默认查看近 1 小时。远端读取使用单独的 SSH 连接，沿用当前会话的登录方式，不提权。关闭标签后停止安排该设备的新检查。在后台、休眠或网络不稳定时检查可能延迟。退出程序后停止。
- 同一 IP 在 5 分钟内登录失败至少 10 次，或失败至少 5 次后出现成功登录，即生成提醒。成功与失败可能来自不同账户。按日志统计 Web 状态码，同一 IP 在 5 分钟内出现至少 30 个 4xx 或 5xx 响应时提醒。以上是内置启发式阈值，代理、共享出口和网站故障均可能产生误报。参见 [MITRE 登录失败关联策略](https://attack.mitre.org/detectionstrategies/DET0463/)。
- 首次提醒显示在插件图标与托盘，独立窗口的检查提醒也会同步。定时检查和提醒历史在主窗口的插件侧面板中管理。15 分钟内合并同目标、来源、地址和类型的重复信号。升级为失败后成功登录会单独提醒。最近提醒包含设备名、来源 IP、时间和摘要，明文保存在本机 WebView 数据中，最多 50 条，7 天后在运行时清理，支持手动清空。不会把日志提交到外部检测服务。
- Windows 采样 OpenSSH/Operational、Security 的 4624 与 4625 网络及远程交互登录，以及 Defender 1116 检测事件，每类最多 2000 条。IIS 默认日志目录最多 4 个站点，每站读取最新一个 W3C 文件末尾 1500 行。无权限或未启用的项目无法判断。历史检测事件不代表威胁仍在运行。
- Linux 读取 SSH 的 journal、/var/log/auth.log 或 /var/log/secure，最多各 2000 行，重叠时取解析记录较多的一组。Web 支持 /var/log/nginx/access.log、/var/log/apache2/access.log 和 /var/log/httpd/access_log 的标准访问日志，每文件最多 3000 行。远端只传回时间、来源地址、结果、日志来源和引擎版本等必要字段。
- 日志轮转、采样上限、自定义路径、缺少审计、时间误差和日志被篡改都可能造成遗漏。未触发规则不能排除入侵。发现可疑登录时，保留原始与异机日志，核对账号、时间及来源。仍有入侵迹象时按应急流程隔离受影响设备并请安全人员调查。参见 [CISA 事件响应手册](https://www.cisa.gov/sites/default/files/publications/Cybersecurity_Incident_Vulnerability_Response_Playbooks_508C.pdf)。

### 文件病毒扫描

独立安装「病毒扫描」并授权后选择已连接的 Linux 设备，点击「检查引擎」。引擎不可用时只提供手动安装引导。参阅 [安装说明](https://docs.clamav.net/manual/Installing/Packages.html) 和 [病毒库维护](https://docs.clamav.net/manual/Usage/SignatureManagement.html)。安装和更新由用户执行，再点「检查引擎」。

引擎可用时，填写远端具体绝对路径并确认，使用设备上的 clamscan 与 timeout 执行最多 180 秒的按需扫描。不会下载文件、自动删除或隔离。结果受引擎版本、病毒库、权限、文件格式与大小限制。面板最多展示 30 个命中项。Windows 本机的 Defender 历史事件与服务状态由「日志检测」提供。参阅 [ClamAV 扫描说明](https://docs.clamav.net/manual/Usage/Scanning.html)。

## 外观和社区扩展

「设置 → 外观」包含六套预设和终端独立配色，支持字体、字号、光标、行距、粗体和闪烁。新开的 PowerShell 可使用短路径或带时钟提示符，不改系统配置文件。SSH 和 WSL 使用原有的 Shell 提示符。

可导入或导出配色，并在「设置 → 插件」使用本地时钟、UTC 时钟与会话时长。参见 [扩展格式与贡献说明](../extensions/README.md)。主题与组件使用声明式 JSON，可从本地文件或插件目录添加。

## 智能体接入

在「设置 → MCP 接入」中开启本机服务，复制 stdio 或 HTTP 配置到自己的客户端。在首页设备行点击盾牌，单独设置访问上限、审批方式、允许的命令和文件根目录。未开放的设备不会出现在智能体列表中。人工终端与智能体工具分开，常用命令不会加入 MCP 允许清单。即使选择完全访问，设备权限、路径和命令模板仍然生效。

复制的配置含有访问令牌。不要提交令牌、SSH 配置、私钥、设备数据库、日志或带有真实设备信息的截图。常用命令以明文保存在本机，请勿在其中放置密码。原 SSH AS 版本的用户沿用本地 SSH-AS 数据目录与环境变量。

## 本地构建

在 Windows x64 上准备 Rust 稳定版、相应的 Windows 编译工具链和 Node.js。首次构建先安装前端依赖，构建脚本会从 icons/terntty.png 生成应用图标。

```powershell
npm ci
npm run build
node --test tests/extensions.test.mjs
node tests/ui.mjs
python -B tests/docker_logs.py
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
cargo build --release --locked
```

运行 target/release/terntty.exe。将 extensions 复制到程序旁可启用离线目录。编译主程序不需要编译插件。开发时可用 npm run dev。调试构建使用独立的数据目录及本机 MCP 端口。界面测试使用已安装的 Edge 和模拟事件。Windows 上运行 `npm run build` 后可用 `cargo test --release native_plugin_window -- --ignored` 在临时数据库中验证隐藏的原生窗口及插件加载。默认测试不访问远端，标记为 ignored 的集成测试需要另行指定授权测试环境。

## 版本更新

启动 5 秒后和运行期间每隔 24 小时检查 GitHub 正式版。状态栏出现更新提示，点「稍后」可以继续工作。在「设置 → 通用」可关闭自动检查或手动检查。打开插件中心优先显示本地包，启用检查时再读取官方目录，24 小时内复用结果。点击刷新可主动查询。自定义仓库需手动选择。功能插件升级核对 ID、签名指纹和版本，重新选择设备与 MCP 权限。主题与组件支持可选的三段式 version，无版本包不作为更新推送。

客户端验证发行签名与目标文件 SHA-256。Windows 安装版下载后，确认安装会断开连接并重启，未保存的编辑会阻止升级。绿色版、macOS 和 Linux 将文件保存到下载目录，需手动安装。缺少签名清单时只提供发行页入口。

## 发行包构建

在各平台执行 npm ci、npm run build 和 cargo build --release --locked，再运行对应脚本。Linux 构建需要 libwebkit2gtk-4.1-dev、libayatana-appindicator3-dev、libdbus-1-dev。Windows 需要 PowerShell 7 和 NSIS 3。macOS 需要 Xcode 命令行工具。

- Windows 使用 `./packaging/windows.ps1` 生成安装器、绿色版和源码包。
- 打包后可运行 `./packaging/test-upgrade.ps1`，用临时目录和模拟进程验证安装目录复用、旧进程退出和绿色版保护。
- Linux 使用 `bash packaging/linux.sh` 生成 DEB。
- macOS 使用 `bash packaging/macos.sh` 生成当前架构 DMG。缺少开发证书默认使用临时签名，公开发布前需配置 APPLE_SIGN_IDENTITY 和 APPLE_NOTARY_PROFILE 并完成公证。Windows 安装器也需要发布者另行签名。
- .github/workflows/release.yml 可手工触发多平台构建，默认只产出构建附件。勾选 draft 后，仅 main 分支的全部安装包及校验通过才会生成草稿，核对后手动发布。不要把本地配置和签名私钥放进仓库。

### 发布 OTA

从已审核的 Actions 草稿下载全部五个平台包和 SHA256SUMS.txt 到独立目录。核实构建提交、版本和产物来源。在相同版本的本地工作区将 TERN_SIGNING_KEY 指向仓库外的发行密钥，执行下列命令。脚本核对每个文件，使用独立的桌面更新消息前缀签名。将生成的 update.json 上传至同一草稿后再发布。任何文件有变化都需重新核验和签名。

    node packaging/sign-update.mjs <目录>
    node packaging/sign-update.mjs <目录> --verify

## 项目结构

- src/plugin_windows.rs 管理独立插件窗口、会话绑定和可用接口。
- src/plugins.rs 管理功能插件的签名、安装、权限、来源与 Wasm 运行时。
- src/providers.rs 提供受限的只读数据采集和手动扫描接口。
- src/plugin_mcp.rs 校验插件工具声明、生成参数定义并核对逐设备授权。
- [TernTTY-Plugins](https://github.com/Xiao-Yang6666/TernTTY-Plugins) 是独立的 Rust 工作区，包含 SDK、Docker 容器、日志检测、病毒扫描、会话概览示例和签名工具。
- src/terminal.rs 与 src/ssh.rs 管理 ConPTY 及系统 OpenSSH。
- src/workspace.rs 管理会话关联的指标和端口转发。
- src/sftp.rs 处理目录、文档版本校验和文件传输。ui/document.js 和 ui/editor.js 提供按需加载的文档编辑器。
- src/mcp.rs 与 src/policy.rs 处理智能体请求和审批。
- src/store.rs 管理 SQLite 数据和本机凭据。
- ui/ 包含原生 JavaScript 界面、终端和样式。
