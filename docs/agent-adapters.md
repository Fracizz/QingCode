# Agent 适配规范（Codex / Claude / 后续 Agent）

> 状态：v1（2026-11-26）。适用于 `packages/server` 内所有 Agent host / bridge、`packages/codex-client`、桌面端与手机端涉及 Agent 的界面。
> 与 `docs/mvp.md` 冲突时，**合规条款以本文为准**，功能与接口以 mvp 为准；发现冲突须报告总管，不得自行绕过。
> 各 Agent 已接入哪些能力见 [能力矩阵](agent-capabilities.md)。
> 依据：各厂商官方文档（见 §9），并参考 t3code（pingdotgg/t3code）`AGENTS.md` 与 `docs/internals/03_providers.md` 的适配约束。本文不是法律意见。

## 0. 一句话

**QingCode Next 驱动用户在目标机上安装并预先完成认证的官方 Agent（Claude、Codex 或 pi）。** 不碰凭据、不冒充官方客户端、不调用私有接口、不替用户做决定、不帮任何人绕过限额。

## 1. 红线（违反任一条不得合入）

| # | 禁止 | 原因 |
|---|---|---|
| R1 | 读取、复制、上传、缓存、解析任何 Agent 凭据：`~/.codex/auth.json`、`%USERPROFILE%\.claude\.credentials.json`、系统钥匙串、`CLAUDE_CODE_OAUTH_TOKEN` 等 | Anthropic："developers may not collect, store, or intermediate Claude.ai credentials or session tokens"；OpenAI：auth.json 等同密码 |
| R2 | 自己实现或代理厂商登录流程（OAuth、设备码、token 刷新）；在自家界面提供"用 Claude.ai / ChatGPT 账号登录" | Anthropic 不允许第三方提供 Claude.ai 登录；OpenAI："App-server authentication has never been permitted for commercial or hosted services"，SIWC 仅限受邀伙伴 |
| R3 | 直接调用厂商私有 HTTP 接口（ChatGPT backend、claude.ai 内部 API、用量/额度抓取接口等），或解析 Agent 的私有存储来"补功能" | 只允许官方公开协议（§2）；t3code 同样禁止"private vendor RPC or HTTP calls, and readers for a vendor CLI's credentials" |
| R4 | 伪造客户端身份：`clientInfo.name` 用 `codex_vscode`/`codex_cli_rs` 等官方名，伪造 User-Agent、伪造 Claude Code 指纹/请求头 | Codex 用 `clientInfo.name` 归属合规日志；冒充即身份欺骗 |
| R5 | 修改、打补丁、反编译、替换官方可执行文件，或打包分发 `claude`/`codex` 二进制 | Anthropic 仅豁免"unmodified Claude Code binary"；预装/内置 Claude Code 需另签商业条款 |
| R6 | 多账号轮换、自动切号、共享账号池、把一个账号的额度提供给他人（含经手机网关给第三方用） | 双方条款均禁止共享凭据、规避限额；Anthropic AUP 明确禁止"route requests through consumer subscriptions" |
| R7 | 自动应答审批、伪造 Agent 不支持的权限模式、默认 `bypassPermissions`/`--dangerously-*` | t3code："Never emulate missing permission modes… do not fake a mode by auto-answering approvals" |
| R8 | 为绕过沙箱/审批把文件复制进项目目录、改写 Agent 配置文件（`~/.codex/config.toml`、`~/.claude/settings.json`）来放权 | 规避安全措施 |
| R9 | 后台探测（版本、可用性、额度）时开启会话、启动 MCP、触发 hooks 或登录流程 | t3code 同条；后台无意中消耗额度/触发风控。例外：Claude 订阅额度可运行官方 CLI 本地命令 `/usage`，条件见 §4 |
| R10 | 产品、功能、图标使用 "Claude Code"、"Codex" 作为自有名称或仿制其视觉 | 商标/品牌规则（§5） |
| R11 | 日志、错误报告、遥测中出现 token、API key、完整 prompt 以外的凭据字段 | 已有 `redact()`，新增日志点必须走它 |

