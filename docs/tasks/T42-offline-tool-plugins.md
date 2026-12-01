# T42 离线工具插件

桌面设置提供 ripgrep 和 ccusage 离线工具。范围包括桌面设置、后端导入与部署、目标机 `qn-server` 和独立打包脚本。完整的格式、校验与安装约定见[离线工具插件规范](../design/offline-tool-plugins.md)。

- 从本地选择 `.qnplugin`，校验格式、平台和 SHA-256 后缓存。导入只读取数据。安装前显示版本和信任提示。
- 导入后或从缓存包打开批量分发。集中确认平台匹配且已连接的可管理目标，逐台安装并反馈结果。
- 本机与 SSH 目标按实际平台安装、替换和移除托管版本。SSH 加速连接经现有 SSH 管理通道写入。纯直连可查状态，由主机管理员管理安装。
- `fs.search` 优先使用目标机 `PATH` 中可运行的 `rg`，其次用托管版本，再走 Node 兜底。安装自检通过才切换，现有搜索无需重启 daemon。
- 使用已验来源的可执行文件和对应许可证独立生成包及校验文件。产物可作为 QingCode 发版的独立附件，插件自身沿用上游 `rg` 版本号。

验收覆盖离线导入、损坏包、平台不匹配、PATH 优先、安装失败保留旧版、移除后回落、直连权限和打包往返。批量分发验收覆盖确认前无安装、目标勾选、过滤离线及不兼容目标、部分失败及重试。Windows、Linux 和 macOS 包分别由对应目标运行自检。

## 制作发布附件

先核对官方发布包的来源和校验，再准备解包后的 `rg` 或 `rg.exe` 及许可证。以下命令只读本地文件，每个平台执行一次。

```bash
node --experimental-strip-types scripts/package-rg-plugin.mjs \
  --version 16.0.0 --platform linux-x64 --binary /path/to/rg \
  --license /path/to/LICENSE-MIT --license /path/to/UNLICENSE \
  --release 0.0.3-beta.7
```

平台值为 `win32-x64`、`win32-arm64`、`linux-x64`、`linux-arm64`、`darwin-x64` 和 `darwin-arm64`。Linux 可优先准备 musl 构建。把 `release/plugins/<QingCode 版本>/` 下的 `.qnplugin` 和 `.sha256` 一起附到对应的 `next-v<版本>` Release。插件包名记录上游版本和平台，同一包可以供支持格式版本 1 的 QingCode 版本复用。发布校验文件验证整个下载包，导入校验验证包内的二进制。安装会以目标 daemon 的权限运行二进制自检，应使用可信来源的包。

桌面入口为**设置 → 插件 → 导入离线包**。导入时自动识别工具、平台和版本。ccusage 使用同一个脚本，增加 `--tool ccusage`，提供对应平台的原生二进制和上游 `LICENSE`。可批量分发到匹配的目标，也可选择单台目标安装或移除。清除本机缓存不会改变已安装的目标。状态展示与替换确认见 [T46](T46-mcp-and-plugins.md)。

## ccusage 逐日报表

在**设置 → 用量**选择目标机和 Agent。目标已连接且 daemon 能找到 ccusage 时，打开或刷新显示「来源 ccusage」和读取时间。查询按 Agent 和配置目录合并并缓存 30 秒，工具进程超时 12 秒，安装或移除托管版后重置缓存。优先使用托管版，之后检查目标 PATH。Windows 也可使用 npm 全局安装中的原生程序。本机和 SSH 可使用已配置的 Codex、Claude 目录，纯 TLS 直连仅支持目标默认环境。目标无法读取时，可以由用户自行在目标机运行下列命令之一，复制生成的 JSON 到电脑后导入：

```text
ccusage claude daily --json --offline --no-cost > claude-usage.json
ccusage codex daily --json --offline --no-cost > codex-usage.json
ccusage pi daily --json --offline --no-cost > pi-usage.json
```

参考 [ccusage JSON 格式](https://ccusage.com/guide/json-output)。单 Agent 报表不含可靠的身份字段，归属以导入时选择的目标机和 Agent 为准。支持 UTF-8 与 Windows PowerShell 的带 BOM UTF-16LE，单份文件上限 4 MB。同一目标和 Agent 的手动报表可替换。移除报表或删除目标会清除手动保存的汇总。电脑保存日期、总量、输入、输出和缓存读写计数。手机在配对电脑在线时可查看和下拉刷新已启用 Agent 的报表，优先读取已连接目标上的 ccusage。

两端查看 Claude 或 pi 的历史用量时，如果插件状态确认目标没有可用的 ccusage，提示优先安装。电脑管理的本机与 SSH 目标可在「设置 → 插件」安装，纯直连目标由主机管理员处理。已有的导入报表可继续查看。插件状态不可读取时沿用原报表流程。

近 7 天按查看设备的日历日筛选报表日期。未包含当天时显示缺失，保留报表原有的零值。报表合计覆盖报表所含日期。Codex 账号统计仍使用官方接口。目标 daemon 的报表查询只返回日期和 token 汇总。

验收覆盖桌面用量入口、三个 Agent 的逐日 JSON、已装 ccusage 的优先级、缺失或返回无效数据时降级、目标与 Agent 隔离、手动报表替换与移除、已配对手机只读访问和旧版电脑网关兼容。
