# T42 离线工具插件

桌面设置提供 ripgrep 和 ccusage 离线工具。范围包括桌面设置、后端导入与部署、目标机 `qn-server` 和独立打包脚本。完整的格式、校验与安装约定见[离线工具插件规范](../design/offline-tool-plugins.md)。

- 从本地选择 `.qnplugin`，校验格式、平台和 SHA-256 后缓存。导入只读取数据。安装前显示版本和信任提示。
- 导入后或从缓存包打开批量分发。集中确认平台匹配且已连接的可管理目标，逐台安装并反馈结果。
- 本机与 SSH 目标按实际平台安装、替换和移除托管版本。SSH 加速连接经现有 SSH 管理通道写入。纯直连可查状态，由主机管理员管理安装。
- `fs.search` 优先使用目标机 `PATH` 中可运行的 `rg`，其次用托管版本，再走 Node 兜底。安装自检通过才切换，现有搜索无需重启 daemon。
- 使用已验来源的可执行文件和对应许可证独立生成包及校验文件。产物可作为 QingCode 发版的独立附件，插件自身沿用上游 `rg` 版本号。

验收覆盖离线导入、损坏包、平台不匹配、PATH 优先、安装失败保留旧版、移除后回落、直连权限和打包往返。批量分发验收覆盖确认前无安装、目标勾选、过滤离线及不兼容目标、部分失败及重试。Windows、Linux 和 macOS 包分别由对应目标运行自检。

## 制作发布附件

插件与 QingCode 版本解耦，正式版发版不再上传插件。上游版本记录在 `scripts/plugin-sources.json`，每个「工具 + 上游版本」对应一个 Release `plugin-<工具>-<上游版本>`，发布一次后各版本复用。下载清单 [plugin-downloads.md](../plugin-downloads.md) 指向这些 Release，正式版说明顶部链接该清单。

1. 升级上游时修改 `plugin-sources.json` 的 `version`，并清空 `verified`。在仓库根执行 `node --experimental-strip-types scripts/release-plugins.mjs`。脚本下载官方归档，用上游摘要校验后在 `release/plugins/<工具>-<版本>/` 制作 6 个平台的包。已发布或本地已校验的附件会复用。
2. 把包导入对应平台的目标验收，并将通过的平台写入 `verified`。
3. 登录有发布权限的 GitHub CLI，执行 `node --experimental-strip-types scripts/release-plugins.mjs --publish`。脚本创建草稿，上传缺少的已验收附件，从 GitHub 下载比对后公开，同时设置 `--latest=false`。中断后重跑同一命令即可补传。同名但内容不同的附件会报错，须核对来源后再处理。加 `--all-platforms` 可发布未验收的平台。
4. Gitee 镜像同步插件标签后，设置 `QINGCODE_GITEE_RELEASE_REPOSITORY` 与 `GITEE_ACCESS_TOKEN`，执行 `node --experimental-strip-types scripts/release-plugins.mjs --gitee`，将同一批附件上传到 Gitee 的同名 Release。
5. 更新下载清单中的版本与链接。`--check` 可离线复核本地产物。

发布验收覆盖本地附件缺失或损坏、包名与元数据不一致、上游摘要不符、重复执行复用、上传中断后补传、同名冲突和已发布附件回读。桌面状态展示与替换确认见 [T46](T46-mcp-and-plugins.md)。

## ccusage 逐日报表

