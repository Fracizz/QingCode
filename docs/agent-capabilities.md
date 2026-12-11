# Agent 能力矩阵与通用层

> 状态：2026-11-28。记录 QingCode 对 Codex、Claude、pi 已经接入的能力。接入方式与红线见 [Agent 适配规范](agent-adapters.md)，冲突时以适配规范为准。

客户端入口与平台差异见[电脑版与手机版能力对齐](client-capabilities.md)。

## 1. 通用层

| 内容 | 位置 |
|---|---|
| Agent 标识 `AgentKind` | `packages/protocol/src/messages.ts` |
| 能力声明 `AGENT_CAPABILITIES`、恢复命令 | `packages/protocol/src/agents.ts`（经 `@qn/codex-client` 转出） |
| 桥的公共部分（seq、回放、未决请求、轮次计数） | `packages/server/src/codexHost.ts` 的 `JsonRpcAgentHost` |
| 对话状态、审批与提问、MCP elicitation | `packages/codex-client/src` |

客户端与桥之间统一使用 codex app-server v2 的 JSON-RPC 形状。Codex 由 daemon 原样转发，Claude、pi 由各自的桥翻译。

Codex 握手使用固定客户端版本 `0.0.0`。Claude 和 pi 沿用各自的 SDK 或 RPC 接入。界面显示目标机上检测到的实际 Agent 版本。见 [客户端身份](agent-adapters.md#31-客户端身份)。

### 新增或修改能力

1. 对照 Codex 官方 app-server 协议、Claude 官方 CLI/SDK 文档和 pi 随安装包提供的 RPC 文档，核对公开接口、最低支持版本及运行时条件。未开放的能力保持 `false`。
2. 在桥里实现方法；不支持的方法返回 `-32601`。
3. 改 `AGENT_CAPABILITIES`。`packages/server/src/agentCapabilities.test.ts` 会核对 Claude、pi 的声明与实现。
4. 界面按能力决定入口是否可用，不新增 `agent === 'xxx'` 判断。
5. 更新本表。

存量的 agent id 判断还有很多，改到相关代码时顺手换成能力判断。

## 2. 能力矩阵

✓ 支持，◐ 部分支持，✗ 未接入，— Agent 本身没有。

| 能力 | Claude | Codex | pi | 说明 |
|---|---|---|---|---|
| 新建、恢复、列表、历史分页 | ✓ | ✓ | ✓ | |
| 查询认证状态 | ✓ | ✓ | ✓ | 只读查询官方状态，pi 按提供方检测。见 [适配规范 §7](agent-adapters.md#7-进程安装与探测) |
| 用户确认后升级官方 CLI | ◐ | ◐ | ◐ | `agent.update` 只执行白名单命令：npm 安装用 `npm install --global <官方包>@latest`，Claude 官方安装器用 `claude update`，Codex 0.126.0 及以上的官方独立安装（真实路径在 `CODEX_HOME/packages/standalone` 下）用 `codex update`，手工解压到其他目录的只显示版本。pi 只支持 npm 安装方式；Homebrew 等其他方式只显示命令。确认框展示完整命令，以升级后的版本判定成败，输出不进日志。见 [适配规范 §7](agent-adapters.md#7-进程安装与探测) |
| 认证 | 官方 CLI | 官方 CLI | 官方 CLI | 用户在目标机的官方程序中登录或完成提供方配置 |
| 复制对话存储路径 | ◐ | ✓ | ✓ | 按 `thread/read` 返回的原始路径复制，包含会话文件名。Claude 优先使用官方 Hook 上报的路径，也可按会话 UUID 补查当前配置中的唯一文件。临时会话或路径无法确认时显示提示 |
| 模型速度档位 | — | ✓ | — | 读取每个模型的 `serviceTiers`，发送所选档位 ID |
| 归档 / 恢复 | ✓ | ✓ | ✓ | Claude、pi 由 daemon 记录 |
| 永久删除（仅桌面） | ✓ | ✓ | ✗ | Claude：SDK `deleteSession`；pi RPC 文档没有删除命令 |
| 重命名 | ✓ | ✓ | ✓ | Claude：SDK `renameSession`；pi：`set_session_name`，会启动会话进程 |
| 创建终端分支时持久化名称 | ✓ | — | ✓ | Claude 2.1.76 起、pi 0.78.0 起使用 CLI `--name`（`terminalForkNameSince`）。Codex 的交互式 `fork` 没有对应启动参数 |
| 分支（fork） | ✓ | ✓ | ✓ | pi 通过公开会话头识别分支来源，并向两端同步 |
| 电脑版侧聊 | ✓ 持久分支 | ✓ 临时分支 | ✓ 持久分支 | Claude 使用[官方 SDK](https://code.claude.com/docs/en/agent-sdk/sessions) 的 `forkSession` 按已保存的消息边界创建分支，pi 使用官方 RPC `fork` 或 `clone`。两者继承至最近已结束的轮次，首轮未结束时退回附带摘录的临时会话，重启后打开侧聊可接回持久分支。关闭时可保留在会话列表继续，或移除分支（Claude 删除，pi 无删除能力改为归档） |
| 编辑重发 | ◐ | ✓ | ✓ | 三者均在原会话重发。可回退时 Codex 使用 `thread/revert`，Claude 使用 [SDK 的 `resumeSessionAt`](https://code.claude.com/docs/en/agent-sdk/typescript)（需要已保存的前序消息），pi 使用 [扩展的 `ctx.navigateTree`](https://github.com/earendil-works/pi/blob/v1.6.0/packages/coding-agent/docs/extensions.md#ctxnavigatetreetargetid-options)。中断后缺少回退边界或使用临时侧聊时，可编辑后在原会话开启新一轮 |
| 文件 checkpoint 回滚（仅桌面） | ◐ | ✗ | ✗ | Claude：SDK `rewindFiles`，只覆盖 Write、Edit、NotebookEdit，对话不回退 |
| 流式正文、思考 | ✓ | ✓ | ✓ | |
| 工具卡片 | ◐ | ◐ | ◐ | 命令、改文件、子代理、压缩有专用展示。动态工具及 MCP 调用可展开查看状态和文本结果。pi 的历史保留工具文本，shell 使用原生部分输出和可用的退出码。桌面主聊、侧聊和手机共用工作过程分组 |
| 文件 diff | ◐ | ✓ | ◐ | Claude 由工具参数合成。pi 的 `edit` 优先使用原生补丁，未提供补丁时按参数生成预览 |
| 计划 / TODO | ◐ | ✓ | — | 两端共用 `turn/plan/updated`。Claude 由任务工具合成，部分模型默认没有这些工具 |
| 中断 | ✓ | ✓ | ✓ | Claude 只中断当前轮、保留后台任务（侧聊除外）；pi 先清队列 |
| 运行中错误与重试提示 | ✓ | ◐ | ✓ | Claude 读取公开 SDK 的 [`api_retry`](https://code.claude.com/docs/en/agent-sdk/typescript#sdkapiretrymessage) 状态码、错误类型、重试次数和间隔。Codex 使用 `error` 通知，发布版首次 WebSocket 重试可能静默。双端用 `silentFirstRetry` 对这类无输出的 Codex 轮次在 60 秒后显示等待提示。pi 使用原生 `auto_retry_start` / `auto_retry_end`，实时结算与历史采用同一成功状态 |
| 引导（steer） | ◐ | ✓ | ✓ | 运行中默认排队，普通消息和技能可选引导。Claude 可能在下一轮读取。pi 的原生 `steer` 接受技能和提示模板，拒绝扩展命令后消息继续排队。见 [pi RPC](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-commands.md#steer) |
| 轮次外运行 | ✓ | ✓ | ✓ | Claude 自行续跑、pi 扩展触发或队列续跑显示为独立轮次 |
| 审批 | ✓ | ✓ | — | pi 默认直接执行工具。可自行加载 [pi 官方命令确认示例](../packages/server/src/pi/README.md#命令确认)，命中的 Bash 命令在对话中以扩展提问确认 |
| pi 扩展展示 | — | — | ◐ | 官方 RPC 状态、文本组件及标为可见的自定义消息。输入框前后随扩展状态更新 |
| Agent 提问 | ✓ | ✓ | ✓ | pi：扩展对话框 `select` / `confirm` / `input` / `editor` |
| 异步提问 | — | ✓ | — | 按消息里的结构化问题展示，轮次结束后仍可向原对话发送答案，改发普通消息视为跳过此前未答的题 |
| 会话目标与原生评审 | — | ✓ | — | Codex 的稳定 `thread/goal/*` 和 `review/start`。临时侧聊支持评审，目标需要持久会话 |
| QingCode 项目 CLI | ✓ | ✓ | ◐ | 由电脑按 SSH 连接授权并把 `qingcode-cli` Skill 安装到 Agent 官方用户级技能目录，Agent 通过当前会话的 CLI 前缀读取帮助。pi 临时侧聊按 `ephemeralNoTools` 跳过调用上下文，主聊和持久侧聊可用。 |
| MCP elicitation | ✓ | ✓ | — | 表单转问答卡片；无字段与网址请求只有允许、拒绝 |
| MCP 状态 | ◐ | ✓ | ◐ | 桌面主聊可查看 Codex、Claude 当前对话的服务和工具。Codex 用 `mcpServerStatus/list`，Claude 用已启动 query 的 `mcpServerStatus()`。pi 主聊状态面板借用已就绪的空闲会话，读取原生 `/mcp` 文本，扩展通知仍可在时间线查看 |
| MCP 单服务操作 | ✓ | — | — | Claude 空闲会话在桌面显式重连或启停，操作范围为该会话 |
| MCP 重新加载（仅桌面） | ✗ | ◐ | — | 支持的本机或 SSH 目标由用户确认后重新加载已运行 Codex 进程的 MCP 配置。Claude 和 Codex 的配置与认证均由目标上的官方程序处理 |
| 已安装的 Agent 插件（仅桌面） | — | ◐ | — | 用户在设置主动读取时，通过 `plugin/installed` 查询已运行 Codex 的插件名、有效启用状态、版本和来源 |
| 访问模式 | ✓ | ✓ | — | 请求批准、替我批准、完全访问 |
| plan 模式 | ✓ | ✗ | — | Codex 对应接口是实验性的 |
| 模型、推理强度 | ✓ | ✓ | ✓ | pi 启动时可离线读取模型和默认推理强度。正式会话就绪后补齐扩展模型，同一个运行进程的完整模型表可供两端复用 15 秒 |
| 图片、@ 文件 | ✓ | ✓ | ◐ | pi 不接收 http 图片 |
| 技能 | ✓ | ✓ | ✓ | Codex 支持用户、项目、系统、管理员范围。Claude 目录技能区分用户和项目，自定义配置目录通过 SDK 返回的条目无范围。pi 通过 `get_commands` 区分用户、项目和临时范围，需要运行中的会话进程。使用自定义配置目录的 Claude 和 pi 并发读取同一会话的技能与原生命令时复用官方读取 |
| 项目附加目录 | ✓ | ◐ | ✓ | 受信任项目的附加目录。Claude 使用 `additionalDirectories` 并读取其中的 CLAUDE.md。Codex 每轮并入 `workspaceWrite` 可写目录，技能列表追加附加目录；Codex 只自动加载 cwd 下的技能，选中附加目录的技能时补一段提示让它先读 `SKILL.md`。pi 用 `--skill` 和 `--append-system-prompt`，临时侧聊不加载。见 [T54](tasks/T54-project-extra-dirs.md) |
| 原生斜杠命令列表 | ✓ | ◐ | ✓ | Claude、pi 读运行中会话的命令并入本地命令表；Codex 只有本地命令表 |
| 下一条提示词建议 | ✓ | ◐ | ◐ | Claude 用 SDK 的 [`promptSuggestions`](https://code.claude.com/docs/en/agent-sdk/typescript#sdkpromptsuggestionmessage)。Codex CLI 0.172.0 及以上使用官方公开实验接口 [`thread/sample`](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server-protocol/src/protocol/v2/thread_sample.rs)，默认关闭，按目标开启并重启 Codex 后生效。pi 接收用户已启用扩展通过公开 RPC 发来的建议，[配置说明](../packages/server/src/pi/README.md#提示词建议)。 |
| 终端对话模式（`terminalMode`） | ✓ | ✓ | ✓ | 在 daemon 托管的终端里运行用户自己的官方交互式 CLI，按「连接 × Agent」设置默认对话方式。Claude 用 `--session-id` 预设会话 id，分支用 `--resume <id> --fork-session`；Codex 用 `resume`、`fork` 子命令，新建与分支时无法预设 id，终端转对话按目录和启动时间经 `thread/list` 匹配；pi 用 `--session-id`、`--session`、`--fork`，分支后无法预设 id。终端里换会话后的跟随：Claude 经 `SessionStart` Hook、pi 经 `--extension` 加载的上报扩展即时跟随；Codex 无不改配置的 Hook，由电脑按 `thread/list` 的 `cli` 来源推断，同目录多个 Codex 终端时不跟随（[Agent 适配规范 §2.4](agent-adapters.md)）。自动化输入的边界见 [Agent 适配规范 §2.2](agent-adapters.md#22-终端对话模式)。电脑与手机入口见[双端能力对齐](client-capabilities.md)，验收见 [T52](tasks/T52-agent-terminal-mode.md) |
| 终端对话跨目标派发 | ✓ | ◐ | ✓ | 在已授权连接上的新 Agent 终端主动派发。Claude 用本次启动的 MCP 配置，pi 用本次启动的扩展，Codex 0.172.0 起使用进程级 MCP 配置。工具不可用时可显式提交派发说明。执行方以普通对话运行。见 [T55](tasks/T55-cross-target-delegation.md#128-agent-终端作为主控) |
| 子代理 | ✓ | ✓ | ✗ | Claude 内部工具归到子代理卡片；daemon 重启后历史不含这些活动 |
| 后台任务 | ✓ | ◐ | ✗ | Claude 根据 SDK 事件显示父子关系、进度及逐项停止。Codex 0.172.0 及以上可按目标开启实验功能，重启 Codex 后列出并逐项停止后台终端。两者的后台任务运行时保留目标服务。pi 的原生 RPC 无后台任务列表 |
| 手动压缩 | ✓ | ✓ | ✓ | pi 可填写压缩时保留的重点 |
| 会话累计用量 | ◐ | ✓ | ✓ | pi 从 `get_session_stats` 展示输入、输出、缓存及估算费用。账户额度另计 |
| 上下文占用 | ◐ | ✓ | ✓ | Claude 为估算；pi 用 `get_session_stats` 补读，每会话至少间隔 2 分钟 |
| 账号额度 | ◐ | ✓ | — | Claude 支持 SDK 事件、CLI 状态栏与按需 `/usage`；Codex 用 app-server；pi 只提供会话用量。节流及旧版兼容见 [T44](tasks/T44-idle-quota.md) |
| 目标机历史用量报表 | ✓ | ✓ | ✓ | 桌面标题栏、主聊、侧聊和手机的用量详情按目标机和 Agent 优先读取 ccusage。读取不可用时可显示已导入的逐日 JSON。报表数据范围由目标机历史决定。见 [T42](tasks/T42-offline-tool-plugins.md#ccusage-逐日报表) |

表中结论来自代码与单测，没有逐项实机验证。

## 3. 交互请求的映射

提问类请求统一走两个方法，两端共用一套卡片：

| 来源 | 请求 | 跳过或拒绝时的回复 |
|---|---|---|
| Codex 提问 | `item/tool/requestUserInput` | 空 `answers` |
| Claude `AskUserQuestion` | 同上 | `canUseTool` 拒绝 |
| pi 扩展对话框 | 同上 | `extension_ui_response {cancelled: true}` |
| Codex / Claude 的 MCP elicitation | `mcpServer/elicitation/request` | `{action: 'decline'}`（手机“拒绝并中断”为 `cancel`） |

- pi 对话框带 `timeout` 时，到时撤掉卡片，由 pi 按默认值收场。停止轮次、轮次结束、进程关闭也会撤掉卡片。
- 会话建好之前或分支用临时进程里发生的 pi 对话框没有可展示的会话，直接取消并记日志。
- `editor` 回答首尾的空白会被去掉。

## 4. 兼容旧版 server

目标机上的 server 可能暂时是旧版（有活动会话时不会被替换）。旧版缺少 Claude、pi 重命名时返回 `-32601`，两端退回只在本机记录名称；删除直接显示错误。
