# Agent 适配规范（Codex / Claude / 后续 Agent）

> 状态：v1（2026-11-26），2026-12-11 Claude 切换到交互式 CLI（§2.1、§2.2）。适用于 `packages/server` 内所有 Agent host / bridge、`packages/codex-client`、桌面端与手机端涉及 Agent 的界面。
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
| R3 | 直接调用厂商私有 HTTP 接口（ChatGPT backend、claude.ai 内部 API、用量/额度抓取接口等） | 厂商服务走公开接口。目标机上的只读数据见 §2，离线用量报表见 §4 |
| R4 | 伪造客户端身份：`clientInfo.name` 用 `codex_vscode`/`codex_cli_rs` 等官方名，伪造 User-Agent、伪造 Claude Code 指纹/请求头 | Codex 用 `clientInfo.name` 归属合规日志；冒充即身份欺骗 |
| R5 | 修改、打补丁、反编译、替换官方可执行文件，或打包分发 `claude`/`codex` 二进制 | Anthropic 仅豁免"unmodified Claude Code binary"；预装/内置 Claude Code 需另签商业条款 |
| R6 | 多账号轮换、自动切号、共享账号池、把一个账号的额度提供给他人（含经手机网关给第三方用） | 双方条款均禁止共享凭据、规避限额；Anthropic AUP 明确禁止"route requests through consumer subscriptions" |
| R7 | 自动应答审批、伪造 Agent 不支持的权限模式、默认 `bypassPermissions`/`--dangerously-*` | t3code："Never emulate missing permission modes… do not fake a mode by auto-answering approvals" |
| R8 | 为绕过沙箱/审批把文件复制进项目目录、改写 Agent 配置文件（`~/.codex/config.toml`、`~/.claude/settings.json`）来放权 | 规避安全措施 |
| R9 | 后台探测（版本、可用性、额度）时开启会话、启动 MCP、触发 hooks 或登录流程 | t3code 同条；后台无意中消耗额度/触发风控 |
| R10 | 产品、功能、图标使用 "Claude Code"、"Codex" 作为自有名称或仿制其视觉 | 商标/品牌规则（§5） |
| R11 | 日志、错误报告、遥测中出现 token、API key、完整 prompt 以外的凭据字段 | 已有 `redact()`，新增日志点必须走它 |
| R12 | 代办任何 Claude 用户的认证变更，或读取其鉴权配置、接触凭据。官方 SDK 和 CLI 同样受此限制。只读状态查询按 §3.2 执行 | 用户在目标机自行管理认证，Claude Code 在运行时使用既有认证 |

## 2. 允许的接入方式（白名单）

Agent 交互使用下表所列的官方公开能力，须适用于当前集成场景。新增公开接口须在 PR 中注明官方文档链接。

允许只读访问目标机上与集成相关的非鉴权数据。可使用官方只读接口，或直接读取、监听和解析 Agent 保存的文件，无需文件格式已公开。会话列表、历史消息、工具记录及聊天视图都可以使用这些数据。鉴权配置和凭据仍按 R1、R12 处理。

| Agent | 接口 | 说明 |
|---|---|---|
| Codex | `codex app-server`（JSON-RPC over **stdio**） | 使用 v2 稳定面和 §3.1 中单列的公开实验能力。稳定 schema 来自 `codex app-server generate-ts / generate-json-schema`，固定在 `vendor/codex-protocol`，升级 codex 版本时重新生成 |
| Claude | 目标机用户自己安装的官方交互式 `claude` | 在 daemon 托管的 PTY 里运行。按 §2.1 读取会话数据，按 §3.2 查询官方认证状态 |
| pi | `pi --mode rpc`（官方 RPC 模式，JSONL over stdio；文档见 pi 包内 `docs/rpc.md`、`docs/rpc-commands.md`） | 驱动用户已安装的 pi。会话列表目前只读解析 `docs/session-format.md` 记录的格式。pi 无审批机制，界面须如实标注 |
| 其他 | ACP（Agent Client Protocol）标准实现 | 严格按规范：不做 agent-id 特判、不加厂商私有扩展 |

禁止：WebSocket 等官方标注 experimental/unsupported 的传输（Codex WebSocket 传输明确 "experimental and unsupported"）；未开启前提下调用 experimental 方法。

### 2.1 Claude 只使用官方交互式 CLI

