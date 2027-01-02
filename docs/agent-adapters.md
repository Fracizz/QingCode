# Agent 适配规范（Codex / Claude / 后续 Agent）

> 状态：v1（2026-11-26），2026-12-23 Claude 默认使用 SDK 对话，可选终端和终端聊天（§2.1、§2.2）。适用于 `packages/server` 内所有 Agent host / bridge、`packages/codex-client`、桌面端与手机端涉及 Agent 的界面。
> 与 `docs/mvp.md` 冲突时，**合规条款以本文为准**，功能与接口以 mvp 为准；发现冲突须报告总管，不得自行绕过。
> 各 Agent 已接入哪些能力见 [能力矩阵](agent-capabilities.md)。
> 依据：各厂商官方文档（见 §9），并参考 t3code（pingdotgg/t3code）`AGENTS.md` 与 `docs/internals/03_providers.md` 的适配约束。本文不是法律意见。

## 0. 一句话

**QingCode 驱动用户在目标机上安装并预先完成认证的官方 Agent（Claude、Codex 或 pi）。** 不碰凭据、不冒充官方客户端、不调用私有接口、不替用户做决定、不帮任何人绕过限额。

## 1. 红线（违反任一条不得合入）

| # | 禁止 | 原因 |
|---|---|---|
| R1 | 读取、复制、上传、缓存、解析任何 Agent 凭据：`~/.codex/auth.json`、`%USERPROFILE%\.claude\.credentials.json`、系统钥匙串、`CLAUDE_CODE_OAUTH_TOKEN` 等 | Anthropic："developers may not collect, store, or intermediate Claude.ai credentials or session tokens"；OpenAI：auth.json 等同密码 |
| R2 | 自己实现或代理厂商登录流程（OAuth、设备码、token 刷新）；在自家界面提供"用 Claude.ai / ChatGPT 账号登录" | Anthropic 不允许第三方提供 Claude.ai 登录；OpenAI："App-server authentication has never been permitted for commercial or hosted services"，SIWC 仅限受邀伙伴 |
| R3 | 直接调用厂商私有 HTTP 接口（ChatGPT backend、claude.ai 内部 API、用量/额度抓取接口等） | 厂商服务走公开接口。目标机上的只读数据见 §2，离线用量报表见 §4 |
| R4 | 伪造客户端身份：`clientInfo.name` 用 `codex_vscode`/`codex_cli_rs` 等官方名，伪造 User-Agent、伪造 Claude Code 指纹/请求头 | Codex 用 `clientInfo.name` 归属合规日志；冒充即身份欺骗 |
| R5 | 修改、打补丁、反编译、替换官方可执行文件，或打包分发 `claude`/`codex` 二进制 | Anthropic 仅豁免"unmodified Claude Code binary"；预装/内置 Claude Code 需另签商业条款 |
| R6 | 多账号轮换、自动切号、共享账号池、把一个账号的额度提供给他人（含经手机网关给第三方用） | 双方条款均禁止共享凭据、规避限额；Anthropic AUP 明确禁止"route requests through consumer subscriptions" |
| R7 | 自动应答审批、伪造 Agent 不支持的权限模式、默认 `bypassPermissions`/`--dangerously-*` | t3code："Never emulate missing permission modes… do not fake a mode by auto-answering approvals" |
| R8 | 为绕过沙箱/审批把文件复制进项目目录、改写 Agent 配置文件（`~/.codex/config.toml`、`~/.claude/settings.json`）来放权 | 规避安全措施 |
| R9 | 后台探测时发送 prompt、保存会话、启动 MCP、触发 hooks 或登录流程。只读查询（版本、可用性、模型、命令、额度等）不受限，可为此短暂启动官方 CLI 或 SDK | 后台无意中消耗额度/触发风控；只读查询没有这些副作用 |
| R10 | 产品、功能、图标使用 "Claude Code"、"Codex" 作为自有名称或仿制其视觉 | 商标/品牌规则（§5） |
| R11 | 日志、错误报告、遥测中出现 token、API key、完整 prompt 以外的凭据字段 | 已有 `redact()`，新增日志点必须走它 |
| R12 | 代办任何 Claude 用户的认证变更，或读取其鉴权配置、接触凭据。官方 SDK 和 CLI 同样受此限制。只读状态查询按 §3.2 执行 | 用户在目标机自行管理认证，Claude Code 在运行时使用既有认证 |

## 2. 允许的接入方式（白名单）

Agent 交互使用下表所列的官方公开能力，须适用于当前集成场景。新增公开接口须在 PR 中注明官方文档链接。

允许只读访问目标机上与集成相关的非鉴权数据。可使用官方只读接口，或直接读取、监听和解析 Agent 保存的文件，无需文件格式已公开。会话列表、历史消息、工具记录及聊天视图都可以使用这些数据。鉴权配置和凭据仍按 R1、R12 处理。

导入本机项目时，桌面 backend 只读取目录、项目名称和时间：Codex 的 `state_*.sqlite`（`threads.cwd`、项目表）与 `.codex-global-state.json` 中已保存的工作区，以及 Cursor `workspaceStorage/*/workspace.json` 和它引用的 `.code-workspace`。不读取 `auth.json`、`config.toml`，也不打开 Cursor 含登录令牌的 `state.vscdb`（只看修改时间）。实现见 [projectSources.ts](../apps/desktop/src/backend/projectSources.ts)。

| Agent | 接口 | 说明 |
|---|---|---|
| Codex | `codex app-server`（JSON-RPC over **stdio**） | 使用 v2 稳定面和 §3.1 中单列的公开实验能力。稳定 schema 来自 `codex app-server generate-ts / generate-json-schema`，固定在 `vendor/codex-protocol`，升级 codex 版本时重新生成 |
| Claude | 目标机用户自己安装的官方 `claude` | 默认使用官方 Agent SDK，选择终端或终端聊天时使用 daemon 托管的 PTY。按 §2.1 读取会话数据，按 §3.2 查询官方认证状态 |
| pi | `pi --mode rpc`（官方 RPC 模式，JSONL over stdio；文档见 pi 包内 `docs/rpc.md`、`docs/rpc-commands.md`） | 驱动用户已安装的 pi。会话列表目前只读解析 `docs/session-format.md` 记录的格式。pi 无审批机制，界面须如实标注 |
| 其他 | ACP（Agent Client Protocol）标准实现 | 严格按规范：不做 agent-id 特判、不加厂商私有扩展 |

禁止：WebSocket 等官方标注 experimental/unsupported 的传输（Codex WebSocket 传输明确 "experimental and unsupported"）；未开启前提下调用 experimental 方法。

### 2.1 Claude 对话模式