## 2. 允许的接入方式（白名单）

本仓库只能基于厂商官方公开且适用于当前集成场景的能力开发。Agent 接入使用下表的官方公开接口，新增接口须在 PR 中注明官方文档链接。官方未开放的能力暂不接入。

| Agent | 接口 | 说明 |
|---|---|---|
| Codex | `codex app-server`（JSON-RPC over **stdio**） | 只用 v2 稳定面；schema 来自 `codex app-server generate-ts / generate-json-schema`，固定在 `vendor/codex-protocol`，升级 codex 版本时重新生成 |
| Claude | `@anthropic-ai/claude-agent-sdk`（固定版本），`pathToClaudeCodeExecutable` 指向目标机**用户自己安装的未修改** `claude` | 不用 SDK 自带二进制（已在构建中排除）；备选为官方 `claude -p --output-format stream-json`，不得逆向其它私有协议 |
| pi | `pi --mode rpc`（官方 RPC 模式，JSONL over stdio；文档见 pi 包内 `docs/rpc.md`、`docs/rpc-commands.md`） | 驱动用户已安装的 pi；会话列表可只读解析其官方公开的会话格式（`docs/session-format.md`），不碰认证文件；pi 无审批机制，界面须如实标注，不得伪造审批 |
| 其他 | ACP（Agent Client Protocol）标准实现 | 严格按规范：不做 agent-id 特判、不加厂商私有扩展 |

禁止：WebSocket 等官方标注 experimental/unsupported 的传输（Codex WebSocket 传输明确 "experimental and unsupported"）；未开启前提下调用 experimental 方法。

**待迁移的存量实现**：Claude 撤回排队消息依赖 SDK 运行时提供、公开类型未声明的 `Query.cancelAsyncMessage`。方法缺失、返回 false、抛错或超时时退回公开的 `interrupt()` 加二次中断。后续改动不得新增对此方法的依赖，迁移以官方公开能力为准。见 [Claude 撤回实现](../packages/server/src/claude/withdraw.ts)。

## 3. 身份与认证

### 3.1 客户端身份

- Codex `initialize`：`clientInfo = { name: 'qingcode-next', title: 'QingCode Next', version: <应用版本> }`，**名称固定、全局唯一**，不随环境变化，不得使用官方客户端名。每条 stdio 连接只发一次 `initialize` + `initialized`，由 daemon 完成（已实现，客户端不得再发）。
- 默认**不声明** `capabilities.experimentalApi`。确需实验接口时：单独评审、注明方法名与官方说明、在 `codex.open` 结果里暴露开关，默认关。
- 若面向企业分发：先联系 OpenAI 加入 known clients list（官方文档要求）。
- Claude：不设置任何伪装请求头/User-Agent；SDK 与 CLI 自带的标识原样保留。

### 3.2 认证归属

