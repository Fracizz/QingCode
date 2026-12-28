# T40 对齐 Paseo：引导、轮次与对话能力

目标：以 Paseo 的行为为参照补齐 Claude、Codex、pi 的对话能力。先读 [开发约定](../../AGENTS.md) 与 [Agent 适配规范](../agent-adapters.md)。

## 边界

- 只借鉴行为，不复制 Paseo 源码（许可不同）。参照仓库在 `%TEMP%\paseo-research-26493\paseo`，工作区未检出，用 `git show HEAD:<路径>`、`git grep <模式> HEAD` 读取，不要在里面安装或构建。
- 后续开发只用官方公开接口。Claude 的 `cancelAsyncMessage` 是本任务已交付的存量实现（SDK 运行时提供，公开类型未声明），后续迁移以官方公开能力为准。见 [Agent 适配规范 §2](../agent-adapters.md#2-允许的接入方式白名单)。
- 不读凭据、不调私有接口、不改 `clientInfo`、不开 `experimentalApi`、不自动应答审批。
- 工作区里有其他人未提交的改动。只做定点编辑，不回退、不重排、不格式化无关代码，不执行任何改动 git 状态的命令。
- 不改任何 `package.json`、锁文件、根配置、`docs/mvp.md`、`vendor/`。
- `docs/agent-adapters.md`、`docs/agent-capabilities.md` 由总管统一更新，子任务在报告里给出应写的内容。

## 接口约定

服务端三个桥与两端客户端按下列形状对接。Codex 由 daemon 原样转发，没有的 `qingcode/*` 方法由客户端按能力声明隐藏入口。

| 方向 | 方法 | 形状 |
|---|---|---|
| 通知 | `turn/plan/updated` | `{threadId, turnId, explanation: string \| null, plan: [{step, status: 'pending' \| 'inProgress' \| 'completed'}]}`，与 `vendor/codex-protocol/ts/v2/TurnPlanUpdatedNotification.ts` 一致。每次发完整列表。 |
| 通知 | `qingcode/backgroundTasks/updated` | `{threadId, tasks: [{id, type, description}]}`，全量替换；不含 ambient 任务。 |
| 请求 | `qingcode/backgroundTasks/list` | `{threadId}` → `{tasks}`，供重新打开会话时读取。不得为此启动 Agent。 |
| 请求 | `qingcode/backgroundTasks/stop` | `{threadId, taskId}` → `{}` |
| 请求 | `qingcode/commands/list` | `{threadId}` → `{commands: [{name, description, argumentHint?}]}`。`name` 不带 `/`。只读正在运行的会话进程，没有则返回空列表（R9）。 |
| 请求 | `qingcode/files/rewind` | `{threadId, turnId, dryRun: boolean}` → `{canRewind: boolean, filesChanged: string[], insertions: number, deletions: number, error?: string}`。把文件回到该轮开始前。`dryRun: false` 只能由用户确认后调用；会话有活动轮次时拒绝。 |

`AGENT_CAPABILITIES`（`packages/protocol/src/agents.ts`）新增布尔项：`backgroundTasks`、`commandList`、`rewindFiles`、`planMode`。

| 能力 | codex | claude | pi |
|---|---|---|---|
| `backgroundTasks` | 默认关闭，按目标协商 | true | false |
| `commandList` | false | true | true |
| `rewindFiles` | false | true | false |
| `planMode` | false | true | false |

做不到某项时（官方公开接口不支持），保持 `false`，在报告里写明原因，不模拟。

Codex 0.172.0 起的后台终端列表和逐项停止接入见 [Agent 适配规范](../agent-adapters.md#31-客户端身份)。桌面主聊卡片显示会话任务，空间不足时回到输入框上方，侧聊和手机沿用各自的任务入口。pi 原生 RPC 无对应的任务列表与逐项停止接口。

## A. pi 桥（`packages/server/src/pi/**`）

1. 停止：按 pi 官方 `docs/rpc-commands.md`，先 `clear_queue` 再 `abort`；撤掉未送达的引导。旧版 pi 不认识 `clear_queue` 时仍要能停止。
2. 不是由 prompt 发起的运行（扩展触发、排队消息续跑）要建立轮次并正常结束，不再丢弃事件。空闲期间的非运行事件不能误开轮次。
3. 实现 `qingcode/commands/list`（官方 `get_commands`）。

## B. Claude 桥（`packages/server/src/claude/**`、能力声明、`codex-client` 的子代理视图）

1. 停止：对尚未开始处理的消息先调 `cancelAsyncMessage`，再 `interrupt()`；方法缺失、返回 false 或抛错时沿用现有的二次中断。
2. 自发轮次兜底：若官方文档确认可用 `session_state_changed` 的 `idle` 收尾，则接入且只结束自发轮次；找不到官方依据就不做并说明。
3. 计划 / TODO：解析 `TodoWrite` 与 `TaskCreate`/`TaskUpdate`/`TaskList`，实时与历史重开都发 `turn/plan/updated` 或等价历史数据。
4. 后台任务列表与停止（SDK `background_tasks_changed`、`stopTask`）。
5. 文件回滚（SDK `enableFileCheckpointing`、`rewindFiles`）。
6. 斜杠命令列表（`supportedCommands`）。
7. 子代理内部工具归到对应子代理卡片的活动列表，不再平铺在主对话。

## C. 运行中发送的默认行为（桌面、手机）

1. 新增设置“运行中发送”：排队（两端现行默认）、引导、打断后发送。两端各自保存。
2. 可引导普通消息和技能，包括以 `/技能名` 开头的正文。压缩、审查、QingCode 会话操作或 Agent 明确拒绝时保留排队。轮次刚结束时，输入框的新消息按普通消息发送。
3. 打断后发送：中断当前轮次，等它结束再发送；中断失败时保留在队列。
4. 保留现有的另一种发送快捷键与队列里的“引导”按钮。能力不支持引导时按排队处理。
5. 不自动应答任何审批。

## D. 客户端能力界面（桌面、手机，A–C 完成后）

1. 计划 / TODO 清单展示（三家共用 `turn/plan/updated`）。
2. 后台任务列表与停止按钮。
3. 原生斜杠命令并入命令菜单。
4. 文件回滚：先 `dryRun` 展示将改动的文件，用户确认后执行（仅桌面）。
5. Claude 的 plan 模式入口，输入框区域常驻标识。
6. 桌面与手机的“编辑重发”在原会话回退到所选轮次之前，界面移除该轮及之后的旧对话。Claude 有前序消息时按该消息恢复，已保存的首轮由支持 `claudeFirstTurnReset` 的目标更换原生会话，QingCode 对话 ID 不变。验证跨端刷新及 daemon 重启后只显示修订后的历史，旧轮次请求不能再次回退。
7. 手机网关白名单加入手机用到的新方法。

## 验收

各部分带就近单测。运行改动目录的 `vitest`、相关包类型检查；手机 Web 改动运行 `pnpm --filter @qn/mobile build:web`。报告列出改动文件、验证结果、未完成项与假设。

后台任务入口统一在对话区右上角，消息末尾和输入框上方不重复提示。验收覆盖桌面主聊和终端聊天概览、窄窗或关闭概览后的独立卡片、侧聊卡片，以及手机普通对话和终端聊天的状态胶囊与底部弹层。点任务行读取全名、状态和进展，确认停止前保持任务运行，任务结束后保留当前详情。Codex 用后台终端上的会话条目 ID，Claude 用任务 ID 和运行 ID 匹配已加载的输出。旧记录缺标识或没有输出时仍可查看状态和进展。

### 2026-11-28 · 10.87 实测记录

| Agent | 实测模型 | 已通过 | 待验 |
|---|---|---|---|
| Codex 0.172.0 | Magpie `com/deepseek-v4-flash` | 流式回复、引导送达与回显、中断、事件回放、再次发送、历史重开、MCP 状态 | 本次未收到计划事件。Windows 沙箱报告就绪，但测试进程执行命令时在 `CreateProcessAsUserW` 阶段失败 |
| pi 1.6.1 | Magpie `com/deepseek-v4-flash` | 读取测试文件、流式回复、引导送达与回显、中断、事件回放、再次发送、历史重开、原生命令列表 | 验收机现有扩展不含 TODO 或子代理适配目标 |
| Claude 2.1.332 | Magpie `com/deepseek-v4-flash`，与 pi 使用同一 Anthropic Messages 接口和密钥 | 桥启动、读取测试文件、流式回复、中断、事件回放、再次发送、历史重开、MCP 状态查询（测试配置中无服务） | 测试轮次未收到提示词建议，后台任务待验 |

Claude 的 Magpie 配置通过隔离验收进程的环境传递。10.87 原有的 Claude 登录和默认配置保持原样。

Windows Electron 启动冒烟通过。桌面主聊、侧聊与手机 Web 的建议、工作过程及工具详情有回放与界面验证。Android 设备配对与锁屏恢复仍待真机。