终端和终端聊天在目标机的同一 PTY 里运行用户已安装的 [官方交互式 CLI](https://code.claude.com/docs/en/cli-reference)，沿用其既有登录和配置。目标未保存选择或选择「SDK」时，使用[官方 Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript) 的流式 `query()` 驱动结构化对话，运行的仍是用户在目标机上安装并登录的 `claude`。用户选过「终端」或「终端聊天」的目标保持原选择。只读查询按 R9 可短暂启动 CLI 或 SDK，不发送 prompt，也不算启用 SDK 对话。登录、登出与提供方配置仍由用户在官方程序中完成，认证检查按 §3.2 执行。

终端和终端聊天的 `codex.open` 保留元数据握手，返回 `capabilities.chat: false` 和空 `initialize`。结构化对话的请求返回「Claude 只能在终端中使用」和 `chat_unavailable`（JSON-RPC 错误的 `data`）。`model/list` 通过 SDK 初始化结果的 [`supportedModels()`](https://code.claude.com/docs/en/agent-sdk/typescript) 只读获取 CLI 的模型表：不发送 prompt，关闭 hooks、MCP、工具和会话落盘。有缓存时先返回缓存，超过 10 分钟在后台重读。读取失败且没有缓存时，列出内置的 CLI `/model` 菜单版本（取自 2.1.351）、目标机会话文件里最近用过但尚未内置的版本，以及[官方模型别名](https://code.claude.com/docs/en/model-config)，不推测别名对应的版本。现有终端续接列表和复制会话位置使用 SDK 的 [`listSessions()` 与 `getSessionInfo()`](https://code.claude.com/docs/en/agent-sdk/sessions)。聊天视图可按 §2 直接读取 Claude 的 JSONL 会话文件，或使用 [`getSessionMessages()`](https://code.claude.com/docs/en/agent-sdk/typescript#getsessionmessages) 等只读 SDK 接口和公开 Hook。额度按 §4 从状态栏接收。

SDK 模式下，电脑为该目标的 `codex.open` 显式传入 `claudeSdk: true`。手机网关只从电脑设置派生此字段，并在 `mobile.agents` 下发 `claudeDefaultView`，电脑未下发时手机按终端聊天处理。目标确认 `capabilities.chat: true` 后启用主聊和侧聊，模型与权限模式通过 SDK 设置，审批、提问和 MCP 请求交给用户。普通消息使用流式输入。查询列表、模型或额度不创建对话，不为定时任务自动启用 SDK，Claude 的定时额度预热按 §2.2 走交互式 CLI。终端运行期间如需转入 SDK，从原会话分支。

编辑重发由 `thread/revert` 定位所选轮次。有前序消息时，用官方 SDK 的 `resume` 和 `resumeSessionAt` 恢复到该消息。没有前序消息且首条提问已保存时，目标按 Claude 配置目录将 QingCode 对话 ID 映射到新的 SDK `sessionId`，再使用原工作目录、模型和权限选择启动空白会话。只在 QingCode 状态目录保存映射，旧原生记录保持原样。SDK 列表只显示当前版本，历史、分支、重命名、复制存储位置、终端续接均使用当前原生 ID。删除对话只删除当前原生会话，旧记录不重新出现在列表中。历史轮次 ID 包含所属的原生 ID，防止重发前的请求误回退新历史。未确认回退成功时不追加发送。

### 2.2 终端对话模式

终端对话模式在 daemon 托管的终端里运行用户自己安装的官方交互式 CLI（`claude`、`codex`、`pi`）。客户端可以展示 CLI 绘制的终端，也可以为同一会话渲染聊天视图，按本节的输入规则操作同一个 PTY。实现见 [启动计划](../packages/server/src/terminal/agentLaunch.ts) 与 [官方参数](../packages/protocol/src/agentTerminal.ts)。

- **启动**：server 按 §7 的规则解析可执行文件，在登录 Shell 里运行 CLI，Windows 用 PowerShell 的 `&` 调用。普通终端在 CLI 退出后回到 Shell。可使用 CLI 的公开命令行参数和 `-c` 一类只作用于本进程的配置覆盖，常用的有：Claude [`--session-id`、`--resume`、`--fork-session`](https://code.claude.com/docs/en/cli-reference)，Codex `resume`、`fork` 子命令，pi `--session-id`、`--session`、`--fork`。配置目录沿用 `CLAUDE_CONFIG_DIR`、`CODEX_HOME`。
- **自动化输入（适度开放）**：终端是 CLI 的普通交互界面，QingCode 可以为便利功能向 CLI 写入输入，例如把用户选中或指定的内容填入输入框、发送切换目录或查询状态的斜杠命令（如 `/cd`、`/pwd`、`/status`，以及预热领取时续接原会话的 `/resume <会话 id>` 和新建分支对话的 `/branch`）、在 QingCode 专用空目录里确认目录信任提示。用户可见的提示词默认只填入不提交，由用户按回车；用户明确发起的功能（如一键继续、定时任务）可以代为提交。
- **Claude 终端聊天的输入归属与回执**：daemon 为每个 PTY 维护输入版本、粘贴归属和待确认的提交。同一轮的工具调用、空闲提醒等通知不换版本；停止只是 Esc，同一轮内不核对版本。回车写出后，到 `UserPromptSubmit` 之前收到子任务审批、通知或上一轮迟到的 `Stop`，不作废这次提交；只有提交本身、会话切换、结束或用户在终端按回车、Esc 等控制键才结算或作废。用户紧接着在终端打普通文字或退格时，CLI 仍会先收下已写出的回车，提交继续等待确认，新打的字按手写草稿保留。子任务交回结果、后台任务和其他会话的通知由 CLI 注入，也会触发 `UserPromptSubmit`。此前没有终端或聊天输入时视为原轮延续，保留排队标识，排队消息等它结束后发送。CLI 没收下回车（如正文以 `\` 结尾）时，待确认的提交 20 秒后释放；粘贴后不写回车的归属 30 秒后释放，粘贴内容留在 CLI 输入框，其他端发送前仍先核对输入框为空。在终端打普通文字只作废输入归属和排队标识，斜杠命令、转义或组合键才让已知的强度和速度读数失效。xterm 自动发出的查询应答（含 DECRPM、SGR 鼠标和 DCS 应答）不算接管。聊天写入、终端按键或 Hook 换版本后，daemon 合并 100 毫秒内的变化通知聊天补读，不依赖会话文件已经出现。回车在写入前就被拒绝、且同一发送 ID 从未写出过时，返回 `term_input_rejected`，客户端据此按未发送处理；其他错误仍视为可能已送达。结束原因不明的 `SessionEnd` 之后又收到会话开始或提交时恢复聊天，进程退出后不恢复。聊天的操作提示在用户于终端处理完后撤下：另起了提问、输入框已清空、审批面板已关闭或 CLI 已停下。未送达的气泡保留在原位置，不据此确认送达，也不清除草稿。
- **Claude 终端聊天停止后台命令**：CLI 2.1.353 起，用户在电脑或手机确认停止后，由官方 CLI 的 `/tasks` 面板执行。仅在 Hook 确认空闲且输入框为空时开放。客户端按启动顺序选中任务，进入详情核对完整命令后才发送停止键；daemon 要求核对的画面仍是最新一帧（其后只有详情里的运行时长在跳动时仍算同一帧，否则往返超过一秒就无法停止），只接受打开面板的一方，每次最多停止一项。收到 CLI 的结束通知才算成功。命令对不上、截断后无法与其他任务区分或面板样式变化时不发停止键，收起面板并提示到终端处理。操作不调用模型。
- **Claude 终端聊天的回退与撤回**：CLI 回退（`/rewind`、双击 Esc）或刚发出就中断重发时保留旧记录，只让新提问的 `parentUuid` 指回更早的一行。daemon 读取会话文件时，若新提问与其父行之间夹着另一条提问，就跳过这段内容；找不到父行时不猜测。增量页以 `rewindFrom` 告知首条失效记录。回退后到发出新提问之前，文件里没有标记，聊天暂时仍显示旧内容。`queue-operation` 的 `popAll` 表示排队的引导已退回输入框，增量页以 `queuePopped` 告知。用户从聊天临时展开终端后又收起（电脑和手机在菜单打开时也可点聊天空白处），视为放弃没做完的回退：客户端识别到末尾完整的 `Rewind` 菜单后逐级按 Esc 退出，每级只按一次，不选择历史或恢复范围。断线或离开页面时，等本端回到聊天后再收回，不关闭其他端打开的菜单。
- **Claude 终端聊天编辑消息后重发**：CLI 2.1.348 起，用户编辑历史消息并点击「重新发送」时，客户端经官方 `/rewind` 菜单把对话恢复到该消息之前，再提交新正文，效果与主聊的编辑重发一致。仅在 Hook 确认空闲且输入框为空时开放。按会话记录的顺序逐条核对菜单，进入确认页后再核对正文，只选「Restore conversation」，不恢复代码，也不选摘要。正文相同的消息按条数区分，看不全时放弃。daemon 要求核对的画面仍是最新一帧，只接受打开菜单的一方，打开范围和恢复各最多一次，恢复后只允许清除一次 CLI 退回输入框的原文。找不到消息、对不上或菜单样式变化时收起菜单并提示，不恢复也不发送，保留编辑稿。其他入口打开的回退菜单仍由用户选择。
- **Claude 终端聊天的模型与强度**：仅在用户发起 `/model <ID>`、`/effort <档位>` 或 `/effort` 且原会话、发送 ID、输入版本和空闲 Hook 均有效时，根据同一 PTY 的面板回显响应用户点选。用户点选强度时提交一条 `/effort <档位>`，以 CLI 回执或输入框旁的档位标记确认。保存范围遵循 CLI 自身行为：强度会成为该模型新会话的默认档位（`max` 仅本次会话），模型同理。未声明 `effortCommand` 的旧目标仍逐格操作面板，只选择本次会话。聊天发起的模型切换成功后，支持查询的目标可在同一 PTY 空闲提示符提交只读的 `/effort status`，以 CLI 回执更新当前档位。用户手动操作原终端后切回聊天，若目标报告档位失效且没有当前读数，可在同一输入版本、Hook 确认空闲、输入框为空且无待处理操作时补查一次。重读历史须由用户确认。操作期间遇到审批、提问、接管、超时或面板不明时停止发键，保持聊天布局。
- **Claude 终端临时提问**：两端在主会话 Hook 确认空闲时可按用户明确提交的 [`/btw 问题`](https://code.claude.com/docs/en/commands) 在原 PTY 单行提问。本项目启用版本为 2.1.331 及以上。只读本次面板，点击关闭时再核对发送 ID、输入版本、空闲 Hook 和面板。仅允许一次 Esc，不代选历史或分支。
- **Claude 终端聊天的审批与回答**：项目在 CLI 2.1.331 及以上启用。主会话 Hook、同一 PTY 已绘制的完整菜单与目标返回的 `decision` 一致时，用户可在聊天直接操作。每次操作核对会话、输入版本和输出序号。编号审批只发用户所点的编号，保留 CLI 的授权范围。无编号审批先移动光标，再由用户确认。自定义回答只在同一问题完整回显后提交。面板无法识别、过期或接管后不代选、不重试。Hook 始终返回空响应。登录提示不提供卡片，信任提示只按下文提供。
  - 审批内容比屏幕高时，CLI 裁去顶部并在选项下方标出「↑ N more lines」。屏幕上可见的命令与唯一一条未完成命令的结尾一致时，卡片用会话记录补齐完整命令。对不上时只显示可见部分，并提示先在终端查看完整内容。
  - 计划审批（`ExitPlanMode`）的卡片从会话记录取计划全文，取不到时提示先在终端查看。「继续规划」按 Esc 退回，修改意见从聊天另发。光标停在 CLI 的意见输入项时数字会被当成文字，不提供点选。
  - 续接较久、较长的会话时，CLI 可能先让用户选择[从摘要恢复或恢复完整对话](https://code.claude.com/docs/en/sessions)。这张菜单没有 Hook，可能早于 `SessionStart`，由 daemon 从 PTY 输出核对三个选项和底栏后返回 `decision.kind: 'menu'`，客户端再逐字核对整张菜单。只转发用户点选的 1–3，不发 Esc。文案变化时按下一条处理。
  - 切换模型或思考强度前，CLI 可能询问是否重读历史（`Switch model?`、`Change effort level?`）。聊天发起的切换由命令面板接着确认。终端里发起，或命令面板已超时、失败时，daemon 从 PTY 输出末尾核对整张确认框后返回 `decision.kind: 'menu'`，客户端再逐字核对并显示卡片，用户点选后只发送对应编号 `1` 或 `2`。任一途径写过按键后，同一确认框不能再次作答。
  - CLI 启动时询问是否信任目录或仓库（`Trust this folder?`、`Trust this repository?`，2.1.354 实测）时，daemon 从 PTY 输出核对标题、两个选项和底栏后返回 `decision.kind: 'trust'`，客户端再逐字核对并显示卡片，列出 CLI 给出的路径。在工作树里启动时，CLI 询问的是主仓库。CLI 单独保存这项信任，不读取 QingCode 的项目信任，因此即使项目已在 QingCode 受信任也不代选。用户点「信任」后先把光标移到「Yes」，核对同一菜单重绘且光标到位才发一次回车；点「不信任并退出」只发 Esc。在 QingCode 未信任的项目不提供卡片。同时涉及用户主目录、全部工作树的询问，以及文案变化或旧目标，仍提示到终端处理。
  - CLI 自行弹出的其他菜单（项目 MCP 服务、外部 `CLAUDE.md` 导入等）只读显示原文，由用户在终端选择。
- **自动化红线**：只要不触及以下两类，就不需要逐条审批。
  - 危险操作：代答工具审批或权限请求（R7），附带 `--dangerously-*`、`bypassPermissions` 一类放权参数（唯一例外见下条），未经用户逐次点选就确认用户项目的信任提示，确认用户主目录的信任提示，为放权改写 Agent 配置（R8）。
  - 鉴权：代发 `/login`、`/logout` 等认证命令、代答登录或账号选择提示，以及读写凭据（R1、R2、R12）。
- **Claude 终端聊天的完全访问**：CLI 只有启动时带放权参数才提供该档位。仅当用户在会话内选择「完全访问」并在说明会重启对话的确认框中启用时，daemon 才结束该会话空闲的 CLI，再在原终端以官方参数 `--dangerously-skip-permissions` 续接同一会话（`term.chatRestart`）。该参数只作用于这一个进程：`term.open` 不接受放权字段，新建、预热、分支和休眠后的续接都不附带。重启前核对会话、输入版本和空闲 Hook，运行中、等待审批或有未发送输入时拒绝。CLI 首次使用时的风险确认由用户在终端选择，不代答。目标以 root 运行且未声明 `IS_SANDBOX=1` 时 CLI 会拒绝该参数，不提供重启。是否生效以 CLI 底栏为准。
- **用户配置**：不持久写入 `~/.claude/settings.json`、`~/.codex/config.toml` 等用户配置和目录信任文件。允许只作用于本进程的配置覆盖。
- **只读显示**：可以读取终端输出判断就绪、当前目录或提示类型，也可以按 §2 读取会话数据来渲染聊天视图。
- **环境**：终端环境按名字剔除继承的 Agent 会话标记（`CLAUDECODE`、`CLAUDE_CODE_ENTRYPOINT`、`CLAUDE_CODE_SESSION_ID` 等），避免 CLI 误判为嵌套会话或沿用父进程的入口标签。QingCode 不为终端里的 CLI 设置入口标签，由 CLI 使用自己的默认值。
- **与对话互切**：在同一 PTY 的终端和聊天视图之间切换时，沿用原会话。切换到独立的终端或结构化会话时按各 Agent 的续接或分支能力处理。Codex 和 pi 使用 `fork`、`--fork` 或对话侧的分支接口。Claude 的历史会话使用 `--resume`，终端之间分支使用 `--fork-session`。一个会话只交给一个进程写入。Codex 无法预先指定新会话 id，终端转对话时用官方 `thread/list` 按目录和时间找到对应会话。
- **从较早的回复分支**：CLI 的 `--fork-session` 和 `/branch` 只能复制整个会话，`--resume-session-at` 只在打印模式生效。用户在 Claude 终端聊天选择较早的回复或引用其中内容提问时，daemon 用官方 SDK 的 [`forkSession()`](https://code.claude.com/docs/en/agent-sdk/sessions) 及 `upToMessageId` 分出新会话，再以 `--resume <新会话 id>` 启动 CLI。`forkSession()` 只在目标机复制会话记录，不启动 CLI、不发送提示词，不算启用 SDK 对话，来源会话不变。失败时报错，不改为完整分支。
- **终端分支名称**：电脑和手机创建分支时传入「原标题（分支）」。daemon 按目标 CLI 版本，在 Claude 2.1.76 与 pi 0.78.0 起通过官方 `--name` 为新分支持久化名称。旧版或版本未知时照常打开分支。Codex 的 `fork` 保持原生启动参数，会话列表以 CLI 保存的名称为准。见 [Claude CLI](https://code.claude.com/docs/en/cli-reference)、[pi CLI](https://github.com/earendil-works/pi/blob/v1.6.1/packages/coding-agent/docs/cli.md) 和 [Codex CLI](https://learn.chatgpt.com/docs/developer-commands?surface=cli#codex-fork)。
- **预热**：「终端预热」按目标默认开启，可在设置中关闭。开启时 daemon 可提前启动 CLI，不提交提示词。可以在项目目录启动，也可以在 QingCode 专用空目录（如 `~/.qingcode/cli-prewarm`）启动，并只为该目录附加进程级信任覆盖（如 Codex 的 `-c projects=...`）或确认该目录的信任提示（菜单默认选中「否」时先把光标移到「是」再确认，认不出选项时不代答）。领取时可用 CLI 的切换目录命令切到目标项目并核对当前目录，核对失败就结束该进程，在目标目录正常启动。用户从原会话发起续接或分支（「在终端中继续」「创建分支对话」）时，切换目录后再提交官方的 `/resume <会话 id>`，以 CLI 上报的会话 id 与原会话一致为准（Claude 由 `SessionStart` Hook 带回，未登记该 Hook 的 CLI 不走此路径），超时同样结束该进程并以 `--resume` 正常启动。分支在续接成功后再提交一次官方的 `/branch`，以 CLI 上报的另一个会话 id 为准，超时结束该进程并以 `--fork-session` 正常启动；`/branch` 不接受参数，领取而来的分支由 CLI 自行按原标题命名，CLI 版本没有该命令时分支仍正常启动。遇到登录、升级或目标项目信任提示时，交给用户处理或回退为正常启动，不代答；`/cd` 出现目标目录的信任询问时立即回退，不等切换超时。未领取的进程在声明撤销或过期时结束。
- **定时额度预热**：用户启用的 Claude 预热任务到点后，daemon 在上述专用空目录以 `--permission-mode plan` 启动一个隐藏的 CLI，看到输入框后提交一句固定提示词，由 Hook 确认这一轮结束后关闭进程。只自动确认该专用目录的信任提示，遇到登录、审批或认不出的界面不代答、不重试。
- **状态识别**：daemon 读取终端输出中的 [OSC 7501 Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status)，CLI 发出能力查询 `OSC 7501;?` 时只回答终端支持的状态与类型，不写入其他输入。CLI 自报的运行中、等待审批、等待回答、需要登录、完成与出错用于标签和侧栏提示，不代答审批（R7），说明文字不写日志。Windows ConPTY 会丢弃输入中的 OSC 应答，pi 终端因此设置官方的进程级环境变量 `PI_PROGRAM_STATUS=1` 直接自报。没有自报时（如 Windows 上的 Claude：它要等查询应答才自报，且无进程级强制开关）按只读推断补齐：终端标题的状态标记（Claude 工作中 ◐◑ 或盲文转圈、空闲 ✳）优先于输出节奏判断运行中；用户提交后经历运行再转为空闲记为完成，下次输入清除；改尺寸和输入后的短时重绘不计为运行；Claude Hook 已报完成且 CLI 停下后，又因 `/effort`、`/compact` 等本地命令短暂运行而没有新的 `Stop` 时，状态回到完成并带 `repeat`，客户端不再提醒；Claude 运行途中屏幕底部出现选项列表时记为等待审批（含「Do you want to」）或等待回答。推断不写入任何输入、不记录标题与屏幕文字。Claude 终端另经官方 CLI 参数 `--settings <文件>` 为本次启动登记 [HTTP Hook](https://code.claude.com/docs/en/hooks)（参考 Orca 的 Hook 优先做法），只作用于该进程，不改用户配置：daemon 在 `127.0.0.1` 随机端口接收 `UserPromptSubmit`、`PreToolUse`、`PostToolUse(Failure)`、`PermissionRequest`、`Notification`、`Elicitation(Result)`、`Stop(Failure)`、`SessionEnd`，以及 CLI 2.1.152 起的 `MessageDisplay`（Claude 不对 `SessionStart` 发 HTTP Hook）。`SessionStart` 改用官方 command Hook 的 exec 形式（`command` + `args`，不经 Shell，CLI 2.1.139 起），由 daemon 自己的 Node 运行一个只转发、不输出的小脚本，把负载 POST 到同一回环端口；本机 daemon 以 Electron 的 node 模式运行时经 `cmd /d /c` 或 `/bin/sh` 包装设置 `ELECTRON_RUN_AS_NODE`。CLI 里 `/clear`、`/resume` 后，新会话 id 随 `SessionStart` 立即到达，终端随即改关联；旧版 CLI 仍等下一次 Hook 事件，期间不做空闲休眠，免得接回旧会话。daemon 按可执行文件探测并缓存 CLI 版本，只登记该版本认得的事件（旧版遇到不认识的事件会作废整份设置），版本未知时维持原有 HTTP 事件、不登记 `SessionStart` 和 `MessageDisplay`。按每个终端的随机令牌（经 PTY 环境变量 `QINGCODE_HOOK_TOKEN` 由 Claude 填入请求头，设置文件只含端口）分发；PTY 环境补上回环地址的 `NO_PROXY`。Hook 响应恒为空的 200，不做审批决定（R7），只取事件名、`tool_name`、`agent_id`、`notification_type`、`reason`、`source`、`session_id`、`cwd`、主会话的 `transcript_path`（只用其项目目录名定位会话文件，读取前仍按官方目录布局核对）、启动模型 `model`、主会话实际强度 `effort.level`、`Stop` 的 `background_tasks[].id`（另看 `type` 以区分命令和监视，并结合 `description` 以及有无 `command`、`server` 排除 Artifact 监听，都不保留）和 `PostToolUse` 的 `tool_response.backgroundTaskId`，负载不落盘不写日志。`MessageDisplay` 另取 `message_id`、`index` 和 `delta`，只在内存中保留主会话当前一条回复，随 `term.chatRead.liveReply` 供聊天提前显示，新一轮、工具调用、结束或换会话时撤下；响应同样为空，不改 CLI 显示的文字。CLI 里 `/cd` 后，主会话 `SessionStart`、`UserPromptSubmit`、`Stop` 带来的新目录记为终端的 `agentCwd`（只用于客户端解析输出里的相对路径，终端归属、休眠接续仍按启动目录；工具与子 Agent 事件的目录不采纳）。收到过 Hook 的终端以 Hook 为准：提交与工具调用为运行中，`AskUserQuestion` 与 `Elicitation` 为等待回答，`PermissionRequest` 为等待审批，`Stop` 为完成；后台子 Agent（带 `agent_id`）的工具调用不改主会话状态。按 Esc/Ctrl+C 后标题或 OSC 7501 转为空闲视为中断，审批后工具运行期间标题转为工作视为已回答，Hook 认为空闲而标题在工作（手动 `/compact`、后台任务唤醒）时显示运行中。`Stop` 带有[仍在运行的后台任务](https://code.claude.com/docs/en/hooks#stop-input)时，状态保持完成并附带数量 `backgroundTasks`，其中命令和监视的数量为 `backgroundCommands`。还有其他任务时两端显示等待中，只剩命令和监视时照常提示结果，仍可发送消息；期间不休眠、不升级，以免终止任务。Claude 发布 Artifact 后自动建立的更新监听随会话常驻，不计入后台任务，与 SDK 的 `ambient` 任务处理一致。后台任务结束没有专门的 Hook：唤醒 CLI 的由下一次 `Stop` 更新，其余由 daemon 每 5 秒只读会话文件新增的结束通知，没有后台任务时不读。未收到 Hook（旧版 CLI、策略禁用 Hook）时沿用上述自报与推断。实现见 [programStatus.ts](../packages/server/src/terminal/programStatus.ts)、[agentInference.ts](../packages/server/src/terminal/agentInference.ts)、[claudeHookStatus.ts](../packages/server/src/terminal/claudeHookStatus.ts) 与 [claudeHookServer.ts](../packages/server/src/terminal/claudeHookServer.ts)。
- **会话跟随**：终端里的 CLI 换到另一会话后，daemon 改关联终端的会话 id，并在 `term.activity` 里带上 `agent` 下发，电脑与手机据此移动侧栏标记，空闲休眠后也接续新会话。Claude 见上文的 `SessionStart`。pi 没有 Hook 配置，终端启动时加官方参数 `--extension <文件>`，只为本次启动加载 daemon 生成的小扩展：pi 在启动以及 `/new`、`/resume`、`/fork` 后都会重新加载扩展并发出 `session_start`，扩展读 `ctx.sessionManager.getSessionId()`，连同 `reason` POST 到同一回环服务（`/pi/session`，令牌同样经 `QINGCODE_HOOK_TOKEN`）；扩展不注册工具或命令、不弹界面、不输出，失败静默。Codex 的 Hook 要写入 `CODEX_HOME` 的 `hooks.json` 并在 `config.toml` 里记录信任（0.129 起需用户审核），属于修改用户配置并代替用户通过审核，不采用（Orca 的做法即如此）。Codex 改由电脑端推断：同目录只有一个 Codex 终端时，取它启动后新建、比当前会话更新、`thread/list` 来源为 `cli`（交互式终端，区别于对话模式的 `appServer`）且未被其他终端认领的最新会话，经 `term.agentSession` 告知 daemon；同目录有多个 Codex 终端时不跟随。推断随对话列表刷新，`/new` 后通常要等首次提问写下会话记录才能跟上；在同目录用 QingCode 以外的 Codex 交互式终端新建会话时可能误认。实现见 [piSessionExtension.ts](../packages/server/src/terminal/piSessionExtension.ts) 与桌面 [agentTerminals.ts](../apps/desktop/src/renderer/src/features/terminal/agentTerminals.ts)。
- **附件**：粘贴或拖入的文件写到项目内 `.qingcode/terminal-paste/`（目录自带 `.gitignore`），再把路径粘贴进 CLI 输入框，由用户决定是否发送。

## 3. 身份与认证

### 3.1 客户端身份

- Codex 由 daemon 为每条 stdio 连接发送一次 `initialize` 和 `initialized`。`clientInfo` 使用 QingCode 自己的名称 `qingcode-next`、标题 `QingCode` 和固定版本 `0.0.0`。SSH 部署仍用 Server 的真实构建版本。客户端不得再发 `initialize`。
- 默认**不声明** `capabilities.experimentalApi`。确需实验接口时：单独评审、注明方法名与官方说明、在 `codex.open` 结果里暴露开关，默认关。
- Codex 下一条提示词建议可按目标显式启用，默认关闭。在 0.172.0 及以上使用官方公开的 [`thread/sample` 和 `thread/sample/cancel`](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server-protocol/src/protocol/v2/thread_sample.rs)。用户开启后随进程初始化协商 `experimentalApi`，在 `codex.open.capabilities.promptSuggestions` 回传实际可用性。采样只随用户消息完成的成功轮次触发一次，继承当前提供方并计入其额度。官方采样不执行工具调用，建议只供用户填入草稿。超时、新一轮开始或会话结束时取消，无自动重试。
- Codex 后台任务默认开启，可在电脑的「设置 → 智能体」按目标关闭，重启 Codex 后生效，手机沿用电脑的选择。Codex 0.172.0 及以上协商 `experimentalApi` 后使用官方 [`thread/backgroundTerminals/list` 和 `thread/backgroundTerminals/terminate`](https://developers.openai.com/codex/app-server#clean-background-terminals)。`codex.open.capabilities.backgroundTasks` 回传当前进程能力。daemon 读取现有会话的后台终端并同步任务快照，用户点按后按官方进程标识逐项停止。版本过旧或列表接口不可用时隐藏任务入口。官方回报未终止且任务仍在列表中时提示停止失败。pi 的[官方 RPC](https://github.com/earendil-works/pi/blob/v1.6.1/packages/coding-agent/docs/rpc-commands.md)没有对应的后台任务列表与逐项停止接口。
- 若面向企业分发：先联系 OpenAI 加入 known clients list（官方文档要求）。
- Claude 终端沿用官方交互式 CLI 的默认入口 `cli`。启动时清除可能从父会话继承的 `CLAUDECODE`、`CLAUDE_CODE_ENTRYPOINT`、`CLAUDE_CODE_SSE_PORT` 和 `CLAUDE_AGENT_SDK_VERSION`，由 CLI 自己选择入口标签。
- Claude SDK 进程同样先清除上述变量，再设置 `CLAUDE_CODE_ENTRYPOINT=qingcode`，如实标明请求来自 QingCode。禁止使用 `cli`、`claude-vscode`、`claude-desktop` 等官方客户端的标签（R4）。Anthropic 尚未说明第三方标签如何计量，也没有明确认可这一做法。官方给出要求后按要求调整，见[额度跟踪](claude-usage.md)。
- pi 使用官方 RPC，协议没有 `clientInfo` 握手。桥向 QingCode 客户端报告实际 pi CLI 版本。

### 3.2 认证归属

- **用户在开始对话前按官方方式为目标机上的 Agent 完成认证**。Codex 用 `codex login`，或通过 app-server 的 `account/login/start` 在官方页面完成自用登录，见 §3.3。用户在官方 `claude` 中运行 `/login`，在官方 `pi` 中完成提供方配置。
- Claude 登录、登出、切换账号、提供方鉴权配置和凭据维护，由用户在目标机上按官方方式操作。桥接层启动用户指定的官方 CLI，既有登录状态和认证优先级由 CLI 自己处理。用户可指定现有 `CLAUDE_CONFIG_DIR`，QingCode 仅把目录路径交给 CLI。见 [Claude Code 认证说明](https://code.claude.com/docs/en/authentication#authentication-precedence)。
- **允许通过官方接口只读查询 Claude 认证状态**。`claude auth status --json` 用于判断是否已认证及认证方式，`query.accountInfo()` 可用于 §4 的订阅额度适用性判断。Only the explicit account view may request the email, organization name and subscription type reported by Claude.ai alongside sign-in status and method. Discard all other fields. Never cache, forward or log raw CLI output.
- Account actions open a separate, temporary target terminal with the configured executable and configuration directory. The user types the displayed command in the shell for Codex or in the official interactive CLI for Claude and pi. QingCode sends no login or logout command, accepts no credentials in the account UI, starts no OAuth flow and never inspects authentication files. The terminal uses ordinary interactive input and output without chat parsing, session restoration or automatic command submission. Closing it triggers a fresh status check.
- **QingCode 各层均禁止代办 Claude 用户的认证变更**。禁止代发登录或登出命令、发起 OAuth、主动设置或切换凭据来源、刷新或撤销 token，以及读写、复制或删除鉴权配置和凭据。官方公开接口同样受此限制。
- 界面可以提示用户在目标机的官方程序中完成认证，也可以提示会话启动或运行时已返回的认证错误。安装检测仅依赖可执行文件或 `--version`。斜杠命令入口不得提供或转发 Claude 登录、登出及其他用户鉴权操作。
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

- 引导从桌面或手机对活动轮次发 `turn/steer`。pi 使用官方 `steer` RPC（安装包 `docs/rpc-commands.md`），收到原生用户消息事件后回显。Codex 应答 `turn/steer` 只表示已受理，要到下一次请求模型前才读取并回显，长命令期间可能相隔几分钟，界面不能把等待回显当成提交未完成。
- Claude SDK conversations read a steer only after running tools return. While one is pending, the daemon calls the official `Query.backgroundTasks(toolUseId)` to move the main agent's foreground commands and subagents to the background, like Ctrl+B in the CLI. They keep running and appear in the background task list. A call stays in the foreground while later calls in the same batch wait on it, and temporary side chats are left alone because they have no task list. If the CLI refuses, the steer is delivered when the tool returns.
- 持久会话的引导归属保存在 QingCode daemon 状态目录的 `steering/`，只记录消息标识及轮次归属。临时会话只在内存记录。
- 运行中发送默认排队，桌面与手机各自保存设置，可改为引导或打断后发送。普通正文和技能可引导，Agent 自行判断是否接受其斜杠输入。压缩、审查轮次、QingCode 会话操作、能力不支持或 Agent 明确拒绝时保留队列。轮次已结束时，输入框的新消息按普通消息发送。送达结果未确认时保留草稿，不自动重发。打断失败时消息留在队首并暂停。引导不代答任何审批。
- 停止要撤掉尚未处理的排队消息。pi 按官方 `docs/rpc-commands.md` 先 `clear_queue` 再 `abort`；旧版清不掉队列且有未送达引导时结束该持久会话进程。撤回而未回显的引导，客户端按未送达处理，不自动重发。
- 不由用户输入发起的运行要建立轮次：pi 的 `agent_start` / `turn_start`（以 `agent_settled` 结束，见 pi 包内 `docs/json.md`）。
- 计划清单：Codex 原生 `turn/plan/updated`。Claude 计划由 CLI 界面展示或经 SDK 工具事件映射。
- 命令列表目前只读运行中的会话（pi `get_commands`）。需要时可按 R9 只读查询。

- 手动压缩只在用户确认后执行。Codex 用公开的 [`thread/compact/start`](https://developers.openai.com/codex/app-server)，pi 用官方 RPC `compact`（随安装包提供的 `docs/rpc-commands.md`）。Claude 由用户主动发送 `/compact` 或触发 SDK 压缩。压缩减少上下文占用，已用账号额度不会恢复。
- Codex 目标走稳定的 [`thread/goal/*`](https://learn.chatgpt.com/docs/app-server)，由用户显式操作，相关事件沿用对话回放。
- pi 透过官方 RPC 显示扩展通知、重试和已运行会话的 `get_session_stats` 累计读数。压缩说明通过 `compact.customInstructions` 发送。MCP 登录仍由目标机的 pi 处理。参见 [pi RPC](https://github.com/earendil-works/pi/blob/v1.6.1/packages/coding-agent/docs/rpc-commands.md)。

- Codex 额度使用官方 `account/rateLimits/read` 与 `account/rateLimits/updated`。Claude 接收已有 SDK 会话的限额事件和[官方 CLI 状态栏](https://code.claude.com/docs/en/statusline)上报的五小时和每周窗口，按配置目录缓存并推送；缺少读数时显示暂无数据。Claude 读取已有上报不启动进程。pi 原生 RPC 提供会话用量。每个会话的 `get_session_stats` 至少间隔 2 分钟，间隔内合并补读，本轮用量仍随事件上报。
- 对已打开的 pi 桥，当前模型提供方为 `opencode`、`opencode-go` 或 `opencode-go-zen` 时，用户打开用量详情、手动刷新或界面可见且目标 Pi 活跃时按设定间隔可查询 [OpenCode Go 用量接口](https://github.com/anomalyco/opencode/pull/16513)。目标机用 [pi 1.6+ 的官方命令](https://github.com/earendil-works/pi/blob/v1.6.1/packages/coding-agent/docs/cli.md#authentication-commands) `auth print-api-key --provider <id> --offline`，由 [curl 8.3+](https://curl.se/docs/manpage.html#--variable) 直接继承输出句柄，从标准输入构造 Bearer 请求头，只向 `https://opencode.ai/zen/go/v1/usage` 发 GET。禁用 curl 配置和重定向。QingCode 不读取凭据流、认证文件或子进程错误输出，参数和日志不含密钥。只向客户端返回窗口已用百分比、限额状态、重置时间或错误类别。不同时尝试多个提供方。
- Claude 终端聊天的上下文百分比与 CLI 状态栏一致（分母是[自动压缩窗口](https://code.claude.com/docs/en/statusline#context-window-fields)）。`qn-server claude-statusline` 除额度外按会话 ID 转发 `context_window` 的输入 token、百分比和窗口大小，daemon 据此反推自动压缩窗口，只更新已绑定该会话的终端。未转发时按模型默认值估算。不读取可能含鉴权配置的 `settings.json`，用户在其中或用 `/autocompact` 设置的窗口只能由状态栏得知。
- 目标机历史用量可读取用户已安装的 [ccusage](https://ccusage.com/guide/cli-options) 逐日 JSON。桌面「设置 → 账户与额度」和手机「用量 → 主机」展示目标机的文件历史统计。用户打开 Claude、Codex 或 pi 的用量详情、打开报表或刷新时可以运行固定的 `daily --json --offline --no-cost` 查询，使用已校验的查看设备 IANA 时区进行分日。QingCode 仅接收汇总计数，子进程使用限定环境、独立空配置和超时，Agent 的认证与订阅额度仍走上述官方接口。查询不可用时展示已有的手动报表。见 [T42](tasks/T42-offline-tool-plugins.md#ccusage-逐日报表)。
- 账号总用量只读 Codex `account/usage/read`（不带 `threadId`，取 `summary` 与 `dailyUsageBuckets`）。该方法见 [Codex 0.172.0 官方 app-server 协议](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server-protocol/src/protocol/common.rs#L1423-L1437)及其 `generate-ts` 稳定面生成物（`vendor/codex-protocol/ts/v2/GetAccountTokenUsage*.ts`），不需要 `experimentalApi`。截至 2026-11-27，官方 app-server README 未单列此方法（`account/rateLimits/read` 同样未单列），依据为官方生成的 schema。只在 Codex 会话已打开且用户打开额度详情或点刷新时读取，同一客户端对同一目标至少间隔 2 分钟，不为此启动 Agent（R9）。Claude、pi 没有对应的官方接口，不提供总用量。
- Codex `account/sendAddCreditsNudgeEmail` 等有副作用的账户方法：只能由用户显式点击触发，带确认框，禁止自动调用。`account/rateLimitResetCredit/consume` 默认同样只由用户点击触发，唯一例外是用户新建的「使用重置卡」定时任务：默认不启用，每次保存任务都要用户逐次勾选确认；只在任务启用时，对剩余有效期不足 1 分钟的卡按卡 ID 兑换一次，带由卡 ID 推导的幂等键，结果未知时用同一键重试到过期为止。额度耗尽不触发自动兑换。见 [T58](tasks/T58-quota-warmup.md)。
- Codex 自动读取须满足界面可见，并且该目标有运行中的轮次或后台任务，或距上述活动结束不足 15 分钟。同一客户端对同一目标的自动查询默认至少间隔 30 分钟，可选 5 分钟至 6 小时的档位。手动刷新可在空闲时发起，距上次额度请求至少 5 分钟。连接、切换目标和历史回放不延长活动时间。兑换重置卡后、恢复操作时确认已重置的额度可即时读取。已启用的「使用重置卡」任务由目标机读取卡片过期时间，不要求界面可见，可为此启动 Codex 但不开会话：保存或启用后、卡片过期前 1 分钟各读一次，其余时间每天一次；读取失败每小时重试，仅在过期前 1 分钟内缩短为 5 秒。实施与验收见 [T44](tasks/T44-idle-quota.md)。
- 触发限额（`usage_limit` / `rateLimitReachedType` 非空 / Claude 限额错误）时：**停止**、清晰告知重置时间；禁止自动重试风暴、禁止换号续跑。重试最多 1 次且需退避（≥ 官方给出的重置/`retry-after`）。
- 普通对话仅在用户逐次确认本次限额、官方报告了重置时间时，允许目标 daemon 在重置后至少 30 秒向同一对话发送一次「继续」。确认时显示内容、时间与额度消耗；操作可取消。发送结果未知、再次触发限额、切换配置时均须停下，再次继续由用户决定。已知重置时间前不得发送，未知时间不推测，不更换账号。只支持可可靠判定会话空闲的 Codex 与 Claude SDK。见 [T70](tasks/T70-resume-after-limit.md)。
- Exception for chats that start other chats (see [T84](tasks/T84-agent-chat-collaboration.md)): the user turns it on for one chat in a trusted project, where the UI states that new chats use quota. Only Codex and Claude SDK chats take part. Started chats run at the ask-for-approval level, cannot start further chats, and number at most three at a time per target. A chat that reaches a usage limit stops without a retry or a change of account. Stopping the first chat, switching this off or withdrawing trust stops them.
- 并发：同一目标同一 Agent 的并发 turn 数由用户操作产生，不做后台批量派发；任何"批量/定时自动发 prompt"功能都必须用户显式开启，并在 UI 标注会消耗其额度。定时任务的额度预热也属于此类：用户显式新建并启用，每次只在临时对话里发一句最短提示词，界面标注会消耗额度。当天重复的间隔不短于 5 小时，窗口未重置时不重复预热。注意 Anthropic："Advertised usage limits… assume ordinary, individual usage"。

## 5. 品牌与界面文案

- 允许：在 Agent 选择器/菜单中显示 "Codex"、"Claude"；"由 Claude 驱动"、"运行本机的 Claude Code"、"使用 Codex CLI" 这类**说明性**文字。
- 禁止：产品名、功能名、Logo 中含 "Claude Code"/"Anthropic"/"OpenAI"/"Codex"；仿制 Claude Code 的 ASCII Logo 或终端视觉；暗示官方合作或背书。
- Agent 图标用中性图形或厂商允许的标识方式，不直接使用厂商 Logo 作为自家按钮主视觉。
- 关于页需写明：QingCode 是第三方客户端，与 OpenAI、Anthropic 无隶属关系；所有用量计入用户自己的账号。

## 6. 审批与权限

- 审批请求原样透传：Codex 的 server request 与 decision 选项不改写含义，Claude 在原终端、终端聊天卡片或经 SDK 的 `canUseTool` 交给用户；每个请求都必须能被拒绝。
- 只能映射**Agent 原生支持**的决策；不支持的模式在界面置灰并说明，不在 QingCode 里模拟。
- 默认权限：Codex 用其自身默认；Claude 由用户在 CLI、终端聊天或 SDK 对话的权限选择器内切换，终端聊天按 §2.2 在用户确认后重启会话启用完全访问。提升到 `acceptEdits`/`bypassPermissions`/Codex `danger-full-access` 必须用户在会话内显式选择，且在输入框区域常驻标识。
- 多客户端（桌面+手机）同时在线时，"第一个响应生效"，不得由 server 代答。测试脚本（如 `test/claude-probe.mjs`）里的自动 accept 只允许存在于 `test/`，不得进入产品代码路径。

## 7. 进程、安装与探测

- 可执行文件只做**解析**（参数 → PATH → 常见安装目录），不自动下载、不自动安装、不自动升级、不在后台升级。升级由用户在「设置 → 智能体」或状态栏 CLI 更新入口确认后触发，见下文 `agent.update`。
- POSIX 目标的 PATH：daemon 经 SSH 非交互启动，拿不到 `.bashrc`、nvm 设置的 PATH。daemon 启动时把常规用户目录、自身 Node 所在目录、Volta、nvm、fnm 各版本的 `bin` 追加到 PATH 末尾，三种 Agent 的解析、版本检测、安装与升级共用，用户已有目录的优先级不变。Codex、pi 等 `#!/usr/bin/env node` 脚本启动时，若所在目录不在用户原有 PATH 里，就把与它同装的 node 目录放到该进程 PATH 最前；终端启动命令同样处理，因为登录 Shell 会重置 PATH。原生程序不受影响。npm 方式升级使用已安装程序所属前缀的 npm，避免多份 Node 时装到别处。实现见 [nodePath.ts](../packages/server/src/nodePath.ts)。
- 用户填写的可执行文件路径可以是绝对路径、`~/…` 或相对路径，后两种以目标机用户主目录为准，由 daemon 换成绝对路径后再使用。检测、对话、终端与定时任务共用这一规则（[agentPath.ts](../packages/server/src/agentPath.ts)），避免检测通过、在项目目录启动时却找不到。
- 例外：「设置 → 智能体」在检测到未安装时提供用户确认后的一次性安装（`agent.install`，仅本机 IPC 与 SSH）。默认运行 `npm install --global <官方包>@latest --registry=<官方源或 npmmirror 镜像>`，包名与源地址为常量（`packages/protocol/src/agentInstall.ts`），确认框展示完整命令；不改包内容、不打包分发二进制（R5）、不安装后自动登录或开会话（R2、R9）。npm 原始输出不进日志，只把裁剪后的错误行返回发起方。
- `agent.install` 的官方脚本方式只用于 Windows 目标上的 Codex，且仅在找不到 npm 时提供。daemon 返回 `npm_missing_script_available`，不自行改用脚本。确认框换成完整脚本命令，用户再次确认后客户端才以 `method: 'script'` 重新发起。命令为常量，即 [Codex 官方 README](https://github.com/openai/codex#installing-and-running-codex-cli) 给出的 `irm https://chatgpt.com/codex/install.ps1 | iex`，由系统自带的 Windows PowerShell 执行，`-ExecutionPolicy Bypass` 只对该进程有效。另设 `CODEX_NON_INTERACTIVE=1`，脚本不会启动 Codex 或卸载其他版本。脚本由 OpenAI 校验下载内容，并把安装目录加入用户 PATH。之后只认脚本固定安装位置的 `--version` 结果，旧程序仍可用不算成功。输出处理、互斥与时限同 npm 方式。后续升级走官方 `codex update`。
- 新版本提示（`agent.updates`）：读取已安装程序的 `--version`，再用 `npm view <官方包> version` 或 registry 的公开 `latest` 接口查询最新版本，每个 Agent 与源每天最多联网一次，失败缓存一小时。按程序真实路径识别安装方式：npm 全局安装提示与 `agent.install` 相同的 npm 命令，Claude 官方安装器提示 `claude update`，Codex 0.126.0 及以上的官方独立安装（真实路径在 `CODEX_HOME/packages/standalone` 下）提示官方 `codex update`，Homebrew 提示对应的 `brew upgrade` 命令，其余不返回命令，桌面端改为提供下文的 npm 另装入口。可由 `agent.update` 直接执行的命令在结果里带 `runnable`。不开会话、不触发 hooks（R9），不自动升级（R5）。
- 例外：「设置 → 智能体」与状态栏 CLI 更新入口在用户确认后可执行上述白名单升级命令（`agent.update`，仅本机 IPC 与 SSH，直连来源被拒绝）。白名单只有三类，全部由常量与已解析的可执行文件路径拼成，不接受用户输入的命令：npm 安装方式的 `npm install --global <官方包>@latest --registry=<源>`（与 `agent.install` 相同）、Claude 官方安装器的 `claude update`、Codex 的官方 `codex update`（0.126.0 起提供，已在 0.172.0 上用 `codex update --help` 核实）。Homebrew 等其他方式只展示命令、不执行。When no install method is recognized and no command is returned (for example, a binary unpacked by hand), both entries offer the confirmed `agent.install` flow instead: npm installs a separate official copy, the existing program is left in place, and QingCode saves the new path when the target would otherwise keep using the old copy. npm never runs with `--force`.确认框展示完整命令，执行前后各读一次 `--version`，以升级后的版本是否达到最新（最新版本未知时是否高于升级前）判定成败，不看退出码。同一 Agent 与 `agent.install` 共用互斥（`agent.update` 忙碌时报 `update_busy`），最长 10 分钟、3 分钟无输出即终止。命令输出不进日志（日志只记“用户发起升级”与结果），失败时只把去掉控制序列的输出末尾（≤4 KiB）返回发起方。升级不开会话、不触发 hooks、不自动登录，仍不自动或后台升级（R2、R5、R9）。
- 安装检测只检查文件是否存在或运行官方 CLI 的 `--version`。认证状态由目标机按需查询，沿用对话的运行用户、程序路径、配置目录和环境。同一个 Agent、程序路径、配置目录和 pi 提供方的结果可供各端复用一分钟。手动检测可跳过已有结果，并发的同一探测共用在途查询。配对手机可保存状态枚举和 pi 提供方，按电脑和目标隔离。打开新建对话时核对电脑的上次检测结果，缺少匹配记录时才探测相应 Agent。检测失败可手动重试。
- Codex 优先复用相同配置的现有 app-server，调用 [`account/read`](https://learn.chatgpt.com/docs/app-server#1-check-auth-state) 并设置 `refreshToken: false`，其余情况运行 [`codex login status`](https://learn.chatgpt.com/docs/developer-commands?surface=cli#codex-login)。pi 1.6.0 及以上按指定提供方运行 [`pi auth check --provider <id> --json --no-refresh --offline`](https://github.com/earendil-works/pi/blob/v1.6.1/packages/coding-agent/docs/cli.md#authentication-commands)。
- Codex 换号检查仅供本机和 SSH 管理。常驻 app-server 初始化后用 [`account/read`](https://learn.chatgpt.com/docs/app-server#1-check-auth-state)（`refreshToken: false`）取得账号标识，只在进程内保留规范化邮箱的摘要或 API key 模式。展开 Codex 设置、打开用量详情、在这些界面刷新或窗口重新获得焦点时，用同一程序和配置目录短暂启动独立 app-server 做同样的只读查询。缺少邮箱、未登录或检测失败时不推断换号。用户点击重启后再次核对进程和账号变化，仅空闲时按原配置重启。
- Claude 2.1.268 及以上通过官方 `claude auth status --json` 只读查询认证状态，按 §3.2 处理结果。见 [认证检测代码](../packages/server/src/workspace/agents/authStatus.ts)。
- 认证检测不开会话、不发 prompt、不主动刷新 token。默认只返回状态枚举和适用的缓存剩余时间，CLI 原始输出不进日志。认证状态表示目标机上官方程序可见的配置。超时或不支持时显示「无法确认认证状态」。TLS 直连仅支持目标的默认程序和配置，自定义路径或目录须经本机 IPC 或 SSH。
- The account view requests `agent.authStatus` with `details: true`. It bypasses the target's status cache. Only status is reusable by ordinary probes. The client keeps the parsed display fields in memory, never on disk, and reuses them for 5 minutes. After that it shows them while it rechecks in the background. Signed-out and mismatched accounts are rechecked on every view. A manual refresh forces a query, and the sign-in terminal or an Agent restart discards the entry. Codex shares a short-lived `account/read` probe with the account change check, always with `refreshToken: false`. Return only the available display fields (method, email, plan, organization or workspace) and an optional running-account mismatch flag. Pi reports provider status and method only. Never infer an email from a key, provider or session.
- 子进程：stdio 管道、不经 shell（Windows `.cmd` 例外需转义，已实现）；daemon 退出时结束子进程；Claude 终端会话走 PTY，终端空闲休眠沿用终端策略。
- 版本固定：Agent SDK 版本、vendor schema 对应的 codex 版本写在 mvp 与本文 §8；升级时同步更新 schema 生成物与映射表并回归 e2e。

## 8. 新增或修改适配器检查清单（PR 必填）

1. 列出主流程、探测和回退使用的接口或只读数据来源。公开接口注明官方文档和最低支持版本。接入范围见 §2。
2. 确认没有读取鉴权配置或凭据、持久写入 Agent 用户配置，或代办 Claude 认证变更。Claude 认证状态查询按 §3.2 执行。
3. `clientInfo` / 标识是否未变？是否新增 experimental 能力？
4. 审批：新工具/新请求类型如何映射，是否可拒绝？
5. 是否有自动发送 prompt、自动重试、自动审批？（默认必须为"否"）
6. 日志是否经 `redact()`；单测覆盖映射纯函数；用真实 Agent 录制的样例回放（t3code 同要求）。
7. 不支持的方法：返回 JSON-RPC `-32601`，并在适配器文档中写明"不支持"的决定（t3code："Every provider adapter needs a decision, even if the decision is 'not supported here'"）。
8. 界面文案过一遍 §5。
9. 升级 Claude Agent SDK 或调整 Claude 对话入口时，复核[终端聊天与 SDK 额度跟踪](claude-usage.md)，记录上游结论和适用版本。

当前固定版本：codex-cli 0.172.0（vendor schema）、`@anthropic-ai/claude-agent-sdk@0.3.332`、验收用 Claude Code 2.1.331。

## 9. 现状核查（2026-11-26）

| 项 | 结论 |
|---|---|
| Codex `clientInfo` | 使用 QingCode 自己的名称、标题和固定握手版本 |
| 未声明 `experimentalApi` | 合规 |
| 代码中无读取 `auth.json` / `.credentials.json` / 钥匙串 | 合规 |
| Claude 使用目标机已装 `claude`，构建排除 SDK 原生二进制 | 合规（R5） |
| Claude 默认使用 SDK 对话，驱动用户自己安装并登录的官方 CLI，用户决定审批与权限模式 | 见 §3.2、§5 |
| Claude SDK 进程的入口标签为 `qingcode` | 如实标识，官方尚未表态，见 §3.1 |
| 额度来源 `account/rateLimits/read`、`rate_limit_event` | 合规 |
| 桌面和手机的 Codex 总用量来源 `account/usage/read`（稳定面，用户打开详情时读取，2 分钟节流） | 合规 |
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
