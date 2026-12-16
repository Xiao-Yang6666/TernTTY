# TernTTY 扩展格式 v1

在设置的「外观」中导出当前配色。修改 JSON 后用「导入」预览，确认再应用。状态栏组件在「插件」中导入并启用。扩展保存在用户的设置中，本目录是离线插件源。

- 每个文件使用 UTF-8 JSON，最大 32 KiB。最多安装 32 个社区包，最多同时启用 3 个状态栏组件。
- 公共字段为 `api`、`kind`、`id`、`name`。版本固定为数字 1。ID 使用 `author.name`，每段由小写英文字母开头，后续可用小写字母、数字和连字符，每段最多 31 字符。`tern` 保留为内置包前缀。名称最多 32 个字符。同 ID、同类型的包可由用户确认更新。
- [樱花主题](sakura.json) 展示 `theme` 的全部字段。`mode` 可选 `dark` 或 `light`。`ui` 提供底色、面板、正文、次要文字和强调色。`terminal` 提供底色、前景、光标、选区和 16 色 ANSI 数组。顺序为黑、红、绿、黄、蓝、品红、青、白，再加相同顺序的亮色。使用六位十六进制色值。正文和终端前景对比度至少 4.5，次要文字、强调色和光标至少 3。
- [UTC 时钟](utc.json) 和 [会话时长](uptime.json) 展示 `widget` 的全部字段。可选组件为 `utc-clock`、`local-clock` 和 `session-duration`。
- 加载器拒绝未知字段与未知类型，不执行 JavaScript、CSS、命令或网络请求。颜色与组件由宿主渲染，扩展无法自行读取会话、日志或凭据。校验逻辑位于 `ui/extension-api.js`。

## 功能插件

| 文件 | 能力 |
| --- | --- |
| logs.tern | SSH、Windows、Web 日志分析及提醒 |
| clam.tern | Linux ClamAV 可用性检查、手动扫描结果分析 |
| docker.tern | Docker 容器状态、日志搜索和手动确认启停 |
| overview.tern | 以会话计数为输入的 SDK 示例 |

在「设置 → 插件 → 发现」中按需选择，或用「从文件安装」打开单个包。只复制文件不会启用插件。安装后包保存在本机数据库中。停用或卸载请使用「已安装」页面。功能插件由签名的 WebAssembly 模块实现，外观包沿用纯数据格式。

开发文档见 https://github.com/Xiao-Yang6666/TernTTY-Plugins/blob/main/plugins/README.md，示例不依赖本机 SSH 设备。