- **用户在开始对话前按官方方式为目标机上的 Agent 完成认证**。Codex 用 `codex login`，或通过 app-server 的 `account/login/start` 在官方页面完成自用登录，见 §3.3。用户在官方 `claude` 中运行 `/login`，在官方 `pi` 中完成提供方配置。
- Claude 桥运行目标机上用户已登录的官方 CLI，由 CLI 使用已有登录状态和官方认证优先级。QingCode 界面不接收凭据，桥接层不检查 API key 或指定认证来源。见 [Claude Code 认证说明](https://code.claude.com/docs/en/authentication#authentication-precedence)。
- 进程环境：原样继承用户环境即可；**不得注入**用户未配置的凭据变量（`ANTHROPIC_API_KEY`、`OPENAI_API_KEY`、`CODEX_API_KEY`、`CLAUDE_CODE_OAUTH_TOKEN`、`ANTHROPIC_BASE_URL` 等），也不得把一个目标的环境变量带到另一个目标。
- 多账号只支持官方方式：用户自行设置 `CODEX_HOME` / `CLAUDE_CONFIG_DIR`（不要改 `HOME`，否则钥匙串路径失效）。QingCode 可以让用户为某目标指定这两个变量，但**不提供自动切换/轮换**（R6）。

### 3.3 分发形态与认证

| 分发形态 | Codex（ChatGPT 登录） |
|---|---|
| 个人/团队内部自用，驱动本人已登录的官方程序 | 可（OpenAI：本地/开源应用可继续使用） |
| 对外发布（开源下载） | 可，但官方建议迁移 SIWC |
| 商业产品 / 托管服务 / 帮他人使用 | **不允许**，须走 SIWC 伙伴计划 |

Claude 接入面向用户本人驱动目标机上已安装并登录的官方 CLI。手机网关只服务同一用户的设备。第三方分发和托管须遵守官方文档列出的适用范围。见 [Claude Code 法务与合规](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)和 [Agent SDK 说明](https://code.claude.com/docs/en/agent-sdk/overview)。

## 4. 用量、限额与并发

- 引导从桌面或手机对活动轮次发 `turn/steer`。pi 使用官方 `steer` RPC（安装包 `docs/rpc-commands.md`），收到原生用户消息事件后回显。Claude 使用 [Agent SDK 流式输入](https://code.claude.com/docs/en/agent-sdk/typescript#sdkusermessage) 的 `priority: 'next'`，根据 SDK 回显的用户消息 UUID 确认归属。本轮先结束时，Claude 可以在下一轮处理这条补充。
- 持久会话的引导归属保存在 QingCode daemon 状态目录的 `steering/`，只记录消息标识及轮次归属。临时会话只在内存记录。
- 运行中发送默认引导，桌面与手机各自保存设置，可改为排队或打断后发送。轮次已结束时按普通消息发送；压缩、审查轮次、斜杠命令、能力不支持或 Agent 拒绝时排队；送达结果未确认时保留草稿，不自动重发；打断失败时消息留在队首并暂停。引导不代答任何审批。
- 停止要撤掉尚未处理的排队消息。Claude 见 §2 的存量实现。持久会话声明 SDK `perTaskStopAffordance`，停止只中断当前轮，后台任务由用户逐个停止（`stopTask`）。pi 按官方 `docs/rpc-commands.md` 先 `clear_queue` 再 `abort`；旧版清不掉队列且有未送达引导时结束该持久会话进程。撤回而未回显的引导，客户端按未送达处理，不自动重发。
- 不由用户输入发起的运行要建立轮次：Claude 主代理的轮次外输出（`idle` 兜底见下条），pi 的 `agent_start` / `turn_start`（以 `agent_settled` 结束，见 pi 包内 `docs/json.md`）。
- Claude 设置官方环境变量 [`CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`](https://code.claude.com/docs/en/env-vars)，`session_state_changed` 的 `idle` 只结束 Claude 自行开始且未并入用户输入的轮次。
- 计划清单：Codex 原生 `turn/plan/updated`；Claude 由 `TodoWrite` / `TaskCreate` / `TaskUpdate` / `TaskList` 工具结果合成。历史里的后三者靠结果正文识别，正文格式官方未承诺，升级时复核。这些工具在部分模型上默认关闭，QingCode 不改工具集。
- Claude 文件回滚用公开的 [`enableFileCheckpointing` / `rewindFiles`](https://code.claude.com/docs/en/agent-sdk/file-checkpointing)：仅桌面，先试运行，用户确认后执行，有活动轮次时拒绝；进程不在时用 `resume` 启动且不发送任何输入。只跟踪 Write、Edit、NotebookEdit，界面须如实说明，对话不回退。
- 命令列表只读运行中的会话（Claude `supportedCommands()`、pi `get_commands`），不为读取它启动进程（R9）。

- 手动压缩只在用户确认后执行。Codex 用公开的 [`thread/compact/start`](https://developers.openai.com/codex/app-server)，Claude 用 [Agent SDK 的 `/compact`](https://code.claude.com/docs/en/agent-sdk/agent-loop) 且须由 `supportedCommands()` 声明，pi 用官方 RPC `compact`（随安装包提供的 `docs/rpc-commands.md`）。压缩减少上下文占用，已用账号额度不会恢复。
- Codex 目标与评审分别走稳定的 [`thread/goal/*` 和 `review/start`](https://learn.chatgpt.com/docs/app-server)。目标和评审均由用户显式操作，相关事件沿用对话回放。
- Claude 通过公开的 [`toolConfig.askUserQuestion.previewFormat`](https://code.claude.com/docs/en/agent-sdk/user-input#option-previews-typescript) 请求 Markdown 选项预览。当前会话 MCP 调用 [`reconnectMcpServer`、`toggleMcpServer`](https://code.claude.com/docs/en/agent-sdk/typescript#query) 由用户显式发起；任务归属及进度读 SDK 任务事件。
- pi 透过官方 RPC 显示扩展通知、重试和已运行会话的 `get_session_stats` 累计读数。压缩说明通过 `compact.customInstructions` 发送。MCP 登录仍由目标机的 pi 处理。参见 [pi RPC](https://github.com/earendil-works/pi/blob/v1.6.1/packages/coding-agent/docs/rpc-commands.md)。

- 额度只读官方接口：Codex `account/rateLimits/read` + `account/rateLimits/updated`。Claude 显示 SDK `rate_limit_event`、`result.total_cost_usd` 费用估算，以及官方 CLI 状态栏或 `/usage` 提供的订阅额度。
- Claude 订阅额度可由官方 CLI 本地命令 `/usage` 读取（R9 的限定例外）。客户端读取额度时，daemon 先返回缓存，再用 Agent SDK 流式输入在后台运行一次 `/usage`。读到后经 `account/rateLimits/updated` 推送，`limitId` 为 `claude-cli-usage`。每个配置目录 60 秒内最多运行一次，超时 20 秒。这个额度探测子进程不继承 `ANTHROPIC_API_KEY`，CLI 使用自己的 claude.ai 登录。不加载用户和项目设置（`settingSources: []`）及 MCP（`strictMcpConfig`），不落盘会话，`maxTurns: 1`。`supportedCommands()` 含 `usage` 且 `accountInfo()` 为第一方订阅登录时才发送命令，否则直接关闭。只采信零轮次、`local_command` 为 `usage` 的结果，从 `usage_report.rate_limits.limits` 取 `session` 与 `weekly_all`。该结构 SDK 标注为实验性，升级时复核。实测本地命令不调用模型，不消耗额度。界面注明额度来自 CLI 订阅账号。
- 账号总用量只读 Codex `account/usage/read`（不带 `threadId`，取 `summary` 与 `dailyUsageBuckets`）。该方法见 [Codex 0.172.0 官方 app-server 协议](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server-protocol/src/protocol/common.rs#L1423-L1437)及其 `generate-ts` 稳定面生成物（`vendor/codex-protocol/ts/v2/GetAccountTokenUsage*.ts`），不需要 `experimentalApi`。截至 2026-11-27，官方 app-server README 未单列此方法（`account/rateLimits/read` 同样未单列），依据为官方生成的 schema。只在 Codex 会话已打开且用户打开额度详情或点刷新时读取，同一目标 60 秒内最多一次，不为此启动 Agent（R9）。Claude、pi 没有对应的官方接口，不提供总用量。
- Codex `account/rateLimitResetCredit/consume`、`account/sendAddCreditsNudgeEmail` 等有副作用的账户方法：只能由用户显式点击触发，带确认框，禁止自动调用。
- 自动读取额度和账号总用量须满足界面可见，且同一目标的该 Agent 有运行中的轮次、运行中的后台任务，或最近 10 分钟内有上述活动结束。同一客户端对同一目标和 Agent 的自动额度查询间隔至少 60 秒。daemon 在接入时同步活动状态，并在轮次和后台任务变化时更新。打开历史、切换目标和回放旧事件不延长活动时间。空闲时沿用缓存并接收推送。用户手动刷新、重置卡兑换后补读，以及用户恢复操作时确认已到重置时间的限额，可按需读取。Claude 主动读取返回目标机缓存，并按上条规则在后台运行 CLI `/usage`。pi 没有账号额度接口。禁止为"保持在线""预热"发送空 turn 或心跳 prompt。实施与验收见 [T44](tasks/T44-idle-quota.md)。
- 触发限额（`usage_limit` / `rateLimitReachedType` 非空 / Claude 限额错误）时：**停止**、清晰告知重置时间；禁止自动重试风暴、禁止换号续跑。重试最多 1 次且需退避（≥ 官方给出的重置/`retry-after`）。
- 并发：同一目标同一 Agent 的并发 turn 数由用户操作产生，不做后台批量派发；任何"批量/定时自动发 prompt"功能都必须用户显式开启，并在 UI 标注会消耗其额度。注意 Anthropic："Advertised usage limits… assume ordinary, individual usage"。

## 5. 品牌与界面文案

- 允许：在 Agent 选择器/菜单中显示 "Codex"、"Claude"；"由 Claude 驱动"、"运行本机的 Claude Code"、"使用 Codex CLI" 这类**说明性**文字。
- 禁止：产品名、功能名、Logo 中含 "Claude Code"/"Anthropic"/"OpenAI"/"Codex"；仿制 Claude Code 的 ASCII Logo 或终端视觉；暗示官方合作或背书。
- Agent 图标用中性图形或厂商允许的标识方式，不直接使用厂商 Logo 作为自家按钮主视觉。
- 关于页需写明：QingCode Next 是第三方客户端，与 OpenAI、Anthropic 无隶属关系；所有用量计入用户自己的账号。

## 6. 审批与权限

- 审批请求原样透传：Codex 的 server request 与 decision 选项、Claude `canUseTool` 的 `suggestions`/`toolUseID` 不改写含义；每个请求都必须能被拒绝。
- 只能映射**Agent 原生支持**的决策（Claude：allow / allow+`updatedPermissions`(session) / deny / deny+interrupt）；不支持的模式在界面置灰并说明，不在 QingCode 里模拟。
- 默认权限：Codex 用其自身默认；Claude `permissionMode: 'default'`。提升到 `acceptEdits`/`bypassPermissions`/Codex `danger-full-access` 必须用户在会话内显式选择，且在输入框区域常驻标识。
- 多客户端（桌面+手机）同时在线时，"第一个响应生效"，不得由 server 代答。测试脚本（如 `test/claude-probe.mjs`）里的自动 accept 只允许存在于 `test/`，不得进入产品代码路径。

## 7. 进程、安装与探测

- 可执行文件只做**解析**（参数 → PATH → 常见安装目录），不自动下载、不自动安装、不自动升级。升级只提示用户用其原安装方式（npm / 官方安装器 / brew 等）执行。
- 例外：「设置 → Agent」在检测到未安装时提供用户确认后的一次性安装（`agent.install`，仅本机 IPC 与 SSH）。只运行 `npm install --global <官方包>@latest --registry=<官方源或 npmmirror 镜像>`，包名与源地址为常量（`packages/protocol/src/agentInstall.ts`），确认框展示完整命令；不改包内容、不打包分发二进制（R5）、不安装后自动登录或开会话（R2、R9）。npm 原始输出不进日志，只把裁剪后的错误行返回发起方。
- 安装检测只检查文件是否存在或运行官方 CLI 的 `--version`。认证状态由目标机在用户打开或刷新检测入口时查询，沿用对话的运行用户、程序路径、配置目录和环境。
- Codex 优先复用相同配置的现有 app-server，调用 [`account/read`](https://learn.chatgpt.com/docs/app-server#1-check-auth-state) 并设置 `refreshToken: false`，其余情况运行 [`codex login status`](https://learn.chatgpt.com/docs/developer-commands?surface=cli#codex-login)。Claude 2.1.268 及以上运行 [`claude auth status --json`](https://code.claude.com/docs/en/cli-reference#cli-commands)。pi 1.6.0 及以上按指定提供方运行 [`pi auth check --provider <id> --json --no-refresh --offline`](https://github.com/earendil-works/pi/blob/v1.6.1/packages/coding-agent/docs/cli.md#authentication-commands)。
- 认证检测不开会话、不发 prompt、不主动刷新 token。daemon 只返回状态枚举，CLI 原始输出不进日志。认证状态表示目标机上官方程序可见的配置。超时或不支持时显示「无法确认认证状态」。TLS 直连仅支持目标的默认程序和配置，自定义路径或目录须经本机 IPC 或 SSH。
- 子进程：stdio 管道、不经 shell（Windows `.cmd` 例外需转义，已实现）；daemon 退出时结束子进程；空闲会话按 mvp 规则关闭（Claude 30 分钟 `close()`）；有运行中的后台任务（SDK `background_tasks_changed`，不含 ambient）时不算空闲，会话与 daemon 保持运行。
- 版本固定：Agent SDK 版本、vendor schema 对应的 codex 版本写在 mvp 与本文 §8；升级时同步更新 schema 生成物与映射表并回归 e2e。

## 8. 新增或修改适配器检查清单（PR 必填）

1. 使用的协议/方法及官方文档链接（§2 白名单内）。
2. 是否触碰凭据、配置文件、私有存储？（必须为"否"）
3. `clientInfo` / 标识是否未变？是否新增 experimental 能力？
4. 审批：新工具/新请求类型如何映射，是否可拒绝？
5. 是否有自动发送 prompt、自动重试、自动审批？（默认必须为"否"）
6. 日志是否经 `redact()`；单测覆盖映射纯函数；用真实 Agent 录制的样例回放（t3code 同要求）。
7. 不支持的方法：返回 JSON-RPC `-32601`，并在适配器文档中写明"不支持"的决定（t3code："Every provider adapter needs a decision, even if the decision is 'not supported here'"）。
8. 界面文案过一遍 §5。

当前固定版本：codex-cli 0.172.0（vendor schema）、`@anthropic-ai/claude-agent-sdk@0.3.332`、验收用 Claude Code 2.1.331。

## 9. 现状核查（2026-11-26）

| 项 | 结论 |
|---|---|
| Codex `clientInfo.name = 'qingcode-next'`（`packages/server/src/codexHost.ts:374`） | 合规；建议补 `title` |
| 未声明 `experimentalApi` | 合规 |
| 代码中无读取 `auth.json` / `.credentials.json` / 钥匙串 | 合规 |
| Claude 使用目标机已装 `claude`，构建排除 SDK 原生二进制 | 合规（R5） |
| Claude `permissionMode: 'default'`，产品代码无自动审批 / bypass | 合规 |
| 额度来源 `account/rateLimits/read`、`rate_limit_event` | 合规 |
| 桌面和手机的 Codex 总用量来源 `account/usage/read`（稳定面，用户打开详情时读取，60 秒节流） | 合规 |
| 界面无 "Claude Code" 品牌字样 | 合规 |
| Claude 使用目标机官方 CLI 的已有登录状态 | 见 §3.2 |
| 手机网关可被他人配对使用 | 需在配对流程与文案中限定为本人设备（R6） |

## 10. 官方依据

- Anthropic Agent SDK 概览（认证、品牌）：https://code.claude.com/docs/en/agent-sdk/overview
- Anthropic Claude Code 法务与合规（凭据使用、内置 Claude Code）：https://code.claude.com/docs/en/legal-and-compliance
- Anthropic 认证：https://code.claude.com/docs/en/iam ；Headless：https://code.claude.com/docs/en/headless
- Anthropic Consumer Terms / AUP：https://www.anthropic.com/legal/consumer-terms ，https://www.anthropic.com/legal/aup
- Codex app-server（initialize、clientInfo、认证、限额、schema）：https://developers.openai.com/codex/app-server ；README：https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md
- Sign in with ChatGPT：https://developers.openai.com/siwc/request-client-id
- OpenAI Terms of Use / Usage Policies：https://openai.com/policies/terms-of-use ，https://openai.com/policies/usage-policies
- t3code：https://github.com/pingdotgg/t3code （`AGENTS.md`、`docs/internals/03_providers.md`）
