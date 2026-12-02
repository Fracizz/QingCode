# T42 离线工具插件

桌面设置提供 ripgrep 和 ccusage 离线工具。范围包括桌面设置、后端导入与部署、目标机 `qn-server` 和独立打包脚本。完整的格式、校验与安装约定见[离线工具插件规范](../design/offline-tool-plugins.md)。

- 从本地选择 `.qnplugin`，校验格式、平台和 SHA-256 后缓存。导入只读取数据。安装前显示版本和信任提示。
- 导入后或从缓存包打开批量分发。集中确认平台匹配且已连接的可管理目标，逐台安装并反馈结果。
- 本机与 SSH 目标按实际平台安装、替换和移除托管版本。SSH 加速连接经现有 SSH 管理通道写入。纯直连可查状态，由主机管理员管理安装。
- `fs.search` 优先使用目标机 `PATH` 中可运行的 `rg`，其次用托管版本，再走 Node 兜底。安装自检通过才切换，现有搜索无需重启 daemon。
- 使用已验来源的可执行文件和对应许可证独立生成包及校验文件。产物可作为 QingCode 发版的独立附件，插件自身沿用上游 `rg` 版本号。

验收覆盖离线导入、损坏包、平台不匹配、PATH 优先、安装失败保留旧版、移除后回落、直连权限和打包往返。批量分发验收覆盖确认前无安装、目标勾选、过滤离线及不兼容目标、部分失败及重试。Windows、Linux 和 macOS 包分别由对应目标运行自检。

## 制作发布附件

按[公开制作说明](../plugin-downloads.md#制作插件--build-a-plugin)获取上游原生程序与许可证。把已在对应目标验证的 `.qnplugin` 和 `.qnplugin.sha256` 放入本地 `release/plugins/<QingCode 版本>/`，并记录上游版本与来源。下面以 `next-v0.0.5` 为例。

1. 等待标签的 GitHub Actions 成功。工作流会生成带主程序附件和应用校验清单的正式版 Release 草稿。
2. 在本机登录有仓库发布权限的 GitHub CLI，在仓库根执行 `node --experimental-strip-types scripts/upload-release-plugins.mjs next-v0.0.5`。可加 `--check` 先离线校验，或加 `--dir` 指定插件目录。脚本检查包内外 SHA-256、包格式与文件名，将缺少的附件上传到草稿，并从 GitHub 下载比对。中断后重跑同一命令即可补传，同名且内容不同的附件须核对来源后再处理。
3. 检查草稿中实际提供的插件与平台，在 GitHub 点击 **Publish release**，或执行 `gh release edit next-v0.0.5 --draft=false --repo Fracizz/QingCode`。没有验收通过的附件时可发布主程序，下载清单仍提供自行制包入口。
4. 从公开 Release 的 **Assets** 下载一对附件并校验。也可运行 `node --experimental-strip-types scripts/upload-release-plugins.mjs next-v0.0.5 --verify`，将公开 Release 上的本批附件与本地文件比对。 [GitHub CLI 发布草稿](https://cli.github.com/manual/gh_release_edit)

发布验收覆盖本地附件缺失或损坏、包名与元数据不一致、上传中断后补传、同名冲突和已发布附件回读。桌面状态展示与替换确认见 [T46](T46-mcp-and-plugins.md)。

## ccusage 逐日报表

在**设置 → 用量**选择目标机和 Agent。目标已连接且 daemon 能找到 ccusage 时，打开或刷新显示「来源 ccusage」、读取时间及统计时区。查询按 Agent、配置目录和统计时区合并，自动读取可复用 30 秒缓存，手动刷新重新查询，安装或移除托管版后重置缓存。工具进程超时 12 秒。优先使用托管版，之后检查目标 PATH。Windows 也可使用 npm 全局安装中的原生程序。本机和 SSH 可使用已配置的 Codex、Claude 目录，纯 TLS 直连仅支持目标默认环境。目标无法读取时，可以由用户自行在目标机运行下列命令之一，复制生成的 JSON 到电脑后导入。可添加 `--timezone` 并指定查看设备的 IANA 时区，让导出的日期使用相同的日界线。

```text
ccusage claude daily --json --offline --no-cost > claude-usage.json
ccusage codex daily --json --offline --no-cost > codex-usage.json
ccusage pi daily --json --offline --no-cost > pi-usage.json
```

参考 [ccusage JSON 格式](https://ccusage.com/guide/json-output)。单 Agent 报表不含可靠的身份字段，归属以导入时选择的目标机和 Agent 为准。支持 UTF-8 与 Windows PowerShell 的带 BOM UTF-16LE，单份文件上限 4 MB。同一目标和 Agent 的手动报表可替换。移除报表或删除目标会清除手动保存的汇总。电脑保存日期、总量、输入、输出和缓存读写计数。手机在配对电脑在线时可查看和下拉刷新已启用 Agent 的报表，优先读取已连接目标上的 ccusage。

桌面标题栏、桌面主聊与侧聊、手机对话及「目标与额度」的用量详情支持 Claude、Codex 和 pi。打开详情读取当前目标与 Agent 的报表，手动刷新重新查询。实时结果显示「来源 ccusage」，导入结果标注为导入报表。Claude 和 Codex 的订阅额度各自显示原来源，pi 提供历史用量入口。

两端查看 Claude 或 pi 的历史用量时，如果插件状态确认目标没有可用的 ccusage，提示优先安装。电脑管理的本机与 SSH 目标可在「设置 → 插件」安装，纯直连目标由主机管理员处理。已有的导入报表可继续查看。插件状态不可读取时沿用原报表流程。

实时读取按查看设备的 IANA 时区调用 ccusage 分日，旧目标服务沿用原有统计时区。导入报表按文件内的日期展示。近 3、7、15、30 天均含今天，默认近 7 天，切换时联动区间合计、每日图和输入、输出、缓存读写明细。若报告没有当天记录则明确显示暂无记录，保留报表原有的零值。「全部记录合计」覆盖报表所含的全部日期，并在下方标注记录范围。Codex 账号统计使用官方接口。目标 daemon 只返回分日汇总与读取元数据。

验收覆盖桌面与手机用量详情、三个 Agent 的逐日 JSON、已装 ccusage 的优先级、缺失或返回无效数据时降级、目标与 Agent 隔离、手动报表替换与移除、已配对手机只读访问和旧版电脑网关兼容。
