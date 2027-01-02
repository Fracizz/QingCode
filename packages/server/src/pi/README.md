# pi 适配（T22）

第三个 Agent。QingCode 只是**用户自己已安装并登录的 pi** 的界面：server 内的 pi 桥把
`pi --mode rpc`（官方 RPC 模式，JSONL over stdio）翻译成 codex app-server v2 的 JSON-RPC 形状，
渲染进程继续用 `@qn/codex-client` 的 RPC 与 reducer，界面不分叉。

## 官方协议依据

- 本机 `C:\Users\Administrator\AppData\Roaming\npm\node_modules\@earendil-works\pi-coding-agent\docs\`
  `rpc.md`、`rpc-commands.md`、`json.md`、`message-types.md`、`session-format.md`、`sessions.md`、`windows.md`
- 上游：<https://github.com/earendil-works/pi> （`packages/coding-agent/src/modes/rpc/`）
- 交互使用 `pi --mode rpc`。只读数据来源见 `docs/agent-adapters.md` §2。

## 支持 / 不支持决定表

| v2 方法 | 决定 | 实现 |
|---|---|---|
| `initialize` | 支持（仅桥内部） | 返回 `pi-rpc/<version>`；`codex.open` 结果的 `initialize` 为 `null`，客户端不得再发 initialize |
| `thread/list` | 支持 | 只读解析官方 `session-format.md` 的 `.jsonl` 会话头部（默认 `~/.pi/agent/sessions/`，尊重 `PI_CODING_AGENT_SESSION_DIR`），按 header 的 cwd 过滤，按标准文件名从 `parentSession` 取分支来源 |
| `thread/start` | 支持 | `new_session` + `get_state`；会话 id 用 pi 自己的 `sessionId` |
| `thread/fork` | 支持 | 通过 [官方会话 RPC](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-commands.md#fork) 创建新会话。历史轮次以后一条用户消息为边界；最新轮次使用 `clone` |
| `thread/unsubscribe` | 支持临时会话 | 空闲时释放进程并通知 `thread/closed` |
| `thread/resume` / `thread/read` | 支持 | 元数据请求直接返回会话信息。完整历史经 `switch_session {sessionPath}` + `get_messages` 读取 |
| `thread/turns/list` / `thread/items/list` | 支持 | `get_messages` 历史按用户消息切分，按游标返回轮次或条目，连续分页短期复用同一快照。pi 的原生历史响应上限为 64 MiB，超过时立即报错，客户端仍沿用 QingCode 协议分帧。展开进正文的技能和 `@文件` 收回成标签，中断、压缩和直接执行的命令单独标示 |
| `qingcode/mcp/status` | 文本状态 | 只借用已有空闲会话，`get_commands` 确认存在同名扩展命令后，请求固定的原生 `/mcp`。展示由 RPC `notify` 返回并脱敏的文本 |
| `thread/compact/start` | 支持 | 官方 RPC `compact`，通过轮次和 `contextCompaction` 条目播报结果，可用 `abort` 中断 |
| `turn/start` | 支持**纯文本与 base64 图片** | `prompt {message, images?}`；`disposition=handled` 时本次输入不启动 run，桥自行收尾（扩展命令另行启动了 run 则等 `agent_settled`）。发送前 pi 已自行开跑时拒绝 |
| `turn/steer` | 支持**纯文本与 base64 图片** | 校验 `expectedTurnId`，调用官方 `steer {message, images?}`，以原生 `message_start` 确认用户消息送达 |
| `turn/interrupt` | 支持 | 按 `docs/rpc-commands.md` 先 `clear_queue` 再 `abort`，撤掉未送达的引导。同一轮的重复请求合并处理。`abort` 成功后等待 `agent_settled`，旧版缺少该事件时以 1.5 秒为限。`abort` 失败、超时或仍有可能迟到的输入时，先关 stdin 请求正常退出，必要时强制结束该会话进程，确认退出后才报告中断 |
| `model/list` | 优先借用运行中的会话进程调用 `get_available_models` / `get_state` / `get_available_thinking_levels`，结果缓存；首次无缓存时由目标机用离线 RPC 读取 | 预取采用官方 `--no-session --no-tools --no-extensions --offline`，读完即退出，两端共用结果；`turn/start` 的 `model`/`effort` 经 `set_model` / `set_thinking_level` 切换 |
| `skills/list` | 借用运行中的会话进程 | 官方 RPC `get_commands`，只取 `source: 'skill'`，结果按 cwd 缓存；不为此启动进程，也不扫描资源目录。提示模板与扩展命令仍可直接输入 |
| `qingcode/commands/list` | 借用该会话运行中的进程 | 官方 RPC `get_commands`（扩展命令、提示模板、技能），返回 `{name, description}`，pi 不提供 `argumentHint`；没有运行中的进程时返回空列表（R9）。内置 TUI 命令不在其中 |
| `account/read`、`account/rateLimits/read` | **不支持** → `-32601` | pi 没有通用账号额度接口，`capabilities.rateLimits=false` |
| `qingcode/pi/quota/read` | 仅 OpenCode 提供方 | `openCodeGoQuota`。仅接受提供方 ID。目标机上的 pi 通过系统管道把 API key 直接交给 curl 查询 Go 用量，桥只返回窗口或错误枚举，见 [适配规范 §4](../../../../docs/agent-adapters.md) |
| `thread/name/set` | 支持 | 官方 RPC `set_session_name`（会启动该会话进程）；列表从会话文件头尾读取最近一次 `session_info`，改名记录落在两块之外时仍显示旧名 |
| `thread/archive` / `thread/unarchive` | 支持 | daemon 的 `archiveStore` 记录，不改 pi 会话文件 |
| `thread/revert` | 支持 | 在持久会话进程内加载 QingCode 的扩展，使用官方 `ctx.navigateTree` 导航到所选用户消息之前，再用 `pi.appendEntry` 保存新的会话树位置。无需生成摘要或发送模型请求 |
| `thread/delete` | **不支持** → `-32601` | pi RPC 文档没有对应命令 |
| 审批（`item/*/requestApproval`） | **不实现、不伪造** | pi 没有审批机制；`capabilities.approvals=false`，输入框上方提示「pi 不经审批直接执行工具」 |
| `extension_ui_request` | 展示对话框及输入建议 | `select` / `confirm` / `input` / `editor` 转成 `item/tool/requestUserInput`。在成功轮次结束时或之后收到 `set_editor_text`，将文字作为可选建议广播。按扩展提供的键更新 `setStatus` 与 `setWidget` 的文本，清除及进程关闭时移除。依据 [RPC 扩展 UI](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-extension-ui.md#set_editor_text) |
| 其它未知 v2 方法 | **不支持** → `-32601` | 统一由 `handleRequest` 默认分支处理 |

`codex.open {agent:'pi'}` → `{ initialize:null, lastSeq, agentVersion, capabilities }`，
`capabilities` 取自 `packages/protocol/src/agents.ts`；三端对比见 `docs/agent-capabilities.md`。
pi 未安装时抛 `AgentHostError('agent_unavailable', …)`，文案只提示用户用其原有方式安装/登录，
**不自动下载、安装或升级**。

## 提示词建议

pi 自身的 RPC 没有建议生成命令。目标机上已启用的扩展可以通过 `ctx.ui.setEditorText()` 提供文字。QingCode 在成功轮次结束后把文字显示在空输入框，选中后可编辑，再由用户发送。目标服务用内存同步与最近一轮匹配的建议。

例如，在运行 pi 的目标机执行 `pi install npm:@kliebhan/pi-prompt-autocomplete`，安装 [pi-prompt-autocomplete](https://pi.dev/packages/@kliebhan/pi-prompt-autocomplete#next-prompt-for-rpc-hosts-t3-code)。实际会话使用 `--prompt-autocomplete-next-prompt` 启用建议。将下列启动脚本保存到目标机，把原 pi 路径换成实际安装位置，再把该脚本填入电脑端「设置 → 智能体 → pi」的可执行文件路径。Linux 脚本需有执行权限。扩展生成建议会额外调用模型，计入相应额度。

```sh
#!/bin/sh
for arg do
  case "$arg" in
    --no-extensions|--version) exec /usr/local/bin/pi "$@" ;;
  esac
done
exec /usr/local/bin/pi --prompt-autocomplete-next-prompt "$@"
```

Windows 可使用 `.cmd` 脚本。

```bat
@echo off
for %%A in (%*) do (
  if "%%~A"=="--no-extensions" goto plain
  if "%%~A"=="--version" goto plain
)
"C:\path\to\pi.cmd" --prompt-autocomplete-next-prompt %*
goto :eof
:plain
"C:\path\to\pi.cmd" %*
```

## 命令确认

在目标机将 pi 官方 [`permission-gate.ts`](https://github.com/earendil-works/pi/blob/v1.6.1/packages/coding-agent/examples/extensions/permission-gate.ts) 示例放入用户的 pi 扩展目录（默认 `~/.pi/agent/extensions/`），再启动新的 pi 进程。示例只拦截命中规则的 Bash 工具调用，通过 `ctx.ui.select()` 询问。QingCode 在桌面和手机沿用扩展提问卡片，选择「No」或跳过会拒绝该调用。pi 访问模式仍显示无原生审批。

## 进程与事件

- 临时会话使用 `--no-session --no-tools --no-extensions`，不写入会话历史，依赖扩展提供的模型不可用，显式结束会释放进程。当前电脑版侧聊使用持久会话，临时会话供旧版客户端使用。
- 每个会话一个 `pi --mode rpc` 进程；`cwd` = 会话目录；持久会话空闲 30 分钟关闭 stdin 并结束子进程；
  daemon 退出时结束全部子进程。进程退出且本轮未结束时补 `turn/completed {status:'failed'}`。
- 扩展触发或排队消息续跑的 run 没有对应的 `turn/start`：收到 `agent_start`（或 `turn_start`）且当前无轮次时
  桥自建轮次并回显其中的用户消息，`agent_settled` 时结束。空闲时的扩展消息、压缩、队列变化等事件不开轮次。
  运行期间空闲定时器不关闭进程。
- 事件映射是纯函数 `items.ts`，单测回放 `fixtures/real-prompt.jsonl`（真实 pi 1.6.1 录的一次
  「列出当前目录」prompt；已去掉签名、路径与用户名，不含任何凭据）。
- `bash`/`powershell` → `commandExecution`；`edit`/`write` → `fileChange`（统一 diff）；
  其它工具 → `dynamicToolCall`。`thread/tokenUsage/updated` 来自 assistant 消息的 `usage`（估算），
  轮次结束后用 `get_session_stats` 补会话累计用量和上下文占用。同一会话至少间隔 2 分钟，期间合并补读请求。
- `fixtures/fake-pi.mjs` 是测试用假 pi 进程，回放同一份 fixture，`e2e.test.ts` 用它跑 daemon 全链路。
  真实 pi 的集成测试默认跳过，需 `QN_PI_E2E=1` 显式开启（会消耗用户账号额度）。
- 图片：pi 的 `prompt` 只接受 `ImageContent`（base64 + mimeType）；v2 `image` 的 data URL 去掉头部后放进
  `images`，`localImage` 会读取用户指定的本地文件。`http(s):` 图片 URL 无法转换，返回 `-32602`
  （不自动下载、不外链，也不静默丢弃）。`model/list` 把 pi 模型的 `input` 映射为 `inputModalities`，
  模型声明不含 `image` 时桌面端禁用图片附件并提示。

## 合规检查清单（`docs/agent-adapters.md` §8）

1. 协议：`pi --mode rpc` 官方 JSONL over stdio，命令/事件形状取自上列 pi 包内文档；会话列表只读解析官方公开的
   `session-format.md`。无私有 HTTP / 私有 RPC。
2. 凭据与配置：不读 `auth.json`、models 配置、钥匙串，不改 `settings.json` / `config.toml`。
   会话文件只读，取 header、首条用户消息、会话名、模型与思考档位；子进程原样继承 `process.env`，不注入任何变量。
3. 身份：不新增 `clientInfo`（pi 桥没有 app-server 握手）；v2 线程归属写 `pi-rpc` / `qingcode-next`，
   不冒充 codex/claude 官方客户端；未声明 experimental 能力。
4. 审批：pi 原生没有审批 → 不生成任何审批请求，`capabilities.approvals=false` 并如实提示；
   扩展 UI 对话框只作为提问交给用户，不代答（没有"自动允许"路径）。
5. 自动行为：无自动发送 prompt、无自动重试、无自动审批。可用性用 `--version` 探测；预取模型使用 [官方 CLI 参数](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/cli.md) 关闭持久会话、工具、扩展与自动联网，只发模型元数据请求。
6. 日志：所有 stderr / 错误信息经 `redact()`；日志不输出 prompt 内容与凭据；
   `items.ts` / `sessions.ts` / `turnInput.ts` 的纯函数都有 vitest 单测，并用真实 pi 录制的样例回放。
7. 不支持的方法：统一返回 JSON-RPC `-32601`，并在上表逐条写明决定。
8. 界面文案：Agent 名称显示小写字面量「pi」，图标用中性 `Cpu` 图形；不含 "Codex"/"Claude"/
   "OpenAI"/"Anthropic" 作为自有名称，也不暗示官方背书；额度徽标对 pi 隐藏。

## 已知限制

- 技能及扩展提供的模型依赖正式会话进程。首次运行且未缓存扩展模型时，离线列表只包含当前本机配置中可读取的模型。
- shell 的 `tool_execution_update` 按累积快照转换，工具结果保留文本、可用的真实退出码及 `edit` 的原生补丁。缺少退出码时仅显示失败状态。
- `display: true` 的扩展自定义消息可在实时和历史中查看。仅由它触发的自建轮次没有用户消息，重读历史时并入上一轮，不能按实时轮次 ID 分叉。
- `clear_queue` 返回的文本不回传客户端。旧版 pi 上扩展排入的消息清不掉，`abort` 后若续跑会显示为新轮次，可再次停止。
