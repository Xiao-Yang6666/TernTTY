# TernTTY 功能插件 SDK v1

宿主为插件分配一次性 WebAssembly 实例。插件只接收宿主提供的一份 JSON，返回由宿主展示的结构化视图。主程序没有静态链接任何检测插件。签名工具、SDK 和插件源码均可单独构建。

## 运行第一个社区插件

在仓库根目录使用 PowerShell、Node.js 18+ 与 Rust 稳定版。下例编译 `overview`，它只使用会话计数，无需服务器。

```powershell
rustup target add wasm32-unknown-unknown
cargo build --manifest-path plugins/Cargo.toml -p tern-overview --target wasm32-unknown-unknown --release --locked
$env:TERN_SIGNING_KEY = Join-Path $env:LOCALAPPDATA 'TernTTY-Developer\community-demo.pem'
node plugins/pack.mjs keygen
node plugins/pack.mjs pack plugins/overview/manifest.json plugins/target/wasm32-unknown-unknown/release/tern_overview.wasm target/demo.tern
```

`keygen` 仅首次执行，遇到已有文件会停止。先将清单 ID 改为自己的命名空间，避免与已经安装的签名样例冲突。妥善保管并备份作者私钥，不要提交或分享。插件中心选择「从文件安装」，核对签名指纹并确认。打开会话概览，点击刷新统计。

## 清单和包

- 参考 [overview/manifest.json](overview/manifest.json)。示例中的字段均为必填，另可声明 `presentation`，不可增加未知字段。`api` 固定为 1，`kind` 固定为 `tool`，`id` 为 `author.name`，每段最多 31 位，小写字母开头，其余可用小写字母、数字和连字符。`tern.` 前缀仅供与宿主发布公钥一致的包使用。
- `version` 使用三段正式版本号，每段最多六位。`name`、`author`、`description`、`action` 分别最多 32、42、160、12 个字符。每个包只可声明一种 `capability`。数据源和目标选择器由宿主决定。
- `.tern` 是包含 `key`、`signature` 和 `payload` 的 UTF-8 JSON。payload 是精确的 JSON 字符串，解析后含 manifest 与 Base64 编码的 wasm。使用 Ed25519 签名原始 payload 的 UTF-8 字节，公钥与签名均以标准 Base64 编码。界面指纹为原始公钥字节的 SHA-256 十六进制值。
- 首次安装社区包前需自行向作者核对指纹。更新必须通过同一公钥签名，且版本更高。安装和更新均需要用户确认，不会继承原有设备授权。`src/release.pub` 仅含发行版公钥，构建应用、创建社区扩展都不需要发行私钥。

## 侧面板与独立窗口

从 TernTTY 0.6.2 起，功能插件可在清单中添加 `"presentation": "window"`。用户点击左侧图标后，宿主使用独立的系统窗口展示插件结果，主终端仍可操作。参考 [Docker 清单](docker/manifest.json)。省略该字段或设置为 `"panel"` 时默认使用侧面板。容器视图需要更大空间，`docker.containers` 始终在独立窗口展示，兼容旧插件。0.6.1 及更早宿主会拒绝带新字段的包。

- 用户可以右键图标选择打开方式。没有明确目标时先在主窗口选择已授权设备。定时检查和提醒记录由主窗口管理。
- 同一插件、授权版本和目标复用一个窗口。SSH 窗口绑定打开时的会话，切换标签不会换机。撤销授权或断开该会话后窗口关闭。
- 宿主负责创建和渲染原生窗口。插件仍然只返回结构化数据，不能注入 HTML、脚本或外部网址，也无法调用任意桌面接口。

## 输入与数据最小化