在**设置 → 用量**选择目标机和 Agent。目标已连接且 daemon 能找到 ccusage 时，打开或刷新显示「来源 ccusage」、读取时间及统计时区。查询按 Agent、配置目录和统计时区合并，自动读取可复用 30 秒缓存，手动刷新重新查询，安装或移除托管版后重置缓存。daemon 在自己的运行目录下为每次查询创建独立的临时目录，写入空配置并在查询结束后清理，系统临时盘满时仍可读取。daemon 启动时和此后每 24 小时回收一次异常退出留下的查询目录。仅处理私有运行目录中至少 24 小时未修改的空目录或只含过期空配置的查询目录，跳过符号链接和其他内容。工具进程超时 12 秒。优先使用托管版，之后检查目标 PATH。Windows 也可使用 npm 全局安装中的原生程序。本机和 SSH 可使用已配置的 Codex、Claude 目录，纯 TLS 直连仅支持目标默认环境。目标无法读取时，可以由用户自行在目标机运行下列命令之一，复制生成的 JSON 到电脑后导入。可添加 `--timezone` 并指定查看设备的 IANA 时区，让导出的日期使用相同的日界线。

```text
ccusage claude daily --json --offline --no-cost > claude-usage.json
ccusage codex daily --json --offline --no-cost > codex-usage.json
ccusage pi daily --json --offline --no-cost > pi-usage.json
```

参考 [ccusage JSON 格式](https://ccusage.com/guide/json-output)。单 Agent 报表不含可靠的身份字段，归属以导入时选择的目标机和 Agent 为准。支持 UTF-8 与 Windows PowerShell 的带 BOM UTF-16LE，单份文件上限 4 MB。同一目标和 Agent 的手动报表可替换。移除报表或删除目标会清除手动保存的汇总。电脑保存日期、总量、输入、输出和缓存读写计数。手机在配对电脑在线时可查看和下拉刷新已启用 Agent 的报表，优先读取已连接目标上的 ccusage。

桌面标题栏、桌面主聊与侧聊、手机对话及「目标与额度」的用量详情支持 Claude、Codex 和 pi。打开详情读取当前目标与 Agent 的报表，手动刷新重新查询。实时结果显示「来源 ccusage」，导入结果标注为导入报表。Claude 和 Codex 的订阅额度各自显示原来源，pi 提供历史用量入口。

两端查看 Claude 或 pi 的历史用量时，如果插件状态确认目标没有可用的 ccusage，提示优先安装，并在提示内给出「安装 ccusage」按钮。点击后电脑后端按目标平台下载包并安装：先取 Gitee 镜像，失败再取 GitHub 的 `plugin-ccusage-<版本>` Release，校验文件、压缩包与包内可执行文件的 SHA-256，且包内哈希必须与应用内置清单（`packages/protocol/src/pluginCatalog.ts`）一致，之后沿用手动安装的目标自检与原子切换。清单没有登记的平台不显示自动结果，提示改为手动导入。手机经已配对电脑的 `plugins.installCcusage` 触发，只能指定目标，工具和下载源固定。纯直连目标由主机管理员处理。已有的导入报表可继续查看。插件状态不可读取时沿用原报表流程。

发布新的 ccusage 版本或验收新平台后，把 `scripts/plugin-sources.json` 的版本与 `verified` 同步到 `pluginCatalog.ts`，并登记该平台包内可执行文件的 SHA-256。

实时读取按查看设备的 IANA 时区调用 ccusage 分日，旧目标服务沿用原有统计时区。导入报表按文件内的日期展示。近 3、7、15、30 天均含今天，默认近 7 天，切换时联动区间合计、每日图和输入、输出、缓存读写明细。若报告没有当天记录则明确显示暂无记录，保留报表原有的零值。「全部记录合计」覆盖报表所含的全部日期，并在下方标注记录范围。Codex 在桌面与手机的用量详情中只展示一份统计。优先使用实时或导入的 ccusage 报表，即使报表为空或当天没有记录也不混入账号统计。仅在没有报表时才读取并展示官方账号用量。目标 daemon 只返回分日汇总与读取元数据。

验收覆盖桌面与手机用量详情、三个 Agent 的逐日 JSON、已装 ccusage 的优先级、缺失或返回无效数据时降级、目标与 Agent 隔离、手动报表替换与移除、已配对手机只读访问和旧版电脑网关兼容。