Claude 会话统一在目标机的 PTY 里运行用户已安装的 [官方交互式 CLI](https://code.claude.com/docs/en/cli-reference)，沿用其既有登录和配置。QingCode 禁止通过 Agent SDK `query()` 或 `claude -p` 启动会话。登录、登出与提供方配置仍由用户在官方程序中完成，认证检查按 §3.2 执行。

`codex.open` 保留元数据握手，返回 `capabilities.chat: false` 和空 `initialize`。结构化对话的请求返回「Claude 只能在终端中使用」和 `chat_unavailable`（JSON-RPC 错误的 `data`）。`model/list` 读原有模型缓存或官方模型别名。现有终端续接列表和复制会话位置使用 SDK 的 [`listSessions()` 与 `getSessionInfo()`](https://code.claude.com/docs/en/agent-sdk/sessions)。聊天视图可按 §2 直接读取 Claude 的 JSONL 会话文件，或使用 [`getSessionMessages()`](https://code.claude.com/docs/en/agent-sdk/typescript#getsessionmessages) 等只读 SDK 接口和公开 Hook。额度按 §4 从状态栏接收。

### 2.2 终端对话模式

终端对话模式在 daemon 托管的终端里运行用户自己安装的官方交互式 CLI（`claude`、`codex`、`pi`）。客户端可以展示 CLI 绘制的终端，也可以为同一会话渲染聊天视图，按本节的输入规则操作同一个 PTY。实现见 [启动计划](../packages/server/src/terminal/agentLaunch.ts) 与 [官方参数](../packages/protocol/src/agentTerminal.ts)。

- **启动**：server 按 §7 的规则解析可执行文件，在登录 Shell 里运行 CLI，Windows 用 PowerShell 的 `&` 调用。普通终端在 CLI 退出后回到 Shell，Claude 派发终端随 CLI 退出。可使用 CLI 的公开命令行参数和 `-c` 一类只作用于本进程的配置覆盖，常用的有：Claude [`--session-id`、`--resume`、`--fork-session`](https://code.claude.com/docs/en/cli-reference)，Codex `resume`、`fork` 子命令，pi `--session-id`、`--session`、`--fork`。配置目录沿用 `CLAUDE_CONFIG_DIR`、`CODEX_HOME`。
- **自动化输入（适度开放）**：终端是 CLI 的普通交互界面，QingCode 可以为便利功能向 CLI 写入输入，例如把用户选中或指定的内容填入输入框、发送切换目录或查询状态的斜杠命令（如 `/cd`、`/pwd`、`/status`，以及预热领取时续接原会话的 `/resume <会话 id>`）、在 QingCode 专用空目录里确认目录信任提示。用户可见的提示词默认只填入不提交，由用户按回车；用户明确发起的功能（如一键继续、定时任务）可以代为提交。
- **自动化红线**：只要不触及以下两类，就不需要逐条审批。
  - 危险操作：代答工具审批或权限请求（R7），附带 `--dangerously-*`、`bypassPermissions` 一类放权参数，确认用户项目或用户主目录的信任提示，为放权改写 Agent 配置（R8）。
  - 鉴权：代发 `/login`、`/logout` 等认证命令、代答登录或账号选择提示，以及读写凭据（R1、R2、R12）。
- **用户配置**：不持久写入 `~/.claude/settings.json`、`~/.codex/config.toml` 等用户配置和目录信任文件。允许只作用于本进程的配置覆盖。
- **只读显示**：可以读取终端输出判断就绪、当前目录或提示类型，也可以按 §2 读取会话数据来渲染聊天视图。
- **环境**：终端环境按名字剔除继承的 Agent 会话标记（`CLAUDECODE`、`CLAUDE_CODE_ENTRYPOINT`、`CLAUDE_CODE_SESSION_ID` 等），避免 CLI 误判为嵌套会话或沿用父进程的入口标签。QingCode 不为终端里的 CLI 设置入口标签，由 CLI 使用自己的默认值。
- **与对话互切**：在同一 PTY 的终端和聊天视图之间切换时，沿用原会话。切换到独立的终端或结构化会话时按各 Agent 的续接或分支能力处理。Codex 和 pi 使用 `fork`、`--fork` 或对话侧的分支接口。Claude 的历史会话使用 `--resume`，终端之间分支使用 `--fork-session`。一个会话只交给一个进程写入。Codex 无法预先指定新会话 id，终端转对话时用官方 `thread/list` 按目录和时间找到对应会话。
- **终端分支名称**：电脑和手机创建分支时传入「原标题（分支）」。daemon 按目标 CLI 版本，在 Claude 2.1.76 与 pi 0.78.0 起通过官方 `--name` 为新分支持久化名称。旧版或版本未知时照常打开分支。Codex 的 `fork` 保持原生启动参数，会话列表以 CLI 保存的名称为准。见 [Claude CLI](https://code.claude.com/docs/en/cli-reference)、[pi CLI](https://github.com/earendil-works/pi/blob/v1.6.1/packages/coding-agent/docs/cli.md) 和 [Codex CLI](https://learn.chatgpt.com/docs/developer-commands?surface=cli#codex-fork)。
- **预热**：用户开启「终端预热」后，daemon 可提前启动 CLI。可以在项目目录启动，也可以在 QingCode 专用空目录（如 `~/.qingcode/cli-prewarm`）启动，并只为该目录附加进程级信任覆盖（如 Codex 的 `-c projects=...`）或确认该目录的信任提示。领取时可用 CLI 的切换目录命令切到目标项目并核对当前目录，核对失败就结束该进程，在目标目录正常启动。用户发起续接原会话（「在终端中继续」且不分支）时，切换目录后再提交官方的 `/resume <会话 id>`，以 CLI 上报的会话 id 与原会话一致为准（Claude 由 `SessionStart` Hook 带回，未登记该 Hook 的 CLI 不走此路径），超时同样结束该进程并以 `--resume` 正常启动；分支仍正常启动。遇到登录、升级或目标项目信任提示时，交给用户处理或回退为正常启动，不代答。未领取的进程在声明撤销或过期时结束。
- **状态识别**：daemon 读取终端输出中的 [OSC 7501 Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status)，CLI 发出能力查询 `OSC 7501;?` 时只回答终端支持的状态与类型，不写入其他输入。CLI 自报的运行中、等待审批、等待回答、需要登录、完成与出错用于标签和侧栏提示，不代答审批（R7），说明文字不写日志。Windows ConPTY 会丢弃输入中的 OSC 应答，pi 终端因此设置官方的进程级环境变量 `PI_PROGRAM_STATUS=1` 直接自报。没有自报时（如 Windows 上的 Claude：它要等查询应答才自报，且无进程级强制开关）按只读推断补齐：终端标题的状态标记（Claude 工作中 ◐◑ 或盲文转圈、空闲 ✳）优先于输出节奏判断运行中；用户提交后经历运行再转为空闲记为完成，下次输入清除；Claude 运行途中屏幕底部出现选项列表时记为等待审批（含「Do you want to」）或等待回答。推断不写入任何输入、不记录标题与屏幕文字。Claude 终端另经官方 CLI 参数 `--settings <文件>` 为本次启动登记 [HTTP Hook](https://code.claude.com/docs/en/hooks)（参考 Orca 的 Hook 优先做法），只作用于该进程，不改用户配置：daemon 在 `127.0.0.1` 随机端口接收 `UserPromptSubmit`、`PreToolUse`、`PostToolUse(Failure)`、`PermissionRequest`、`Notification`、`Elicitation(Result)`、`Stop(Failure)`、`SessionEnd`（Claude 不对 `SessionStart` 发 HTTP Hook）。`SessionStart` 改用官方 command Hook 的 exec 形式（`command` + `args`，不经 Shell，CLI 2.1.139 起），由 daemon 自己的 Node 运行一个只转发、不输出的小脚本，把负载 POST 到同一回环端口；本机 daemon 以 Electron 的 node 模式运行时经 `cmd /d /c` 或 `/bin/sh` 包装设置 `ELECTRON_RUN_AS_NODE`。CLI 里 `/clear`、`/resume` 后，新会话 id 随 `SessionStart` 立即到达，终端随即改关联；旧版 CLI 仍等下一次 Hook 事件，期间不做空闲休眠，免得接回旧会话。daemon 按可执行文件探测并缓存 CLI 版本，只登记该版本认得的事件（旧版遇到不认识的事件会作废整份设置），版本未知时维持原有 HTTP 事件、不登记 `SessionStart`。按每个终端的随机令牌（经 PTY 环境变量 `QINGCODE_HOOK_TOKEN` 由 Claude 填入请求头，设置文件只含端口）分发；PTY 环境补上回环地址的 `NO_PROXY`。普通终端的 Hook 立即返回空 200，只取事件名、`tool_name`、`agent_id`、`notification_type`、`reason`、`source`、`session_id`、`cwd`，负载不落盘不写日志。CLI 里 `/cd` 后，主会话 `SessionStart`、`UserPromptSubmit`、`Stop` 带来的新目录记为终端的 `agentCwd`（只用于客户端解析输出里的相对路径，终端归属、休眠接续仍按启动目录；工具与子 Agent 事件的目录不采纳）。收到过 Hook 的终端以 Hook 为准：提交与工具调用为运行中，`AskUserQuestion` 与 `Elicitation` 为等待回答，`PermissionRequest` 为等待审批，`Stop` 为完成；后台子 Agent（带 `agent_id`）的工具调用不改主会话状态。按 Esc/Ctrl+C 后标题或 OSC 7501 转为空闲视为中断，审批后工具运行期间标题转为工作视为已回答，Hook 认为空闲而标题在工作（手动 `/compact`、后台任务唤醒）时显示运行中。未收到 Hook（旧版 CLI、策略禁用 Hook）时沿用上述自报与推断。实现见 [programStatus.ts](../packages/server/src/terminal/programStatus.ts)、[agentInference.ts](../packages/server/src/terminal/agentInference.ts)、[claudeHookStatus.ts](../packages/server/src/terminal/claudeHookStatus.ts) 与 [claudeHookServer.ts](../packages/server/src/terminal/claudeHookServer.ts)。
- **会话跟随**：终端里的 CLI 换到另一会话后，daemon 改关联终端的会话 id，并在 `term.activity` 里带上 `agent` 下发，电脑与手机据此移动侧栏标记，空闲休眠后也接续新会话。Claude 见上文的 `SessionStart`。pi 没有 Hook 配置，终端启动时加官方参数 `--extension <文件>`，只为本次启动加载 daemon 生成的小扩展：pi 在启动以及 `/new`、`/resume`、`/fork` 后都会重新加载扩展并发出 `session_start`，扩展读 `ctx.sessionManager.getSessionId()`，连同 `reason` POST 到同一回环服务（`/pi/session`，令牌同样经 `QINGCODE_HOOK_TOKEN`）；扩展不注册工具或命令、不弹界面、不输出，失败静默。Codex 的 Hook 要写入 `CODEX_HOME` 的 `hooks.json` 并在 `config.toml` 里记录信任（0.129 起需用户审核），属于修改用户配置并代替用户通过审核，不采用（Orca 的做法即如此）。Codex 改由电脑端推断：同目录只有一个 Codex 终端时，取它启动后新建、比当前会话更新、`thread/list` 来源为 `cli`（交互式终端，区别于对话模式的 `appServer`）且未被其他终端认领的最新会话，经 `term.agentSession` 告知 daemon；同目录有多个 Codex 终端时不跟随。推断随对话列表刷新，`/new` 后通常要等首次提问写下会话记录才能跟上；在同目录用 QingCode 以外的 Codex 交互式终端新建会话时可能误认。实现见 [piSessionExtension.ts](../packages/server/src/terminal/piSessionExtension.ts) 与桌面 [agentTerminals.ts](../apps/desktop/src/renderer/src/features/terminal/agentTerminals.ts)。
- **Claude 派发**：收到首轮任务或追问后，等输入框就绪，再写入一行引导语和一次括号粘贴，按正文的 UTF-8 字节数等待 ConPTY 摄入，再单独发送回车。登录、升级提示需要用户处理。QingCode 只对本次任务创建的独立工作区代发一次回车确认，且提示须明确限于该目录、当前已选中同意。弹窗默认选中拒绝或 Claude 要求信任整个源仓库时，任务等待用户在终端处理。
- **Claude 派发审批**：该进程的原生 HTTP `PermissionRequest` Hook 可等候最多 600 秒。界面中的用户或经 §2.3 授权的主控可单次批准或拒绝，daemon 经原请求返回决定。超时和 CLI 撤销请求时释放等待，提问及 elicitation 由用户在终端回答。工具摘要与 `Stop` 的最终回复只为派发登记读取，不写日志。Windows 同样走原生 HTTP Hook，应答不经过命令脚本。
- **附件**：粘贴或拖入的文件写到项目内 `.qingcode/terminal-paste/`（目录自带 `.gitignore`），再把路径粘贴进 CLI 输入框，由用户决定是否发送。

### 2.3 跨目标派发（T55）

一个连接上的 Agent 对话（主控）可以经 QingCode 把任务派给另一个已连接目标上的 Agent（执行方）。这是 QingCode 替用户发起对话，不是新的驱动通道：Codex 和 pi 执行方分别经 app-server 和 RPC 运行，Claude 执行方在 daemon 托管的终端中运行，任务结束后可接续。见 [T55](tasks/T55-cross-target-delegation.md)。

- **发起方式**：用户可从桌面直接派发。Agent 自主派发须由用户开启。确认允许使用已连接目标后，可选全部本机和 SSH 主控连接，也可限制到指定连接。界面注明派发消耗执行方账号的额度（§4）。
- **权限由用户确认**：手动派发为 Codex 和 Claude 预选「完全访问」，由用户点击标明访问档位的按钮确认，也可在本次任务更改。自主派发只有在用户确认允许使用已连接目标后才采用这个默认档位，未确认且执行方未单独配置时用「替我批准」（Codex `auto_review`、Claude `auto`），执行方自主做完，只有官方审查判为需要确认时才停下；派发不提供 plan 档。「交给当前对话安排」时，用户在对话框里为每个执行方选择并确认档位（完全访问须确认），backend 登记后由主控随后对同一执行方的派发按次取用，30 分钟内有效。旧的显式访问档位继续有效，pi 按自身配置。主控的请求不能指定或提升访问模式（R7、R8）。
- **审批和提问默认只由用户应答**：执行方会话产生的审批、提问照常进入桌面和手机的待处理入口。派发链路上的 daemon、backend 和主控 CLI 默认不提供应答接口（§6）。
- **R7 例外：主控代批（用户显式开启）**：设置里的「主控代批」默认关闭，开启时须确认并说明主控 Agent 会替用户批准执行方的命令、改文件等请求。开启后，Agent 经 CLI 派发且有发起对话的任务，其**工具审批**（Codex 的命令与补丁审批、权限请求，Claude 的权限请求）可由主控 Agent 经 `agents approve` 答复。答复仍经各 Agent 官方的审批应答通道回给原请求（Codex app-server 的审批响应、Claude 原生 `PermissionRequest` HTTP Hook），只接受单次批准或拒绝，不提供「本会话一直允许」，不改变访问档位，不改写 Agent 配置（R8 不变）。Agent 向用户提的问题（AskUserQuestion、elicitation）和用户在界面发起的任务不适用，仍只由用户回答；用户随时可以在执行方对话里自己答复，以先到的为准，后到的返回 `already_resolved`。日志只记任务 id、请求 id 和决定，不记审批摘要正文。
- **深度为 1**：由派发发起的轮次不注入派发工具，执行方不能继续派发。并发受每个 daemon 和桌面的上限约束。
- **范围**：执行方只能在用户已登记且受信任的项目目录内运行。主控只能读写自己派出的任务。日志只记任务 id、目标、Agent 和状态，不记提示词和结果正文。
- **终端主控**：Codex 用官方启动参数为本次交互式 CLI 登记 stdio MCP，在支持的版本上使用独立进程。Claude 用 `--mcp-config` 加载 daemon 生成的本地工具，遵守目标机的 MCP 策略。pi 用 `--extension` 加载本次启动的工具。工具按实际终端进程绑定桌面路由，领用前的预热进程没有派发权限。终端主控从工具读回结果，审批仍走执行方的官方通道和已有设置。

## 3. 身份与认证

### 3.1 客户端身份

- Codex 由 daemon 为每条 stdio 连接发送一次 `initialize` 和 `initialized`。`clientInfo` 使用 QingCode 自己的名称 `qingcode-next`、标题 `QingCode Next` 和固定版本 `0.0.0`。SSH 部署仍用 Server 的真实构建版本。客户端不得再发 `initialize`。
- 默认**不声明** `capabilities.experimentalApi`。确需实验接口时：单独评审、注明方法名与官方说明、在 `codex.open` 结果里暴露开关，默认关。
- Codex 下一条提示词建议可按目标显式启用，默认关闭。在 0.172.0 及以上使用官方公开的 [`thread/sample` 和 `thread/sample/cancel`](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server-protocol/src/protocol/v2/thread_sample.rs)。用户开启后随进程初始化协商 `experimentalApi`，在 `codex.open.capabilities.promptSuggestions` 回传实际可用性。采样只随用户消息完成的成功轮次触发一次，继承当前提供方并计入其额度。官方采样不执行工具调用，建议只供用户填入草稿。超时、新一轮开始或会话结束时取消，无自动重试。
- Codex 后台任务可在电脑上按目标显式启用，默认关闭。Codex 0.172.0 及以上协商 `experimentalApi` 后使用官方 [`thread/backgroundTerminals/list` 和 `thread/backgroundTerminals/terminate`](https://developers.openai.com/codex/app-server#clean-background-terminals)。`codex.open.capabilities.backgroundTasks` 回传当前进程能力。daemon 读取现有会话的后台终端并同步任务快照，用户点按后按官方进程标识逐项停止。版本过旧或列表接口不可用时隐藏任务入口。pi 的[官方 RPC](https://github.com/earendil-works/pi/blob/v1.6.1/packages/coding-agent/docs/rpc-commands.md)没有对应的后台任务列表与逐项停止接口。
- 若面向企业分发：先联系 OpenAI 加入 known clients list（官方文档要求）。
- Claude 终端沿用官方交互式 CLI 的默认入口 `cli`。启动时清除可能从父会话继承的 `CLAUDECODE`、`CLAUDE_CODE_ENTRYPOINT`、`CLAUDE_CODE_SSE_PORT` 和 `CLAUDE_AGENT_SDK_VERSION`，由 CLI 自己选择入口标签。
- pi 使用官方 RPC，协议没有 `clientInfo` 握手。桥向 QingCode 客户端报告实际 pi CLI 版本。

### 3.2 认证归属

- **用户在开始对话前按官方方式为目标机上的 Agent 完成认证**。Codex 用 `codex login`，或通过 app-server 的 `account/login/start` 在官方页面完成自用登录，见 §3.3。用户在官方 `claude` 中运行 `/login`，在官方 `pi` 中完成提供方配置。
- Claude 登录、登出、切换账号、提供方鉴权配置和凭据维护，由用户在目标机上按官方方式操作。桥接层启动用户指定的官方 CLI，既有登录状态和认证优先级由 CLI 自己处理。用户可指定现有 `CLAUDE_CONFIG_DIR`，QingCode 仅把目录路径交给 CLI。见 [Claude Code 认证说明](https://code.claude.com/docs/en/authentication#authentication-precedence)。
- **允许通过官方接口只读查询 Claude 认证状态**。`claude auth status --json` 用于判断是否已认证及认证方式，`query.accountInfo()` 可用于 §4 的订阅额度适用性判断。只使用必要的非敏感字段，例如登录状态、认证方式和订阅类型。丢弃邮箱、组织等无关字段，禁止缓存、转发或记录官方接口的原始输出。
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

- 引导从桌面或手机对活动轮次发 `turn/steer`。pi 使用官方 `steer` RPC（安装包 `docs/rpc-commands.md`），收到原生用户消息事件后回显。
- 持久会话的引导归属保存在 QingCode daemon 状态目录的 `steering/`，只记录消息标识及轮次归属。临时会话只在内存记录。
- 运行中发送默认排队，桌面与手机各自保存设置，可改为引导或打断后发送。普通正文和技能可引导，Agent 自行判断是否接受其斜杠输入。压缩、审查轮次、QingCode 会话操作、能力不支持或 Agent 明确拒绝时保留队列。轮次已结束时，输入框的新消息按普通消息发送。送达结果未确认时保留草稿，不自动重发。打断失败时消息留在队首并暂停。引导不代答任何审批。
- 停止要撤掉尚未处理的排队消息。pi 按官方 `docs/rpc-commands.md` 先 `clear_queue` 再 `abort`；旧版清不掉队列且有未送达引导时结束该持久会话进程。撤回而未回显的引导，客户端按未送达处理，不自动重发。
- 不由用户输入发起的运行要建立轮次：pi 的 `agent_start` / `turn_start`（以 `agent_settled` 结束，见 pi 包内 `docs/json.md`）。
- 计划清单：Codex 原生 `turn/plan/updated`。Claude 计划由 CLI 界面展示。
- 命令列表只读运行中的会话（pi `get_commands`），不为读取它启动进程（R9）。

- 手动压缩只在用户确认后执行。Codex 用公开的 [`thread/compact/start`](https://developers.openai.com/codex/app-server)，pi 用官方 RPC `compact`（随安装包提供的 `docs/rpc-commands.md`）。Claude 由用户在终端使用官方命令。压缩减少上下文占用，已用账号额度不会恢复。
- Codex 目标与评审分别走稳定的 [`thread/goal/*` 和 `review/start`](https://learn.chatgpt.com/docs/app-server)。目标和评审均由用户显式操作，相关事件沿用对话回放。
- pi 透过官方 RPC 显示扩展通知、重试和已运行会话的 `get_session_stats` 累计读数。压缩说明通过 `compact.customInstructions` 发送。MCP 登录仍由目标机的 pi 处理。参见 [pi RPC](https://github.com/earendil-works/pi/blob/v1.6.1/packages/coding-agent/docs/rpc-commands.md)。

- Codex 额度使用官方 `account/rateLimits/read` 与 `account/rateLimits/updated`。Claude 只收[官方 CLI 状态栏](https://code.claude.com/docs/en/statusline)上报的五小时和每周窗口，按配置目录缓存并推送；缺少读数时显示暂无数据。读取额度不启动进程。pi 只提供会话用量。每个会话的 `get_session_stats` 至少间隔 2 分钟，间隔内合并补读，本轮用量仍随事件上报。
- 目标机历史用量可读取用户已安装的 [ccusage](https://ccusage.com/guide/cli-options) 逐日 JSON。桌面「设置 → 用量与额度」和手机「用量 → 主机」展示目标机的文件历史统计。用户打开 Claude、Codex 或 pi 的用量详情、打开报表或刷新时可以运行固定的 `daily --json --offline --no-cost` 查询，使用已校验的查看设备 IANA 时区进行分日。QingCode 仅接收汇总计数，子进程使用限定环境、独立空配置和超时，Agent 的认证与订阅额度仍走上述官方接口。查询不可用时展示已有的手动报表。见 [T42](tasks/T42-offline-tool-plugins.md#ccusage-逐日报表)。
- 账号总用量只读 Codex `account/usage/read`（不带 `threadId`，取 `summary` 与 `dailyUsageBuckets`）。该方法见 [Codex 0.172.0 官方 app-server 协议](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server-protocol/src/protocol/common.rs#L1423-L1437)及其 `generate-ts` 稳定面生成物（`vendor/codex-protocol/ts/v2/GetAccountTokenUsage*.ts`），不需要 `experimentalApi`。截至 2026-11-27，官方 app-server README 未单列此方法（`account/rateLimits/read` 同样未单列），依据为官方生成的 schema。只在 Codex 会话已打开且用户打开额度详情或点刷新时读取，同一客户端对同一目标至少间隔 2 分钟，不为此启动 Agent（R9）。Claude、pi 没有对应的官方接口，不提供总用量。
- Codex `account/rateLimitResetCredit/consume`、`account/sendAddCreditsNudgeEmail` 等有副作用的账户方法：只能由用户显式点击触发，带确认框，禁止自动调用。
- Codex 自动读取须满足界面可见，并且该目标有运行中的轮次或后台任务，或距上述活动结束不足 15 分钟。同一客户端对同一目标的自动查询默认至少间隔 30 分钟，可选 5 分钟至 6 小时的档位。手动刷新可在空闲时发起，最短间隔 2 分钟。连接、切换目标和历史回放不延长活动时间。兑换重置卡后、恢复操作时确认已重置的额度可即时读取。实施与验收见 [T44](tasks/T44-idle-quota.md)。
- 触发限额（`usage_limit` / `rateLimitReachedType` 非空 / Claude 限额错误）时：**停止**、清晰告知重置时间；禁止自动重试风暴、禁止换号续跑。重试最多 1 次且需退避（≥ 官方给出的重置/`retry-after`）。
- 并发：同一目标同一 Agent 的并发 turn 数由用户操作产生，不做后台批量派发；任何"批量/定时自动发 prompt"功能都必须用户显式开启，并在 UI 标注会消耗其额度。注意 Anthropic："Advertised usage limits… assume ordinary, individual usage"。

## 5. 品牌与界面文案

- 允许：在 Agent 选择器/菜单中显示 "Codex"、"Claude"；"由 Claude 驱动"、"运行本机的 Claude Code"、"使用 Codex CLI" 这类**说明性**文字。
- 禁止：产品名、功能名、Logo 中含 "Claude Code"/"Anthropic"/"OpenAI"/"Codex"；仿制 Claude Code 的 ASCII Logo 或终端视觉；暗示官方合作或背书。
- Agent 图标用中性图形或厂商允许的标识方式，不直接使用厂商 Logo 作为自家按钮主视觉。
- 关于页需写明：QingCode Next 是第三方客户端，与 OpenAI、Anthropic 无隶属关系；所有用量计入用户自己的账号。

## 6. 审批与权限

- 审批请求原样透传：Codex 的 server request 与 decision 选项、Claude 派发的 `PermissionRequest` Hook 按 §2.2 应答；每个请求都必须能被拒绝。
- 只能映射**Agent 原生支持**的决策（Claude 派发只支持单次 allow / deny）；不支持的模式在界面置灰并说明，不在 QingCode 里模拟。
- 默认权限：Codex 用其自身默认；Claude 派发用用户选择的 `--permission-mode`。提升到 `acceptEdits`/`bypassPermissions`/Codex `danger-full-access` 必须用户在会话内显式选择，且在输入框区域常驻标识。
- 多客户端（桌面+手机）同时在线时，"第一个响应生效"，不得由 server 代答。测试脚本（如 `test/claude-probe.mjs`）里的自动 accept 只允许存在于 `test/`，不得进入产品代码路径。

## 7. 进程、安装与探测

- 可执行文件只做**解析**（参数 → PATH → 常见安装目录），不自动下载、不自动安装、不自动升级、不在后台升级。升级由用户在「设置 → Agent」或状态栏 CLI 更新入口确认后触发，见下文 `agent.update`。
- 例外：「设置 → Agent」在检测到未安装时提供用户确认后的一次性安装（`agent.install`，仅本机 IPC 与 SSH）。只运行 `npm install --global <官方包>@latest --registry=<官方源或 npmmirror 镜像>`，包名与源地址为常量（`packages/protocol/src/agentInstall.ts`），确认框展示完整命令；不改包内容、不打包分发二进制（R5）、不安装后自动登录或开会话（R2、R9）。npm 原始输出不进日志，只把裁剪后的错误行返回发起方。
- 新版本提示（`agent.updates`）：读取已安装程序的 `--version`，再用 `npm view <官方包> version` 或 registry 的公开 `latest` 接口查询最新版本，每个 Agent 与源每天最多联网一次，失败缓存一小时。按程序真实路径识别安装方式：npm 全局安装提示与 `agent.install` 相同的 npm 命令，Claude 官方安装器提示 `claude update`，Codex 0.126.0 及以上的官方独立安装（真实路径在 `CODEX_HOME/packages/standalone` 下）提示官方 `codex update`，Homebrew 提示对应的 `brew upgrade` 命令，其余只显示版本。可由 `agent.update` 直接执行的命令在结果里带 `runnable`。不开会话、不触发 hooks（R9），不自动升级（R5）。
- 例外：「设置 → Agent」与状态栏 CLI 更新入口在用户确认后可执行上述白名单升级命令（`agent.update`，仅本机 IPC 与 SSH，直连来源被拒绝）。白名单只有三类，全部由常量与已解析的可执行文件路径拼成，不接受用户输入的命令：npm 安装方式的 `npm install --global <官方包>@latest --registry=<源>`（与 `agent.install` 相同）、Claude 官方安装器的 `claude update`、Codex 的官方 `codex update`（0.126.0 起提供，已在 0.172.0 上用 `codex update --help` 核实）。Homebrew 等其他方式只展示命令、不执行。确认框展示完整命令，执行前后各读一次 `--version`，以升级后的版本是否达到最新（最新版本未知时是否高于升级前）判定成败，不看退出码。同一 Agent 与 `agent.install` 共用互斥（`agent.update` 忙碌时报 `update_busy`），最长 10 分钟、3 分钟无输出即终止。命令输出不进日志（日志只记“用户发起升级”与结果），失败时只把去掉控制序列的输出末尾（≤4 KiB）返回发起方。升级不开会话、不触发 hooks、不自动登录，仍不自动或后台升级（R2、R5、R9）。
- 安装检测只检查文件是否存在或运行官方 CLI 的 `--version`。认证状态由目标机按需查询，沿用对话的运行用户、程序路径、配置目录和环境。同一个 Agent、程序路径、配置目录和 pi 提供方的结果可供各端复用一分钟。手动检测可跳过已有结果，并发的同一探测共用在途查询。配对手机可保存状态枚举和 pi 提供方，按电脑和目标隔离。打开新建对话时核对电脑的上次检测结果，缺少匹配记录时才探测相应 Agent。检测失败可手动重试。
- Codex 优先复用相同配置的现有 app-server，调用 [`account/read`](https://learn.chatgpt.com/docs/app-server#1-check-auth-state) 并设置 `refreshToken: false`，其余情况运行 [`codex login status`](https://learn.chatgpt.com/docs/developer-commands?surface=cli#codex-login)。pi 1.6.0 及以上按指定提供方运行 [`pi auth check --provider <id> --json --no-refresh --offline`](https://github.com/earendil-works/pi/blob/v1.6.1/packages/coding-agent/docs/cli.md#authentication-commands)。
- Claude 2.1.268 及以上通过官方 `claude auth status --json` 只读查询认证状态，按 §3.2 处理结果。见 [认证检测代码](../packages/server/src/workspace/agents/authStatus.ts)。
- 认证检测不开会话、不发 prompt、不主动刷新 token。daemon 只返回状态枚举和适用的缓存剩余时间，CLI 原始输出不进日志。认证状态表示目标机上官方程序可见的配置。超时或不支持时显示「无法确认认证状态」。TLS 直连仅支持目标的默认程序和配置，自定义路径或目录须经本机 IPC 或 SSH。
- 子进程：stdio 管道、不经 shell（Windows `.cmd` 例外需转义，已实现）；daemon 退出时结束子进程；Claude 会话走 PTY，终端空闲休眠沿用终端策略。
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

当前固定版本：codex-cli 0.172.0（vendor schema）、`@anthropic-ai/claude-agent-sdk@0.3.332`、验收用 Claude Code 2.1.331。

## 9. 现状核查（2026-11-26）

| 项 | 结论 |
|---|---|
| Codex `clientInfo` | 使用 QingCode 自己的名称、标题和固定握手版本 |
| 未声明 `experimentalApi` | 合规 |
| 代码中无读取 `auth.json` / `.credentials.json` / 钥匙串 | 合规 |
| Claude 使用目标机已装 `claude`，构建排除 SDK 原生二进制 | 合规（R5） |
| Claude 派发用用户选择的 `--permission-mode`，产品代码无自动审批 / bypass | 合规 |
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