| capability | 输入字段 | 触发条件 |
| --- | --- | --- |
| `sessions.count` | `total` 与 `online`，窗口内终端和活动会话数量 | 打开或刷新 |
| `docker.containers` | `containers` 仅含 id、name、image、state、status、ports、created。日志文本与操作按钮由宿主管理，Wasm 只生成统计摘要 | 已授权且已连接的 SSH 设备，打开或刷新容器面板 |
| `events.read` | `local`、`hours`、`events`，Windows 或 Linux 的规范化事件文本 | 授权目标，手动或用户选择每 5 分钟运行 |
| `files.clamav` | `op` 为 probe 或 scan，`code`、`out`，扫描另有 `err`、`at` | 已授权且已连接的 Linux SSH 设备。路径由用户输入并单独确认 |

`events` 为换行分隔的样本。开头 `TERN_NOW <unix秒>`，结尾 `TERN_END`。`SOURCE <名称>` 表示可读取，`LIMIT <名称>` 表示采样受限。`AUTH`、`FILEAUTH`、`WIN` 按时间、IP、ok 或 fail 排列。`WEB` 按时间、IP、状态码和日志来源排列。`THREAT` 带时间，`SERVICE` 带状态。时间格式与归并示例见 [logs/src/lib.rs](logs/src/lib.rs)。插件没有读取任意主机日志的接口。

## 返回视图

```json
{
  "headline": "已完成检查",
  "rows": [["已处理", "12 条"]],
  "notes": ["结果只代表本次采样。"],
  "details": [{"title":"检查范围", "text":"查看本次数据来源", "rows":[]}],
  "alerts": []
}
```

- 仅 `headline` 必填，最多 96 字符。也可以返回单独的 `error` 字符串。行使用两个元素的数组，第二项为文字或 Unix 秒数。数字计数请先转为字符串。视图以纯文本渲染，不能执行脚本。
- `alerts` 的元素提供 `title`、`source`、`detail` 和 Unix 秒数 `at`，可选 `ip`、`priority`。优先级 2 使用高亮。提醒包含在宿主的本机历史与托盘提示中。`coverage` 为可用日志来源字符串数组，供定时任务识别覆盖变化。
- 文件检查插件可以返回 `ready: true` 请求显示扫描路径输入框。插件不能指定路径、执行安装或跳过确认。

## 运行时和限制

Rust 入口为 `tern_sdk::plugin!(render)`，其中 `render(&Value) -> Value`。其他语言导出 `memory`、`tern_alloc(i32) -> i32` 和 `tern_run(i32, i32) -> i64` 也可接入。宿主将输入写入分配的内存，执行结果的高 32 位为地址，低 32 位为字节数。

每次调用创建新实例。禁止导入和启动函数，不启用 WASI。模块上限 768 KiB，线性内存上限 32 MiB，输入 3 MiB，输出 64 KiB，单次计算预算为 3 亿个 Wasmi fuel 单位，每类列表最多 64 项。宿主最多同时运行四个任务，同一插件同一目标只能运行一个。权限撤销或会话断开后取消采集并丢弃过期结果。已发往远端的操作可能继续到自身超时。

## 分发与贡献

将包放在 GitHub 公开仓库 main 分支的 `extensions` 下，使用以下命令为自己的包生成索引。索引内容是相对文件名和文件字节的 SHA-256，最多 24 个包。请保持换行格式稳定。

```powershell
node plugins/pack.mjs index extensions/demo.tern | Set-Content -Encoding utf8 extensions/index.json
```

在「插件源」填写 `owner/repo`。宿主按需从 raw.githubusercontent.com 读取索引及包，拒绝跨站跳转和目录路径。索引摘要只验证传输内容与索引一致。功能插件仍会验证签名。社区主题沿用 [JSON 数据格式](../extensions/README.md)。

在本仓库贡献新插件时，复制 overview，修改 Cargo 包名、清单和入口，登记到 plugins/Cargo.toml 的 members。提交源码、脱敏测试与所需权限说明。不要提交私钥、包含真实 IP 的日志或生产设备配置。运行 `npm run plugins:test`、`npm run plugins:build` 和 `npm test`。发行版维护者使用专用密钥运行 `node plugins/pack.mjs release`，再执行 `npm run plugins:index`。
