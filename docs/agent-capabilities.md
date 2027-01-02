# Agent 能力矩阵与通用层

> 状态：2026-12-11。记录 QingCode 对 Codex、Claude、pi 已经接入的能力。接入方式与红线见 [Agent 适配规范](agent-adapters.md)，冲突时以适配规范为准。

客户端入口与平台差异见[电脑版与手机版能力对齐](client-capabilities.md)。

## 1. 通用层

| 内容 | 位置 |
|---|---|
| Agent 标识 `AgentKind` | `packages/protocol/src/messages.ts` |
| 能力声明 `AGENT_CAPABILITIES`、恢复命令 | `packages/protocol/src/agents.ts`（经 `@qn/codex-client` 转出） |
| 桥的公共部分（seq、回放、未决请求、轮次计数） | `packages/server/src/codexHost.ts` 的 `JsonRpcAgentHost` |
| 对话状态、审批与提问、MCP elicitation | `packages/codex-client/src` |

客户端与桥之间统一使用 codex app-server v2 的 JSON-RPC 形状。Codex 由 daemon 原样转发，pi 由桥翻译。Claude 默认通过桥接层使用 SDK 收发结构化对话，选择终端或终端聊天后只经此协议读取会话元数据与额度。

Codex 握手使用固定客户端版本 `0.0.0`。Claude 使用官方交互式 CLI 或 Agent SDK，pi 使用官方 RPC。界面显示目标机上检测到的实际 Agent 版本。见 [客户端身份](agent-adapters.md#31-客户端身份)。

Claude 的 `sdkChat` 表示支持 SDK 对话。能力表中为 `chat: false`，目标未保存选择或选择 SDK，并经目标握手确认 `chat: true` 后启用以下结构化能力。表中 Claude 列包含 SDK 能力。终端及只读元数据按各自能力决定。

### 新增或修改能力

1. 对照 Codex 官方 app-server 协议、Claude 官方 CLI/SDK 文档和 pi 随安装包提供的 RPC 文档，核对交互接口、最低支持版本及运行时条件。只读数据来源按[适配规范 §2](agent-adapters.md#2-允许的接入方式白名单)核对。未接入的能力保持 `false`。
2. 在桥里实现方法；不支持的方法返回 `-32601`。
3. 改 `AGENT_CAPABILITIES`。`packages/server/src/agentCapabilities.test.ts` 会核对 pi 的声明与实现。
4. 界面按能力决定入口是否可用，不新增 `agent === 'xxx'` 判断。
5. 更新本表。

存量的 agent id 判断还有很多，改到相关代码时顺手换成能力判断。

## 2. 能力矩阵

✓ 支持，◐ 部分支持，✗ 未接入，— Agent 本身没有。

| 能力 | Claude | Codex | pi | 说明 |
|---|---|---|---|---|
| 结构化对话（`chat`） | ◐ | ✓ | ✓ | Claude 默认使用 SDK，可按目标改用终端或终端聊天，已保存的选择不变。 |
| Message translation (`messageTranslation`) | ◐ | ✓ | ✓ | Each node can enable translation independently for Codex, Claude SDK and pi. This covers outgoing structured text, automatic titles in the original language and optional manual or automatic translation of final replies and automatic translation of structured questions, including Codex's asynchronous questions. Typed answers to those Codex questions use outgoing translation. PTY chat is excluded. See [T79](tasks/T79-message-translation.md). |
| 新建、恢复、列表、历史分页 | ◐ | ✓ | ✓ | Claude 可在终端续接，终端聊天和 SDK 对话都可分页翻阅历史。 |
| Desktop history preview (`historyPreview`) | ◐ | ✓ | ✓ | Requires target support. Codex uses `turnSummary` for unloaded threads. Claude SDK and pi use `savedReply` from the last 128 KiB of a known session file. The preview request never starts a pi process or a Claude query. Uncertain or oversized previews fall back to normal history. |
| 查询认证状态 | ✓ | ✓ | ✓ | 只读查询官方状态，pi 按提供方检测。见 [适配规范 §7](agent-adapters.md#7-进程安装与探测) |
| 用户确认后安装官方 CLI | ◐ | ✓ | ◐ | `agent.install` 用 npm 安装官方包。Windows 目标没有 npm 时，Codex 可在用户再次确认后改用 OpenAI 官方脚本，Claude 和 pi 仍需先装 Node.js。仅限本机与 SSH 目标。见 [适配规范 §7](agent-adapters.md#7-进程安装与探测) |
| 用户确认后升级官方 CLI | ◐ | ◐ | ◐ | `agent.update` 只执行白名单命令：npm 安装用 `npm install --global <官方包>@latest`，Claude 官方安装器用 `claude update`，Codex 0.126.0 及以上的官方独立安装（真实路径在 `CODEX_HOME/packages/standalone` 下）用 `codex update`，手工解压到其他目录的改走 `agent.install`，用 npm 另装官方版并保留原程序。pi 只支持 npm 安装方式；Homebrew 等其他方式只显示命令。确认框展示完整命令，以升级后的版本判定成败，输出不进日志。见 [适配规范 §7](agent-adapters.md#7-进程安装与探测) |
| 认证 | 官方 CLI | 官方 CLI | 官方 CLI | 用户在目标机的官方程序中登录或完成提供方配置 |
| 复制对话存储路径 | ◐ | ✓ | ✓ | Claude 通过只读 SDK 会话信息和官方目录布局确认唯一文件。 |
| Persistent thread recovery (`threadRecovery`) | — | ✓ | — | Before sending with a changed model, reconnect an idle persistent thread by ID. Effort-only changes do not reconnect. Manual retry requires an interrupted turn without output. Active goals, background tasks and temporary conversations cannot be released. |
| 模型速度档位 | ◐ | ✓ | — | 结构化会话读取模型的 `serviceTiers`，发送所选档位 ID。Claude 仅 SDK 对话提供：`supportsFastMode` 的模型给出 `fast` 档，经用户确认费用后通过 SDK `settings.fastMode` 或 `applyFlagSettings` 生效，默认关闭。SDK 回报未生效时在对话中提示原因 |
| 离开回顾（`terminalChatRecap`） | ◐ | — | — | 仅 Claude 终端聊天。按位置显示 CLI 写入的 away_summary，不生成或推测内容，SDK 不展示。 |
| 终端快速模式（`terminalFastMode`） | ◐ | — | — | Claude 终端聊天在 CLI 2.1.280 及以上且模型目录声明 `supportsFastMode`，或整份目录都缺少此字段（旧缓存、别名表）时提供[速度切换](https://code.claude.com/docs/en/fast-mode)。仅在空闲 Hook 且 `term.chatRead.fastModeCommand` 有效时经用户确认提交 [`/fast on/off`](https://code.claude.com/docs/en/commands)。CLI 决定可用性、计费和保存范围，`fastMode` 取本次主会话的命令回执。 |
| 归档 / 恢复 | ✓ | ✓ | ✓ | Claude 的终端、终端聊天和 SDK 模式均支持。Claude 和 pi 的归档标记由目标机 daemon 保存，不改写会话文件。 |
| 永久删除（仅桌面） | ◐ | ✓ | ✗ | Claude 仅 SDK 模式支持，终端和终端聊天可归档。pi RPC 文档没有删除命令。 |
| 重命名 | ◐ | ✓ | ✓ | Claude 在原终端使用 `/rename` 持久改名，SDK 模式支持 `thread/name/set`。pi 使用 `set_session_name`。QingCode 新建的 pi 持久结构化对话在首轮成功后用同一模型额外请求一次简短标题，手动名称优先。 |
| 创建终端分支时持久化名称 | ✓ | — | ✓ | Claude 2.1.76 起、pi 0.78.0 起使用 CLI `--name`（`terminalForkNameSince`）。Codex 的交互式 `fork` 没有对应启动参数 |
| 分支（fork） | ◐ | ✓ | ✓ | Claude 支持终端分支。CLI 启动期间，终端聊天即可只读翻阅分支创建时已保存的来源历史，CLI 确认新会话后开放输入，随后切到 CLI 写出的分支记录。从较早的回复分支（`terminalForkFromReply`）时，只继承到该回复为止的历史。pi 通过公开会话头识别分支来源，并向两端同步。 |
| 电脑版侧聊 | ◐ | ✓ | ✓ | 均保存为普通对话，关闭后可重新打开，删除与普通对话相同（pi 为归档）。pi 使用官方 RPC `fork` 或 `clone`。Claude 和 pi 在主聊首轮未结束时附带摘录。 |
| 编辑重发 | ◐ | ✓ | ✓ | 三种 Agent 仅允许从已确认的轮次开场消息重发。Codex 的 `thread/revert` 只能回退整轮，轮内引导不提供重发入口。pi 使用扩展的 `ctx.navigateTree`。Claude SDK 通过 `resumeSessionAt` 保留到所选轮次之前的消息。刚发出就中断且确认未保存的消息可直接替换。目标声明 `claudeFirstTurnReset` 时，已保存的首轮可以在原 QingCode 对话内换用空白的 Claude 原生会话，旧记录保留在 Claude 存储中。旧目标无法回退时保留编辑稿，不追加消息。 |
| 文件快照和回滚（仅桌面） | ◐ | ✓ | ✓ | Git 工作区由目标服务独立保存快照。须有明确的轮次映射。Claude SDK 优先使用 rewindFiles，终端聊天仅支持可核对的文本提交。 |
| 等待唤醒 | ◐ | — | — | Claude SDK 和终端 Hook 识别已成功设置的唤醒，延后空闲回收和自动升级。Codex 的活跃目标单独参与忙闲判断。 |
| 搜索对话正文 | ✓ | ✓ | ✓ | 新版 daemon 只读扫描已信任项目的会话文件，包含已归档对话。 |
| Git workspace markers | ✓ | ✓ | ✓ | The target reads the conversation directory via `git.workspaceInfo`. No agent session or remote is required. |
| 稍后处理、工作区合入状态 | ✓ | ✓ | ✓ | 由目标机声明能力。合入状态只在桌面独立工作区列表按需读取本地 Git 引用。 |
| 手机提前加载历史 | ◐ | ✓ | ✗ | 仅已连接的结构化对话。pi 读取历史可能启动进程。 |
| 流式正文、思考 | ◐ | ✓ | ✓ | |
| 工具卡片 | ◐ | ◐ | ◐ | Claude 终端聊天按会话记录显示命令、文件变更和通用工具卡片。其他 Agent 的命令、改文件、子代理、压缩有专用展示。动态工具及 MCP 调用可展开查看状态和文本结果。pi 的历史保留工具文本，shell 使用原生部分输出和可用的退出码。桌面主聊、侧聊和手机共用工作过程分组 |
| 文件 diff | ◐ | ✓ | ◐ | pi 优先使用原生补丁，缺少补丁时按参数生成预览。 |
| 计划 / TODO | ◐ | ✓ | — | Claude 终端使用 CLI，SDK 映射计划工具。 |
| 中断 | ◐ | ✓ | ✓ | Claude 终端聊天以 Esc 中断，CLI 可能把原提示词放回输入框，pi 先清队列。 |
| 结构化消息送达确认 | ✓ | ✓ | ✓ | RPC 回包或同一消息 ID 的正式回显可确认。Claude SDK 入队后通知开始，Codex 使用 clientId，pi 开始预览早于原生 prompt 受理，须等回包、正式用户条目或成功结束。原生 prompt 明确拒绝时保留草稿。目标服务对同一会话的 turn/start 按消息 UUID 去重，保留 2 分钟，最多 1024 条。送达只表示已受理。 |
| 运行中错误与重试提示 | ◐ | ◐ | ✓ | Claude 终端在 CLI 内展示，SDK 对话显示重试、拒答后更换模型和 Hook 提醒。pi 使用原生 `auto_retry_start` / `auto_retry_end`。 |
| 引导（steer） | ◐ | ✓ | ✓ | pi 的原生 `steer` 接受技能和提示模板。 In Claude SDK conversations, a pending steer moves foreground commands and subagents to the background so Claude can read it, except in temporary side chats. Codex and pi read it when the running tool returns. |
| 轮次外运行 | ◐ | ✓ | ✓ | Claude SDK 对话在后台任务结束后自行续跑时，显示为独立轮次。pi 扩展触发或队列续跑显示为独立轮次。 |
| 审批 | ◐ | ✓ | — | Claude 支持原生审批、终端聊天审批卡片和 SDK 审批卡片。SDK 标明不可长期允许的请求只提供单次允许。pi 扩展可把命令确认为提问。 |
| pi 扩展展示 | — | — | ◐ | 官方 RPC 状态、文本组件及标为可见的自定义消息。输入框前后随扩展状态更新 |
| Agent 提问 | ◐ | ✓ | ✓ | Claude 支持原终端、终端聊天和 SDK 提问卡片，pi 使用扩展对话框。 |
| 异步提问 | — | ✓ | — | 按消息里的结构化问题展示，轮次结束后仍可向原对话发送答案，改发普通消息或点「跳过」视为不再回答此前的题 |
| 会话目标 | — | ✓ | — | Codex 的稳定 `thread/goal/*`。目标需要持久会话 |
| QingCode 项目 CLI | ✓ | ✓ | ◐ | 由电脑按 SSH 连接授权并把 `qingcode-cli` Skill 安装到 Agent 官方用户级技能目录，Agent 通过当前会话的 CLI 前缀读取帮助。pi 临时会话按 `ephemeralNoTools` 跳过调用上下文，主聊和侧聊可用。 |
| MCP elicitation | ◐ | ✓ | — | Claude 在终端或 SDK 提问卡片回答。 |
| MCP 状态 | ◐ | ✓ | ◐ | Codex 用 `mcpServerStatus/list`。pi 借用已就绪的空闲会话读取原生 `/mcp`。 |
| MCP 单服务操作 | ◐ | — | — |  |
| MCP 重新加载（仅桌面） | ✗ | ◐ | — | 支持的本机或 SSH 目标由用户确认后重新加载已运行 Codex 进程的 MCP 配置。Claude 和 Codex 的配置与认证均由目标上的官方程序处理 |
| 已安装的 Agent 插件（仅桌面） | — | ◐ | — | 用户在设置主动读取时，通过 `plugin/installed` 查询已运行 Codex 的插件名、有效启用状态、版本和来源 |
| 访问模式 | ✓ | ✓ | — | 结构化对话支持请求批准、替我批准、完全访问。Claude 终端聊天用 [Shift+Tab](https://code.claude.com/docs/en/permission-modes#switch-permission-modes) 切换档位，以 CLI 底栏为准。电脑和手机均提供请求批准、替我批准（CLI auto）和完全访问。自动接受编辑和计划模式在 CLI 中切换，生效后仍显示实际档位。完全访问需要二次确认。当前 CLI 启动时未开放的，`term.chatRead.fullAccess` 为 `restart` 时由用户确认后重启本会话开放（`terminalFullAccessRestart`），旧服务或 root 目标不提供重启。仅支持 `terminalPermissionCycle` 和 `term.chatRead.permissionCycle` 的会话提供切换。 |
| plan 模式 | ◐ | ✗ | — | Claude 使用 CLI 或 SDK 的计划模式。Codex 对应接口是实验性的。 |
| 模型、推理强度 | ✓ | ✓ | ✓ | Claude 终端聊天从 [SessionStart](https://code.claude.com/docs/en/hooks#sessionstart) 和主会话记录读取模型。桌面和手机复用目标模型缓存或官方别名，根据 `term.chatRead.modelIds` 决定能否提交完整模型 ID。支持 `terminalEffortPicker` 和 `term.chatRead.effortPicker` 时，可用 `/effort` 打开 [CLI 思考强度面板](https://code.claude.com/docs/en/model-config)。目标声明 `terminalEffortCommand` 且 `term.chatRead.effortCommand` 为真时，点选档位直接提交 `/effort <档位>`，CLI 会把它存为该模型新会话的默认档位，`max` 仅本次会话。支持 `terminalCommandPicker` 且 `term.chatRead.commandPicker` 为真时，两端可在模型菜单按模型提供的档位选择思考强度、确认或取消重读历史，档位取主会话 Hook 的 `effort.level`、本次会话的命令回执（含 `/effort status`）、启动画面输入框旁的档位标记（daemon 在首次输入前从终端输出识别）或 CLI 的当前读数。从聊天切换模型成功后，CLI 2.1.304 及以上且 `term.chatRead.effortStatus` 有效时，在同一空闲终端提交一次[只读档位查询](https://code.claude.com/docs/en/model-config#send-no-effort-level)，以当前回执为准。换模型后不使用启动横幅补读。没有读数时可主动打开原生强度面板查看初始档位。仅用于显示的屏幕读数按 `term.chatRead.effortRevision` 更新，旧目标沿用输入版本。终端聊天用主会话的本地命令成功回执显示模型与强度切换记录。pi 启动时可离线读取模型和默认推理强度。正式会话就绪后补齐扩展模型，同一个运行进程的完整模型表可供两端复用 15 秒 |
| 图片、@ 文件 | ◐ | ✓ | ◐ | Claude 终端聊天通过 `terminalChatImages` 按需读取已发送图片，按本页实际返回的内嵌图片提供预览。旧目标只显示数量。pi 不接收 http 图片 |
| 工具步骤中的图片 | ✓ | ✓ | ✓ | 读取的图片只传路径，由客户端按需加载：Codex 取 `imageView.path`，Claude 取 `Read` 的 `file_path`，pi 取 `read` 的 `path`。工具返回的图片在 Codex 中随 MCP 结果和 `inputImage` 到达，Claude SDK 与 pi 由 server 转成 `inputImage`，超出体积或数量上限时改为 `imageOmitted`。Claude 终端聊天不传工具返回的图片。Codex 的 `imageGeneration` 优先用内嵌结果，没有时读 `savedPath` |
| 技能 | ◐ | ✓ | ✓ | Claude 终端聊天支持项目和用户技能选择与单行参数，SDK 支持技能选择，自定义配置目录还没有会话时扫描目录列出。Codex 支持用户、项目、系统、管理员范围。pi 使用 `get_commands`，项目还没有运行中的会话时先列出已读到的用户级技能。 |
| `.agents/skills` 技能（`agentsSkillsSince`） | ◐ | ✓ | ✓ | 读取项目的 `.agents/skills`（从当前目录到 Git 仓库根）和用户的 `~/.agents/skills`。Codex 和 pi 由官方程序自行读取，pi 的项目技能需先在 pi 中信任项目。Claude CLI 只读 `.claude/skills`，由 QingCode 启动时，server 在 `~/.qingcode/claude-agents-skills` 生成只含技能链接的本地插件，经官方 `--plugin-dir`（终端）或 `plugins`（SDK）加载，调用名为 `/agents:技能名`。`.claude` 中已有的同名技能不重复加载，`.agents` 里的 hooks 等其他文件不交给 Claude。需要 CLI 2.1.356 及以上，新增技能从下次启动生效。项目带有这类技能时不领取跨项目预热的 CLI。用户自行启动的 `claude` 不受影响。 |
| 项目附加目录 | ◐ | ◐ | ✓ | Codex 每轮并入 `workspaceWrite` 可写目录。pi 用 `--skill` 和 `--append-system-prompt`。见 [T54](tasks/T54-project-extra-dirs.md)。 |
| 原生斜杠命令列表 | ◐ | ◐ | ✓ | Claude 终端聊天内置常用命令，SDK 从活动会话读取命令，pi 从运行中会话读取，Codex 使用本地命令表。 |
| 下一条提示词建议 | ◐ | ◐ | ◐ | Codex CLI 0.172.0 起有实验接口 `thread/sample`，默认关闭。pi 接收已启用扩展的公开 RPC 建议。 |
| 终端聊天（`terminalChat`） | ✓ | — | — | 在同一官方 CLI 终端中切换聊天和终端。按 `TermInfo.terminalChat` 与会话 ID 显示入口，通过 `term.chatRead` 增量读取 JSONL，`term.chatInput` 向原 PTY 提交。首次打开或游标失效时客户端带 `quick` 只取最近一小页，随后在后台向前补读，旧目标忽略该参数。此视图不启动 SDK。 |
| 终端聊天审批与回答（`terminalChatDecisions`） | ◐ | — | — | 本项目对 CLI 2.1.331 及以上启用。需有 `term.chatRead.decision` 且主会话 Hook 和当前可见菜单匹配。支持用户点选工具审批、Auto 模式提示、AskUserQuestion 单选、多选、切题、提交和自定义回答，以及计划审批、续接旧会话时的恢复方式菜单和切换模型或思考强度时的重读历史确认。CLI 自行弹出的其他菜单只读显示原文。MCP elicitation、子任务和未识别的界面由用户在 CLI 操作。审批 Hook 缺失或被其他事件盖过时，客户端按屏幕上的完整审批面板显示只读内容并提供「在终端审批」。 |
| 终端聊天更新（`terminalChatEvents`） | ◐ | — | — | `term.chatRead.chatEvents` 有效时，文件变化通知触发按游标补读，定时轮询兜底。CLI 2.1.152 及以上经 `MessageDisplay` Hook 逐批上报正在生成的回复，`term.chatRead.liveReply` 在写入会话文件前提供这段正文（已在 2.1.347 实测）。没有该字段时，客户端可从同一 PTY 展示短暂回复预览。用户主动打开的命令面板也取自 PTY，历史始终取自会话文件。 |
| 终端草稿暂存（`terminalPromptStash`） | ◐ | — | — | Claude CLI 2.1.331 及以上、`term.chatRead.stashPrompt` 有效时，用户发送或排队自动发送普通消息、技能或 `/compact` 可通过 [Ctrl+S](https://code.claude.com/docs/en/interactive-mode) 暂存原终端草稿。`clearSentPrompt` 有效且内容与已发消息一致（含图片占位编号）时改用 Ctrl+C 清除，切换模型、权限和其他命令前同样可以清除。提交后由 CLI 自动恢复。只在主会话空闲、画面和输入版本一致且没有其他暂存时使用。 |
| 终端发送核对（`terminalDeliveryCheck`） | ◐ | — | — | `term.chatRead.deliveryCheck` 有效且发送前有完整游标时，按本次提交事件和唯一新增的用户记录核对正文与图片数量。发送前先追读到文件末尾。旧目标、首条消息前尚无记录、CLI 正在写半行，或整页重读后无法界定新记录时只确认提交。 |
| 终端聊天技能（`terminalChatSkills`） | ◐ | — | — | 由目标按需扫描当前目录及用户配置下的技能和自定义命令。终端启动前，新对话页用 `skills/list` 取得同一范围的技能，不启动 Claude。仅在空闲时（含插入中断后）向 CLI 提交已发现的可调用项，排除内置保留命令。技能条目声明 `multilineArgs` 时参数可以换行，目标将技能名与参数分开粘贴，避免 CLI 折叠整条输入后不再执行技能。技能带图片或文件时，客户端把附件写成参数里的 `@"路径"`，CLI 2.1.356 实测会读取其中的图片。插件、附加目录和运行时覆盖以原 CLI 为准。目标在 `term.chatRead` 声明 `pathMessages` 时，以 `/目录/文件` 这类路径开头的正文按普通消息处理。 |
| 终端聊天排队（`terminalChatQueue`、`terminalSharedQueue`） | ◐ | — | — | 支持正文、引用和已上传附件。新版目标按终端会话保存队列及主轮标识，电脑和手机按版本领取，主轮正常结束后逐条自动发送，聊天隐藏或退到后台时由仍连着终端的一端代发，`term.activity` 与 `term.list` 的 `chatQueue` 摘要让未打开该聊天的电脑接手。声明 `skillDelivery` 的队列也可保存已发现的技能调用，提交前重新核对。目标在技能写出回车时新建轮次标识，后面的消息在技能结束后继续发送。声明 `compactDelivery` 的队列可保存 `/compact`，压缩期间保留原轮标识，完成后继续发送。恢复会话或中断后直接压缩时没有原轮，目标在写出 `/compact` 时新建标识，压缩期间排队的消息同样在完成后发送。轮次无法核对时，终端就绪后可从队首手动发送。回车未确认或领取超时后须核对内容，删除或修改后方可再发。 |
| 终端聊天引导与插入（`terminalChatSteer`、`terminalChatInsert`） | ◐ | — | — | 已知 CLI 版本至少 2.1.275，需绑定当前主轮、完整转录游标和空提示符。引导接受纯文本并核对 CLI 入队。目标声明 `steerImages` 时，队列行也可引导带图片的消息：同一发送 ID 先逐张粘贴图片再写正文，按入队正文开头的 `[Image #N]` 占位个数和其后的正文核对。插入等待中断后再发。目标声明 `clearRestoredPrompt` 时，可核对并清除本次中断造成的纯文本回填。队列行可插入带图片的消息。已发现的技能插入时，中断并确认空闲后按技能提交。CLI 运行中只排队以 `/技能名` 开头的输入，所以队列行引导技能时改写成「请使用 /技能名 参数」的普通正文，由 Claude 决定是否调用。目标须在技能条目声明 `modelInvocable: true`，设了 `disable-model-invocation` 的技能和旧服务仍不能引导。新版共享队列支持单条领取，旧共享队列须只有一条消息。引导粘贴后未提交的归属 30 秒后释放，不阻塞停止。 |
| 终端临时提问（`terminalSideQuestion`） | ◐ | — | — | 本项目对 Claude CLI 2.1.331 及以上、`term.chatRead.sideQuestion` 且主会话 Hook 空闲的目标提供 [`/btw 问题`](https://code.claude.com/docs/en/commands)。仅发起端临时显示本次面板，关闭操作只发 Esc。对话历史不加入该问题，不提供 SDK 多轮侧聊。 |
| 终端聊天历史操作（`terminalRewindPicker`） | ◐ | — | — | 未截断的普通用户文字可编辑后重发。目标声明 `rewindTo`（CLI 2.1.348 起）且输入框为空时，先经原生回退菜单把对话恢复到该消息之前，不恢复代码。CLI 已撤回并退回输入框的原消息可直接替换。无法回退时保留修改，不发送。出现中断记录后可继续。从最近一轮分支由原生 CLI 续接完整会话，从较早的回复分支见「分支」一行，编辑区也可打开原生回退菜单，由用户决定恢复范围。 |
| 回复模型标记 | ◐ | ◐ | ◐ | 从 Claude CLI 的 assistant 记录、Claude SDK、pi 或结构化消息本身读取。回复操作菜单将可识别的 Claude ID 显示为选择器使用的简称。缺少模型记录时省略。 |
| 聊天内查找 | ✓ | ✓ | ✓ | 客户端支持查找消息正文和定位引文来源。 |
| 终端对话模式（`terminalMode`） | ✓ | ✓ | ✓ | 在 daemon 托管的终端里运行用户自己的官方交互式 CLI，按「连接 × Agent」设置默认对话方式。Claude 用 `--session-id` 预设会话 id，分支用 `--resume <id> --fork-session`；Codex 用 `resume`、`fork` 子命令，新建与分支时无法预设 id，终端转对话按目录和启动时间经 `thread/list` 匹配；pi 用 `--session-id`、`--session`、`--fork`，分支后无法预设 id。终端里换会话后的跟随：Claude 经 `SessionStart` Hook、pi 经 `--extension` 加载的上报扩展即时跟随；Codex 无不改配置的 Hook，由电脑按 `thread/list` 的 `cli` 来源推断，同目录多个 Codex 终端时不跟随（[Agent 适配规范 §2.4](agent-adapters.md)）。自动化输入的边界见 [Agent 适配规范 §2.2](agent-adapters.md#22-终端对话模式)。电脑与手机入口见[双端能力对齐](client-capabilities.md)，验收见 [T52](tasks/T52-agent-terminal-mode.md) |
| 子代理 | ◐ | ✓ | ✗ | Claude 终端聊天在支持 `terminalSubagents` 的目标上按 `subagentCursor` 跟踪当前会话的子任务、活动和结果。后台启动回执只说明已派出。使用 SubagentHandback 的子任务收到同一调用的成功回执后才显示完成及报告。缺少明确关联时保留原工具卡片。 |
| 后台任务 | ◐ | ◐ | ✗ | Codex 0.172.0 起默认协商实验能力，可列出及停止后台终端，按目标可关闭。Claude SDK 对话可逐项停止。Claude 终端由 `TermAgentStatus.backgroundTasks` 报告本轮结束后仍在运行的任务数（不含 Artifact 更新监听），CLI 2.1.353 起终端聊天空闲时可停止后台命令（`terminalStopTaskSince`），其余情况到终端操作。pi 的官方 RPC 没有后台任务列表与停止接口。 |
| 手动压缩 | ◐ | ✓ | ✓ | Claude 在终端或 SDK 对话中使用 `/compact`，终端聊天运行中可排队。Claude SDK 对话和 pi 可填写保留重点。SDK 对话不接受 `/clear`、`/reset`，这类命令会更换会话 ID，请新建对话。 |
| 工具调用次数 | ✓ | ✓ | ✓ | 以已加载的调用条目 ID 去重，按整段对话统计，历史未读完时注明只含已加载部分。命令、修改文件和子代理调用各自单列，其余按条目类型和工具名分组，保留具体工具名。失败和中断取同一调用最后一次上报的状态，计入总次数。Claude 终端聊天缺少本轮提问时只列已加载记录。调用次数不用于推算 Token。 |
| Context compaction row | ✓ | ✓ | ✓ | Covers automatic compaction. Claude reads the token counts from the SDK `compact_boundary` event or the session file, for SDK chats and terminal chat alike. pi reports them in `compaction_end`, but its history keeps only the size before compaction, so reopened chats show the row without counts. Codex reports none: clients derive them from `thread/tokenUsage/updated` while the item is running, so they are missing from history the client did not watch live. |
| 上下文占用分类（`contextBreakdown`） | ◐ | — | — | Claude SDK 对话经 `qingcode/contextUsage/read` 调用 SDK 的 `getContextUsage`，固定用 `summary`，不额外请求计数接口，也不为此启动会话。转发分类名称和 token 数，以及 MCP 服务、记忆文件等占用最多的 5 项。SDK 启用自动压缩并明确给出窗口内的阈值时，随同一响应返回可选的 `autoCompactThreshold`。终端聊天、Codex 和 pi 没有对应接口 |
| Token 速度（`tokenSpeed`） | ◐ | ◐ | ◐ | 仅结构化对话。Codex 优先使用正文 `contentTokenCount`，单段缺失时尝试使用本次调用扣除推理的输出。Claude SDK 按主消息合并用量，包括工具参数。下发思考原文时计入思考，未下发时扣除 `output_tokens_details.thinking_tokens`，缺少该计数的片段舍弃。pi 读取 assistant 消息用量，可能包括思考和工具参数。中间计数只有部分 pi 提供方会给，Codex 和 Claude 通常按已完成片段显示平均值。Claude 终端聊天缺少可靠的流式计时，不显示。 |
| 会话累计用量 | ◐ | ✓ | ✓ | Codex 使用 `tokenUsage.total`。Claude SDK 按[官方统计口径](https://code.claude.com/docs/en/agent-sdk/cost-tracking#track-costs-in-streaming-input-mode)合并最新 `modelUsage` 的各模型计数，费用取最新 `total_cost_usd`，不跨轮相加。pi 取 `get_session_stats`。费用仅在返回估算值时显示，账号额度另计 |
| 上下文占用 | ◐ | ✓ | ✓ | Claude 为估算。终端聊天（`terminalChatUsage`）通过 `term.chatRead.tokenUsage` 读取主会话最近一次请求的 token 分项，百分比与 CLI 状态栏一致，按输入 token 除以自动压缩窗口计算。状态栏已转发时用它反推的窗口，否则默认在 400K 附近压缩的 1M 模型按 400K 估算（CLI 2.1.334 起），其余按内置模型窗口，未知窗口不提供百分比。pi 用 `get_session_stats` 补读，每会话至少间隔 2 分钟 |
| Account details and manual login or logout | ✓ | ✓ | ◐ | `accountScope` is target for Claude and Codex, provider for pi. Only show fields supplied by the official status check. The user enters commands in a dedicated target terminal. Pi needs a provider ID for status. See [§3.2](agent-adapters.md#32-认证归属). |
| 换号检测与空闲重启 | — | ◐ | — | 桌面本机和 SSH 目标通过 `codex.accountSync` 比较官方账号，用户确认后重启。旧版目标隐藏提示。 |
| 账号额度 | ◐ | ✓ | ◐ | Claude 接收官方 CLI 状态栏和运行中 SDK 限额事件，Codex 用 app-server。pi 的 `openCodeGoQuota` 仅支持 OpenCode Go，打开详情、手动刷新或界面可见且目标 Pi 活跃时按设定间隔查询 5 小时、每周、每月窗口，其他提供方保留会话用量。 |
| 限额重置后继续 | ◐ | ◐ | — | 目标声明 `schedule.capabilities.limitContinuation`，Codex 与 Claude SDK 的持久对话按该轮官方重置时间逐次确认。两端可取消，目标等空闲后发送一次。Codex 同一配置的耗尽窗口推迟重置后须重新确认。见 [T70](tasks/T70-resume-after-limit.md)。 |
| 回复中显示网页 | ✓ | ◐ | ✓ | 电脑在对话的第一条消息后告诉 Agent 引用格式，可在设置中关闭。Claude 终端和终端聊天不附说明，也不保存网页副本。见 [T60](tasks/T60-visual-enhancements.md) |
| 发起其他对话 | ◐ | ◐ | — | 用户按对话开启后，Agent 用 `qn chat` 在同一目标新建 Codex 或 Claude SDK 对话并读取结果。Claude 终端和终端聊天不支持，pi 没有逐次审批，不参与。见 [T84](tasks/T84-agent-chat-collaboration.md) |
| 单次定时发送 | ◐ | ◐ | ◐ | 桌面目标声明 `schedule.capabilities.once` 后可在已有持久对话设置，或在提示词任务中选择运行一次。Claude 仅限 SDK，旧任务缺少驱动授权时须重新保存。pi 走官方 RPC。见 [T76](tasks/T76-one-off-schedule.md)。 |
| 目标机历史用量报表 | ✓ | ✓ | ✓ | 桌面标题栏、主聊、侧聊和手机的用量详情按目标机和 Agent 优先读取 ccusage。读取不可用时可显示已导入的逐日 JSON。报表数据范围由目标机历史决定。见 [T42](tasks/T42-offline-tool-plugins.md#ccusage-逐日报表) |

表中结论来自代码与单测，没有逐项实机验证。

## 3. 交互请求的映射

结构化对话的提问类请求走以下方法。Claude 终端聊天通过 `term.chatInput` 的 `respond` 动作将用户的选择送到原 PTY，成功后用 AskUserQuestion 的结构化回执展示问题和答案。SDK 在对话中回答。

| 来源 | 请求 | 跳过或拒绝时的回复 |
|---|---|---|
| Claude SDK 的 AskUserQuestion | `item/tool/requestUserInput` | 返回用户未提供回答 |
| Claude SDK 的 MCP elicitation | `mcpServer/elicitation/request` | 拒绝或取消 |
| Codex 提问 | `item/tool/requestUserInput` | 空 `answers` |
| Codex 异步提问 | 回答走 `turn/steer`，空闲时走 `turn/start` | 不通知 Codex，由 daemon 的 `thread.attention.dismiss` 记录 |
| pi 扩展对话框 | 同上 | `extension_ui_response {cancelled: true}` |
| Codex 的 MCP elicitation | `mcpServer/elicitation/request` | `{action: 'decline'}`（手机“拒绝并中断”为 `cancel`） |

- pi 对话框带 `timeout` 时，到时撤掉卡片，由 pi 按默认值收场。停止轮次、轮次结束、进程关闭也会撤掉卡片。
- 会话建好之前或分支用临时进程里发生的 pi 对话框没有可展示的会话，直接取消并记日志。
- `editor` 回答首尾的空白会被去掉。

## 4. 兼容旧版 server

目标机上的 server 可能暂时是旧版（有活动会话时不会被替换）。旧版缺少 Claude、pi 重命名时返回 `-32601`，两端退回只在本机记录名称；删除直接显示错误。
