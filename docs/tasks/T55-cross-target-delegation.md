# T55 跨目标派发

一个连接上的 Agent 对话（主控）可以把任务派给另一个已连接目标上的 Agent（执行方），之后查询结果、追问或停止。例如本机 Claude 主控，93 上的 Codex 执行后端任务。参考 Orca orchestration 的 Run、Task、Dispatch 模型，第一期只做单层派发：任务 → 执行 → 结果。路由经桌面 backend 中转，不新开网络入口。桌面关闭时派发暂停。

分期：第一期为桌面中转与单层派发（§1–§5，已实现）；第二期为独立 worktree 与 Git 交接，同时优化第一期（§7–§9）；daemon 之间直连放到后续。

## 数据流

```
主控 Agent ──shell──▶ 目标 X：qn-server.cjs agents --route R --thread T start ...
   └─ 目标 X daemon（复用 ProjectBridge 路由，evt 发给发起这轮对话的电脑）
        └─ 桌面 backend：校验设置 → 目标 Y 的 link.request('delegation.run')
             └─ 目标 Y daemon：DelegationRunner 在 Y 上新建会话并跑一轮
                  └─ evt delegation.update ──▶ backend 更新任务记录 ──▶ 回复 X 的 CLI / 推送渲染进程
```

## 范围与契约

### 1. 协议：`packages/protocol/src/delegation.ts`，从 `index.ts` 导出

```ts
export const DELEGATION = {
  run: 'delegation.run',       // backend → 执行目标 daemon
  send: 'delegation.send',     // 在同一会话再跑一轮
  stop: 'delegation.stop',     // 中断当前轮
  read: 'delegation.read',
  list: 'delegation.list',
  update: 'delegation.update', // 执行目标 daemon → 界面客户端的 evt，payload 为 DelegationTask
} as const

export type DelegationStatus = 'starting' | 'running' | 'waiting' | 'completed' | 'failed' | 'interrupted'

export type DelegationTask = {
  id: string                 // 桌面生成的 UUID
  agent: AgentKind
  cwd: string
  threadId?: string
  status: DelegationStatus
  result?: string            // 最近一轮最后一条 Agent 消息的文本，截断到 8000 字符
  error?: string             // failed 时的原因
  turns: number              // 已开始的轮次
  createdAt: number
  updatedAt: number
}

export type DelegationRunParams = {
  id: string; agent: AgentKind; cwd: string; prompt: string
  access?: ScheduleAccessMode; model?: string | null; effort?: string | null
  runtime: ScheduleRuntime
}

// 主控 CLI → 电脑的结构化操作，经 ProjectBridge 路由
export type DelegationBridgeAction =
  | { operation: 'targets' }
  | { operation: 'start'; target: string; agent: AgentKind; cwd: string; prompt: string }
  | { operation: 'read'; id: string }
  | { operation: 'send'; id: string; prompt: string }
  | { operation: 'stop'; id: string }
  | { operation: 'list' }
export function parseDelegationBridgeAction(value: unknown): DelegationBridgeAction | undefined
```

`prompt` 上限 32000 字符，`target` 和 `id` 上限 128 字符。终态包括 `completed`、`failed`、`interrupted`，提供 `isTerminalDelegationStatus()`。

### 2. 执行方：`packages/server/src/delegation/`

- `DelegationRunner` 参照 `schedule/runner.ts`，复用 `schedule/access.ts` 设置档位。
  - 单个 daemon 最多发起 4 个并行派发轮次。执行方原对话里已经开始的续跑也占用并发名额，达到上限后新的派发和追问返回 `busy`。
  - 内部客户端 id 与 ScheduleRunner 区分开。改 `daemon.ts` 时保证两者都能正确收到响应和事件，ScheduleRunner 现有测试不得退化。
- `delegation.run`：用 `thread/start` 在 `cwd` 新建会话，按档位设置访问模式，可选模型和推理强度。用 `thread/name/set` 命名为 `派发：<提示词首行，截断到 40 字>`，然后 `turn/start`。会话是普通会话，在电脑和手机的会话列表里照常可见，用户可以随时打开接管。
- 状态跟踪：
  - 收到 Agent 发给客户端的请求（审批、提问）时记为 `waiting`，请求解决后回到 `running`。
  - **runner 不应答任何审批或提问**，这些请求照常交给界面客户端，由用户处理（R7）。
  - 轮次结束时，取该轮最后一条 `agentMessage` 文本作为 `result`，按轮次状态记为 `completed` 或 `interrupted`，出错记为 `failed`。
  - 派发工具发起的轮次沿用 ScheduleRunner 的 60 分钟超时。
  - 在电脑或手机的执行方原对话里直接续跑时，daemon 用同一条任务回传新轮次的状态、结果和工作区改动。直接续跑的审批由用户在执行方会话处理。终端 CLI 和分支会话各自有独立的轮次。
- `delegation.send`：会话空闲时在同一会话开新一轮，`turns + 1`。运行中返回 `busy`。
- `delegation.stop`：中断当前轮。
- `delegation.read` 和 `delegation.list` 返回 DelegationTask。
- 每次状态变化都用 `broadcastUi` 推送 `delegation.update`。
- 任务记录落盘到 `<stateDir>/delegation/tasks.json`，只保留最近 200 条。daemon 重启后，未结束的任务记为 `failed`，`error: 'daemon_restart'`。
- 这些方法接受 `ipc` 连接（主 token，包括经 SSH 的 connect --stdio），以及授权带 `delegation` 权限的 `direct` 连接（见 §12.12）。其他直连授权和 `agent` 来源一律拒绝。`agentctl/policy.ts` 的白名单不变。

### 3. 主控 CLI：`qn-server.cjs agents`

沿用 T50 `projects` 命令的 IPC 鉴权和 `--route` 机制，复用 `ProjectBridge` 的路由、等待和应答，扩展出新的操作类型。现有项目操作的行为与测试不变。

```
qn-server.cjs agents --state-dir D --route R [--thread T] skill
                                                         targets
                                                         start --target <名称或id> --agent codex|claude|pi --cwd <绝对路径> (--prompt <文本> | --prompt-file <文件>)
                                                         read <id>
                                                         wait <id> [--timeout 秒，默认 300，上限 1800]
                                                         send <id> (--prompt <文本> | --prompt-file <文件>)
                                                         stop <id>
                                                         list
```

- 所有命令都支持 `--json`。
- `wait` 在 CLI 侧每 3 秒 `read` 一次。到达终态时输出结果，退出码 0。超时仍未结束时退出码 3，并提示可再次 wait。
- `skill` 输出给 Agent 读的英文说明，内容覆盖：
  - 先 `targets` 查看可派发的目标、Agent 和受信任项目；
  - 任务说明要自包含，跨机交接代码只走 Git 分支或提交号，不写本机路径和凭据；
  - 不要轮询过密；
  - 审批由用户在 QingCode 里处理，Agent 不能代答。
- `--thread` 是发起这轮对话的会话 id，原样带给电脑，用于完成后唤醒主控。

### 4. 桌面 backend：`apps/desktop/src/backend/delegation.ts`

- **设置**：存在 `userData/delegation.json`，任务记录也存这里，最近 200 条。

  ```ts
  // apps/desktop/src/shared/backendApi.ts
  export type DelegationWorker = {
    targetId: string
    agents: AgentKind[]
    /** 每种 Agent 的访问档位，缺省按 defaultScheduleAccess */
    access?: Partial<Record<AgentKind, ScheduleAccessMode>>
  }
  export type DelegationSettings = {
    enabled: boolean            // 默认 false
    coordinators: string[]      // 允许派发的目标 id：'local' 或 SSH 目标
    workers: DelegationWorker[] // 接受派发的目标
    maxRunning: number          // 桌面同时运行上限，默认 4，范围 1–8
  }
  export type DelegatedTask = DelegationTask & {
    originTargetId: string
    originThreadId?: string
    originAgent?: AgentKind
    workerTargetId: string
    prompt: string              // 原始任务说明，最多 32000 字符
  }
  // BackendMethods
  'delegation.getSettings': { params: void; result: DelegationSettings }
  'delegation.saveSettings': { params: DelegationSettings; result: DelegationSettings }
  'delegation.list': { params: void; result: DelegatedTask[] }
  'delegation.stop': { params: { id: string }; result: void }
  // BackendEvents
  'delegation.changed': { task: DelegatedTask }
  ```

- **注入**：在 T50 注入项目工具的同一处（`targets.ts` 的 `codex.send` 路径）判断。条件为：总开关打开、发起目标在 `coordinators` 中、目标是 `local` 或 `ssh`、本轮满足 `projectToolTurn`。满足时在输入末尾追加 `<qingcode-agent-tool>` 说明块，内容是 `agents --route R --thread <threadId>` 的命令前缀，并提示先运行 `skill`。
  - 本机目标也要走 ProjectBridge，T50 只开放给 SSH，这里补上本机。
  - 与项目工具同时满足时两块都追加。
  - 抽出 `withoutAgentToolGuide()` 之类的过滤函数，参照 `withoutProjectToolGuide`，供界面隐藏说明块。
- **处理 start**：以下条件逐项校验，失败返回可读错误：
  - 总开关打开，发起目标在 `coordinators` 中；
  - `target` 按 id 或名称解析，名称不唯一时报错；
  - 执行目标在 `workers` 中且已连接（ready）；
  - `agent` 在该执行目标允许的 Agent 列表里；
  - `cwd` 是该执行目标上已登记且受信任的项目路径或其子目录；
  - 桌面运行中的任务数小于 `maxRunning`。

  通过后，`runtime` 和模型参数按定时任务的方式取该目标与 Agent 的配置（参照 `scheduleProjects.ts` 和定时任务的 runtime 来源），再调用执行目标的 `delegation.run`。
- **同步**：
  - 监听执行目标的 `server.evt` 中的 `delegation.update`，更新记录，推送 `delegation.changed`。
  - 执行目标重新连接后调用 `delegation.list` 补齐。
  - 主控 `read` 时优先读执行目标，执行目标离线时返回本地记录，并注明 `stale`。
- **范围限制**：`read`、`send`、`stop` 只能操作同一发起目标派出的任务。`list` 只列同一发起目标的任务。`targets` 只返回 workers 中已连接的目标、允许的 Agent 和受信任项目（名称与路径）。

### 5. 渲染进程（总管负责，不在本卡的后端范围内）

- 设置页提供派发开关、主控和执行方选择、执行方每种 Agent 的访问档位。打开完全访问要确认。
- 派发任务列表显示状态、执行目标、打开执行会话、停止。
- 唤醒：任务到达终态且有 `originThreadId` 时，在主控会话的发送队列追加一条消息，内容为任务 id、状态和结果摘要，提示可用 `read` 查看详情。
- 对话里隐藏 `<qingcode-agent-tool>` 说明块。

## 边界

- 派发只能用用户为执行目标配置的档位，主控 CLI 不能指定访问模式。审批和提问只由用户在界面应答（R7、R8）。
- 由 DelegationRunner 发起的轮次不经过桌面注入，执行方拿不到派发工具，派发深度天然限制为 1。
- 日志不记录提示词和结果正文，只记任务 id、目标、Agent、状态。
- TLS 直连单独导入的目标不能当主控（没有 ProjectBridge 路由），但可以当执行方。

## 验收

- 自动化：`pnpm exec tsc -p packages/protocol/tsconfig.json`、`pnpm exec tsc -p packages/server/tsconfig.json`、`pnpm --filter @qn/desktop typecheck`、`pnpm exec vitest run packages/protocol packages/server apps/desktop/src/backend`。
- 单测至少覆盖：
  - `parseDelegationBridgeAction` 的边界；
  - DelegationRunner：用假 hosts，覆盖新建、完成取结果、审批进入 waiting 再恢复、中断、send 在运行中返回 busy、并发上限、重启后标记 failed、与 ScheduleRunner 并存；
  - backend 的逐项校验与路由隔离；
  - CLI 参数解析与 `wait` 超时退出码。
- 实机：本机 Claude 主控，把任务派给 93 的 Codex，然后反向，93 的 Codex 主控派给本机 Claude。覆盖审批在桌面应答、stop、send 追问、桌面重启后 read、执行目标断线重连、完成后唤醒主控。

## 6. 第一期实测记录（2026-12-10）

本机与 93 各起一个隔离 state dir 的 daemon，用脚本代替桌面 backend 运行 `DesktopDelegation`，驱动真实的 Claude 与 Codex。本机 Claude 派给 93 Codex、93 Codex 派给本机 Claude 都完成了任务。实测发现三个问题：

- Windows 上的 Git Bash 会把 `/home/...` 改写成 `C:/Program Files/Git/home/...`。已修复：Git Bash 写法的命令前缀统一加 `MSYS_NO_PATHCONV=1`。
- 主控 Agent 在默认档位下，每次派发要批准 3～5 条命令（skill、targets、start、多次 wait）。由 §9 处理。
- 同一状态会重复推送：`starting` 连发了 3 次。由 §9 处理。

## 7. Git 交接约定

代码只经 Git 交接，不做文件同步。执行方使用它所在机器上的仓库、依赖和 Agent 账号。

1. **首选：worktree 任务加补丁**。主控用 `--worktree new` 派发，执行方在独立 worktree 和分支 `qn/<任务 id>` 上改动。完成后主控运行 `agents diff <id> --out <文件>` 取得相对基准的完整补丁，内容包括未提交和未跟踪的改动。主控在自己的仓库里 `git apply --3way` 后评审，按仓库规则提交。这种方式不要求两台机器共用远端，也不要求执行方提交。
2. **备选：共享远端**。仓库规则允许执行方提交和推送时，在任务说明里要求执行方在 `qn/<任务 id>` 上提交并推到共享远端，主控 fetch 后评审合并。
3. **基准对齐**：两边仓库的分支可能已经分叉。主控在 `--base` 里写两边都有的提交号或远端分支（如 `origin/test`），不要写只存在于本机的分支名。
4. 任务说明里不写本机路径、凭据或只在主控机器上存在的文件。

## 8. 第二期：独立 worktree

复用 T47 的 `git.worktree.*`（`packages/server/src/workspace/git/worktree.ts`）。worktree 位于执行方 daemon 状态目录的 `worktrees/<任务 id>`，分支为 `qn/<任务 id>`，清理时保留分支。

### 8.1 协议

- `DelegationBridgeAction.start` 增加 `worktree?: { base?: string }`。`base` 上限 250 字符，不能以 `-` 开头，也不能含 `\0`。
- 新增 bridge 操作 `{ operation: 'diff'; id: string }`，返回 `{ patch: string; base: string; head: string; files: number; truncated?: true }`。补丁上限 8 MiB，超出时 `truncated: true`，并且不返回不完整的补丁。
- `DelegationRunParams` 增加 `worktree?: { base?: string }`。
- `DelegationTask` 增加可选字段：`worktree?: { path: string; branch: string; base: string }`，以及 `changes?: number`，表示最近一轮结束时相对基准改动的文件数。
- 新增执行方方法 `DELEGATION.diff = 'delegation.diff'` 与 `DELEGATION.cleanup = 'delegation.cleanup'`，`params` 均为 `{ id }`。

### 8.2 执行方 daemon

- `delegation.run` 带 `worktree` 时，先用任务 id 作为 worktree id，在 `cwd` 所在仓库创建 worktree。成功后，会话工作目录取 `projectCwd ?? cwd`，并写入 `task.cwd` 和 `task.worktree`。`cwd` 不在 Git 仓库中时失败，错误为 `not_git_repo`。
- 每轮结束时，用 `git status --porcelain` 加上对 `base` 的 diff 统计改动文件数，写入 `changes`。
- `delegation.diff`：只用于 worktree 任务，不能在任务运行中调用。用临时索引（`GIT_INDEX_FILE`）把未跟踪文件纳入 diff，执行 `git diff --binary <base>`。不改动 worktree 本身的索引。
- `delegation.cleanup`：只能在任务进入终态后调用，复用 `git.worktree.remove` 的安全检查：有未提交、未跟踪或被忽略的文件时拒绝。成功后在任务记录里清空 `worktree.path`，保留 `branch`。
- worktree 中没有依赖目录（例如 `node_modules`）。runner 不自动安装依赖，由任务说明或执行方 Agent 自行决定。

### 8.3 主控 CLI 与桌面

- CLI：
  - `start` 增加 `--worktree new` 和 `--base <ref>`；
  - 新增 `diff <id> [--out <文件>]`，不带 `--out` 时把补丁写到标准输出；
  - `targets` 的每个项目标注 `git: true|false`。
- 桌面 backend：
  - `start` 带 worktree 时，仍按源 `cwd` 做受信任项目校验，worktree 视为该项目的派生目录。
  - 主控和执行方可以是同一个目标，规则见 §8.4。
  - `diff` 只能用于同一发起目标派出的任务。
  - 新增界面方法 `'delegation.cleanup': { params: { id: string }; result: void }`。清理只由用户在界面发起，主控 CLI 不提供清理入口。
- 渲染进程（总管）：任务行显示分支和改动文件数，终态的 worktree 任务提供「清理工作区」（先确认）。

### 8.4 单机多 Agent

只有一台机器时也能协同，例如本机 Claude 主控，派给本机的 Codex、pi 或另一个 Claude 会话。

- **允许同一目标、任意 Agent 组合**：主控和执行方可以是同一个目标。执行方可以是任意 Agent，包括与主控同种的 Agent，每个任务都是独立的新会话。第一期「请选择其他连接作为执行目标」的限制取消。
- **改文件的任务用 worktree**：带 `--worktree new` 时，执行方在独立目录和分支上工作，与主控、其他任务互不干扰。不带 worktree 时，执行方与主控共用同一项目目录，只适合评审、分析和查询这类不改文件的任务。`skill` 说明要写清这一点，并建议这类任务在执行方配置只读或计划档位。
- **`targets` 包含主控自己的目标**，返回 `self: true`，名称仍是用户看到的连接名（本机为「本机」，CLI 也接受 `local`）。
- **设置**：同一目标可以同时勾选为主控和执行方，界面不另加限制。
- **派发深度仍为 1**：执行方会话不注入派发工具。并发计入同一个 daemon 和桌面的上限。

## 9. 第一期优化

- **减少主控的批准次数**：
  - `start` 增加 `--wait [--timeout 秒]`，把派发和等待合成一条命令；
  - 注入的说明块直接带上精简用法（`start --wait`、`read`、`send`、`diff` 各一行），主控不必先运行 `skill`；
  - `skill` 保留完整说明。
- **状态推送去重**：任务内容（状态、结果、轮次、错误、worktree、changes）没变时，daemon 和 backend 都不重复推送。
- **说明里的路径**：说明块按主控所在平台给出命令写法；Windows 主控同时给出 PowerShell 和 Git Bash 两种写法，Git Bash 写法带 `MSYS_NO_PATHCONV=1`（已完成）。

## 10. 第二期验收

- 自动化：沿用 §验收的命令，并补充单测：
  - worktree 的创建、复用和 diff，覆盖未跟踪文件、二进制文件和超限截断；
  - cleanup 的安全检查；
  - 同目标派发：`targets` 含 `self`，同种 Agent 也可派发；
  - `start --wait`；
  - 状态推送去重。
- 实机：
  - 本机 Claude 用 `--worktree new --base <双方共有的提交>` 派给 93 Codex 一个小改动，`diff --out` 取回补丁后在本机 `git apply --3way --check` 通过；
  - 单机：本机 Claude 用 `--worktree new` 派给本机 Codex 一个小改动，同时不带 worktree 派给本机另一个 Claude 会话做只读评审，两者互不影响；
  - 在界面上清理工作区，确认分支保留。

## 11. 第二期实测记录（2026-12-10）

本机与 93 各起一个隔离 state dir 的 daemon，用真实 Agent 实测。执行方仓库直接用 93 上已有的 `/home/code/QingCode`，基准为两边共有的 `0bc2b74c`。

- **跨机加 worktree**：本机 Claude 主控，用 `start --wait --worktree new` 派给 93 Codex 新建一个文件。任务完成后 `changes: 1`。`diff --out` 取回的补丁在本机通过 `git apply --3way --check`。
- **单机只读**：同一轮里，本机 Claude 不带 worktree 派给本机另一个 Claude 会话（计划档位）做代码评审，与跨机任务并行完成。
- **单机加 worktree**：93 Codex 主控派给 93 上另一个 Codex 会话。worktree 改动和 `diff` 都通过，主控整轮只需两次批准。
- **清理**：工作区还有未跟踪文件时拒绝清理；删除文件后清理成功，记录里的 `worktree.path` 清空，分支保留。
- **93 上的 Claude**：93 有意只用 Codex，Claude 配置为不可用（`ANTHROPIC_BASE_URL` 指向 `127.0.0.1:9`），派给它的任务报 `ECONNREFUSED`。任务按 `failed` 正确收尾，空工作区可以直接清理。目标组合是本机 Claude 加 93 Codex 跨机协同；本机装好 Codex 后再支持本机 Claude 加本机 Codex 的单机协同。
- **实测后修复**：无改动时 `diff --out` 原先会写出空文件，`git apply` 随之报错。现在不写文件，提示没有改动。
- **评审意见修复**：
  - 生成补丁改用临时索引加 `add --intent-to-add`，未跟踪文件不再写进仓库对象库；
  - 改动文件数改用 `--shortstat` 统计，文件再多也不会报错；
  - 含非 UTF-8 文本的补丁按字节 base64 传输，`diff --out` 写文件时还原原始字节。
- **待验收**：桌面界面（设置页、任务列表、清理确认、唤醒主控）在真实 Electron 中的交互，以及手机端隐藏派发说明块。

## 12. 第三期：可视化派发

第一、二期由主控 Agent 通过 CLI 派发，用户只能在设置里看任务列表。第三期把“派发 → 看进度 → 审阅 → 应用”做成界面操作，交互参照 Orca 的新建工作区对话框、Worker Dock、Agent 看板和 AI diff 审阅。Agent 经 CLI 派发保留不变。

分两步：**3a** 是核心闭环（本节），**3b** 是派发看板、行内批注发回执行方、设置页卡片化。

### 12.1 协议（`packages/protocol/src/delegation.ts`）

- `DelegationTask` 新增可选字段：
  - `stage?: 'base' | 'worktree' | 'agent'`：`starting` 期间的准备步骤。`base` 由桌面在同步基线时写入，`worktree` 和 `agent` 由执行方 runner 上报。进入 `running` 后清空。
  - `activity?: string`：最近动态，最多 200 字符。运行中取 Agent 最近一条消息或工具调用的摘要；`waiting` 时取待审批内容的摘要。runner 至少间隔 2 秒推送一次，不写日志。
  - `parseDelegationTask` 和 `sameDelegationTaskState` 都要纳入这两个字段。
- 新增 daemon 方法，发起方和执行方都会被调用，只由桌面 backend 调用：
  - `delegation.repo`：`{ path, has?: string[] }` → `{ root, head: string | null, branch: string | null, remotes: GitRemoteAddress[], remoteHeads: string[], has: string[] }`。
    - `has` 是传入的提交号中本仓库已有的那些，最多查 32 个。
    - `remoteHeads` 是本仓库远端跟踪分支指向的提交号（去重，最多 32 个），用于缩小 bundle。
  - `delegation.bundle`：`{ path, sha, exclude: string[] }` → `{ data: string /* base64 */, bytes: number }`。
    - 打包 `sha`，排除 `exclude` 中的提交。超过 32 MiB 时报 `bundle_too_large`。
    - `sha` 必须是 40 或 64 位十六进制。
  - `delegation.importBundle`：`{ path, sha, data }` → `{ ref }`。
    - 校验 bundle 后写入 `refs/qn/base/<sha>`，使执行方仓库拥有该提交。
    - 不改变任何分支、HEAD 和工作区。临时文件放在 daemon 状态目录，用完删除。
  - `delegation.applyPatch`：`{ path, patch, encoding?: 'base64', check?: boolean }` → `{ files: number, conflicts: string[] }`。
    - 在 `path` 所在仓库执行 `git apply --3way`。`check: true` 时只检查。
    - 仓库有未解决的冲突时拒绝。
    - 冲突文件列入 `conflicts`，不回滚。

### 12.2 桌面 backend

界面方法和类型见 `apps/desktop/src/shared/backendApi.ts`：`DelegationCandidate`、`DelegationStartParams`、`DelegationReview`、`DelegationApplyResult`，以及 `DelegatedTask` 新增的 `initiator`、`originCwd`、`groupId`、`applied`。

- **`delegation.candidates { targetId, cwd }`**：列出 `settings.workers` 中的每个目标，离线的也列出，带 `problem`。
  - `agents`：设置允许、且目标上未停用的 Agent，带上设置里的档位（缺省按 `defaultScheduleAccess`）。
  - `mirror`：
    - 同一目标时为源目录，`match: 'same'`。
    - 跨目标时，先对源目录调用 `delegation.repo` 取远端地址，再与执行方各个受信任项目的远端地址比对。
    - 远端地址先归一化再比较：去掉协议、用户名、`.git` 后缀和末尾 `/`，主机名不区分大小写，`git@host:a/b` 与 `https://host/a/b` 视为相同。
    - 源目录是仓库子目录时，把相对路径映射到镜像仓库中。
    - 没有匹配时 `problem: 'no_mirror'`。
  - `base`：源仓库的 HEAD。`present` 表示执行方镜像仓库是否已有该提交。
  - 远端查询失败时，该目标降级为 `problem`，不让整个调用失败。可以按 `(targetId, cwd)` 缓存 30 秒。
- **`delegation.start`**（用户发起）：
  - 要求总开关打开。不检查 `coordinators`，它只约束 Agent 经 CLI 发起的派发。
  - `originCwd` 必须在发起目标的某个已登记项目内。
  - 每个执行方逐项校验：在 `workers` 中、已连接、Agent 已允许、执行目录在受信任项目内（沿用 `trustedDirectory`）。
  - 并发上限按全部任务计。多个执行方时共用一个 `groupId`，单个失败不影响其他，失败的那个按 `failed` 记录。
  - 任务记录 `initiator: 'user'`、`originCwd`，`originThreadId` 可选。
  - `worktree` 模式：
    - 基线缺省为源方 HEAD。
    - 执行方没有该提交时，先写 `stage: 'base'` 并推送，再调用源方 `delegation.bundle`（`exclude` 取执行方已有的源方远端跟踪提交），然后调用执行方 `delegation.importBundle`。
    - 之后以该提交号作为 `worktree.base` 调用 `delegation.run`。
  - `shared` 模式：不建 worktree，在镜像目录直接运行。
- **`delegation.send { id, prompt }`**：用户追问，沿用现有 `send` 的校验，但不需要主控路由。
- **`delegation.review { id }`**：
  - 只用于终态的 worktree 任务。
  - 调用执行方的 `delegation.diff`；base64 编码的补丁按 UTF-8 解码，解码失败的文件标为 binary。
  - 用纯函数按文件拆分，统计每个文件的增删行数，识别新增、删除和重命名。
- **`delegation.apply { id, mode }`**：
  - 只用于终态的 worktree 任务，且必须有 `originCwd`。
  - `branch` 模式：
    - 在发起方用 `git.worktree.create { cwd: originCwd, id: <任务 id>, base: worktree.base }` 新建独立工作区和分支，再在其中执行 `delegation.applyPatch`。
    - 发起方没有该基线时报 `base_missing`。
  - `current` 模式：直接在 `originCwd` 执行 `delegation.applyPatch`。
  - 成功后在任务上记录 `applied` 并推送 `delegation.changed`。
- 日志只记任务 id、目标、Agent、状态和字节数。

### 12.3 渲染进程（总管）

- **派发对话框**：
  - 入口有三个：输入框旁的「派发」按钮、对话行菜单「派发到…」、项目行菜单「派发任务…」。
  - 字段依次为：任务、执行方卡片（可多选，显示在线状态、镜像、档位和问题）、方式（独立工作区或镜像目录）、基线（自动，可展开修改）。
  - 任务框预置「任务：」「分工：」骨架。选中执行方 Agent 时在分工段追加「- 连接 · Agent：」行，取消时只删除未填写的行；只有骨架时视为未填写。不再提供「直接派发」选项，只在没有可安排的对话时回退为原文派发。
  - 派发后对话框立即关闭，进度在托盘和侧栏显示。
- **执行方托盘**：桌面主聊在消息区右下角、发起终端在终端区右上角使用悬浮卡片汇总状态。展开后显示任务名、执行方、最新动态和用时，支持按 Esc 收起。等你处理时高亮，并提供「处理待办」入口。托盘可直接打开派发看板。
- **任务详情**：点击托盘或看板上的任务标题打开。总览按当前任务状态显示准备步骤、待处理事项、错误或 Markdown 结果，并提供可复制的目录、分支、基线和任务 ID。任务说明标签可查看和复制原文。新版任务记录保存最多 32000 字符的原始说明，旧记录中已截断的内容无法从任务记录恢复。
- **侧栏子行**：派出的任务挂在发起它的对话下面，用状态图标显示进度，父对话汇总显示。桌面对话与终端的执行方卡片、侧栏子行均按派发时间从早到晚排列，动态、待处理和完成状态更新时保持位置。
- **审阅**：
  - 左侧文件列表，右侧复用 `DiffView`。
  - 操作有：应用到新分支（默认）、应用到当前工作区（需确认，结果加入暂存区）、交给主控审查（仅限 Agent 发起的任务）、继续修改、丢弃。
  - 丢弃（`delegation.cleanup`）：先关闭执行会话的 Agent 进程，再把没提交的改动提交到 `qn/<任务 id>`（仓库没配置身份时用 QingCode 身份，不跑钩子），然后强制删除独立工作区，被忽略的文件一并删除。
  - 失败或中断且没有改动的任务不取差异，直接显示原因。
  - 同一组任务可以切换着对比。
- **唤醒**：界面派发的任务（`initiator: 'user'`）不自动唤醒主控。
- **设置页只放权限配置**：总开关、接任务的连接（卡片：在线状态、开关、各 Agent 标签和档位）、可由 Agent 派发的连接、主控代批、并发上限。原来的任务列表去掉。任务的进度、通知主控、审阅和清理都在执行方托盘和侧栏子行里操作；没有改动的任务从「清理工作区」打开审阅页再丢弃。

### 12.4 验收（3a）

- 自动化：沿用 §验收的命令，并补充单测：
  - 远端地址归一化与镜像匹配，包括子目录映射；
  - 补丁按文件拆分，覆盖新增、删除、重命名、二进制和 base64；
  - `start` 的校验与分组；
  - 基线 bundle 流程（假 worker）；
  - `apply` 两种模式；
  - runner 的 `stage` 与 `activity` 节流；
  - `repo`、`bundle`、`importBundle`、`applyPatch` 在真实临时 Git 仓库上的行为。
- 实机：
  - 用隔离 daemon，本机界面派发给 93 Codex：执行方镜像仓库缺少本机 HEAD 时自动传 bundle；完成后审阅，再应用到新分支。
  - 单机：本机两个 Agent 用独立工作区互派，审阅后应用到当前工作区。

### 12.5 主控代批审批（用户决定解除 R7 限制，2026-12-10）

用户明确要求解除「审批只能由用户做」的限制，参照 Orca 的「Let coordinators approve worker permission prompts」，改为由用户显式开启的选项。

- **设置**：`DelegationSettings.coordinatorApprovals?: boolean`，缺省关闭。在设置页开启时须确认，并说明主控 Agent 会替用户批准执行方的命令、改文件等请求。
- **适用范围**：
  - 只对 Agent 经 CLI 发起、并且有发起对话（`originThreadId`）的任务生效。界面派发的任务仍由用户审批。
  - 只用于工具审批：Codex 的命令和补丁审批、Claude 的权限请求。Agent 向用户提的问题（AskUserQuestion、elicitation）仍由用户回答。
  - pi 没有逐次审批，不涉及。
  - 用户仍可以随时在执行方对话里自己批准；以先到的答复为准，后到的那个返回 `already_resolved`。
- **协议与 daemon**：
  - 执行方 runner 在任务进入 `waiting` 时记录待审批项：`{ requestId, kind: 'command' | 'patch' | 'permission', summary }`，`summary` 最多 500 字符，只给主控和界面，不写日志。
  - 新增 daemon 方法 `delegation.approve { id, requestId, decision: 'accept' | 'decline' }`，经该 Agent 官方的审批应答通道回复。只接受单次批准或拒绝，不提供「本会话一直允许」，不改变访问档位，也不改写 Agent 配置（R8 不变）。
- **主控 CLI**：
  - `read` 在 `waiting` 时返回待审批项。
  - 新增 `approve <id> --request <requestId> --decision accept|decline`。
  - 桌面 backend 校验：设置已开启，任务由同一发起目标派出且有 `originThreadId`，待审批项存在。
- **唤醒**：开启后，任务进入 `waiting` 且有待审批项时，桌面向主控会话投递一条英文消息，内容为任务 id、审批类型、摘要和 `approve` 用法。按 `任务 id + requestId` 去重。
- **记录**：
  - 主控每代批一次，任务的 `coordinatorApproved` 加 1。
  - 界面在托盘、审阅页标注「主控代批 N 次」。
  - 日志只记任务 id、requestId 和决定。
- **文档**：`docs/agent-adapters.md` 的 R7 补充例外条款：用户显式开启此选项时，派发任务的工具审批可由主控 Agent 经官方应答通道答复。

### 12.6 3a 实测记录（2026-12-10）

本机与 93 各起一份隔离 daemon（`ensure --state-dir`），用 SSH 隧道连 93 的 socket，脚本按桌面 backend 的真实代码路径驱动。界面验收用 `pnpm dev`，daemon 隔离在独立的 `LOCALAPPDATA`，结束后还原 userData 中的文件。

| 场景 | 结果 |
| --- | --- |
| 本机界面派发给 93 Codex（独立工作区） | 通过。候选里 93 为远端镜像、缺少基线；阶段依次为同步基线、建工作区、启动 Agent；审批摘要实时显示；审阅 1 个新增文件；应用到新分支后内容一致；丢弃后执行方工作区删除、分支保留。 |
| 本机界面派发给本机 Claude，应用到当前工作区 | 通过。改动写入并加入暂存区；清理成功。 |
| 本机 Claude 主控经 CLI 派发给 93 Codex，开启主控代批 | 通过。`wait` 以退出码 4 返回待审批项；主控 `read` 后执行 `approve --decision accept`；命令执行成功，`coordinatorApproved=1`。 |
| 界面：设置、派发对话框、托盘、侧栏子行、审阅、应用、丢弃、追问 | 通过。截图覆盖设置页卡片、多选两个 Agent、等待审批行、执行方对话里批准、分组审阅、应用到新分支、丢弃确认、托盘运行与完成、托盘追问（`turns` 变为 2）。 |

实测发现并修复：

- Windows 上 Claude CLI 以工作区为当前目录常驻，清理时 `git worktree remove` 删不掉目录。清理前改用 daemon 内部方法 `qingcode/thread/release` 结束空闲会话的 CLI 进程（会话记录保留，下一轮按需重启；pi 同样处理）。CLI 启动的 MCP 子进程可能在 CLI 退出后继续占用目录，此时 git 已删完内容，只剩空目录，清理按完成处理。
- 丢弃时执行方工作区里有未提交的改动会报 `not_empty`，界面上没有任何提示。现在先提交到任务分支再强制删除，对话框也会显示失败原因。
- 同一任务的差异被并发读取（开发模式的双重 effect、托盘和侧栏同时打开）时报「忙」。现在并发读取共用一次结果。
- 本机未安装的 Agent（如 Codex）仍出现在派发候选里，派发后才以 `agent_exited` 失败，界面显示原始错误码。现在已确认不可用的 Agent 在对话框中置灰、不参与自动选择；`agent_exited`、`agent_unavailable`、`start_failed`、`profile_changed`、`permissions_unavailable`、`timeout`、`turn_failed` 都有中文说明。
- 等待用户处理的请求在托盘和侧栏只显示文件路径。现在显示「待批准改文件：…」；没有可代批摘要的请求显示「等你处理：…」。

### 12.7 3b：派发看板与审阅批注（2026-12-10）

参考 Orca 的任务看板做集中视图，只在桌面实现。

- **派发看板**：侧栏「派发看板」入口（开启派发或已有任务时显示，徽标是需要你处理的任务数），主区按「需要你 / 运行中 / 已完成」分组，顶部可按状态筛选并查看各组数量。非空分组的卡片随主区宽度用一至三列显示，向下滚动时可继续使用顶部筛选。「需要你」包括等你审批或回答、失败，以及用户直接派发且有改动待审阅的已完成任务。可按发起项目和执行方筛选，并搜索任务名、说明、执行方、Agent、项目、分支、结果或任务 ID。卡片显示任务名、状态、执行方、Agent、项目、分支、最新活动或结果、用时和同组序号，可审阅改动、打开执行方对话或发起对话、继续修改、停止，以及关闭。
- **忽略提醒**：「需要你」卡片可忽略本次提醒，任务移到「已忽略」，看板侧栏徽标不再计入。可从卡片恢复提醒。忽略状态保存在桌面任务记录中。新的请求或轮次重新提醒，执行方对话、终端、审批和审阅仍可操作。
- **关闭**：backend 新增 `delegation.dismiss { id, dismissed }`，只改桌面记录中的 `dismissed` 时间，不动执行方工作区，运行中的任务拒绝 `busy`。关闭的任务不再出现在看板默认视图、托盘、侧栏子行和徽标中。打开「已关闭」开关可以查看并恢复。
- **终端布局**：从侧栏或执行方托盘打开看板时，当前终端面板暂时隐藏。返回对话时恢复原标签、高度和最大化状态。看板上的终端入口可以直接切回终端。
- **审阅批注发回执行方**：审阅页的差异支持选中文字后右键「添加批注」。批注带文件和行号引用，暂存在本窗口（每个任务最多 50 条），列在底部。「发回执行方」把全部批注合成一条英文要求，经 `delegation.send` 发到执行方原对话，让它在同一个工作区修改，发送后清空。只在任务已结束、有执行方对话且工作区还在时可用。
- **同组丢弃其余**：同一任务派给多个执行方时，应用其中一个后，审阅页提示「丢弃其余 N 个」，确认后逐个清理其余仍留有工作区的任务（未提交的改动先提交到各自分支）。
- 托盘与看板共用追问输入（`FollowUpForm`）；`DiffView` 新增批注按钮文字、错误文字和文本模式行号开关，默认行为不变。
- 未做：项目行上的镜像徽标（收益小，后续需要再加）；「完成后自动关闭执行方的对话」。

验收（`pnpm dev`，daemon 隔离在独立 `LOCALAPPDATA`，结束后还原 userData）：

| 场景 | 结果 |
| --- | --- |
| 看板三栏、筛选执行方、关闭与恢复 | 通过。预置 6 条任务后分栏正确；关闭后卡片移到「已关闭」，`delegation.json` 写入 `dismissed`；英文界面文案完整。 |
| 界面派发给本机 Claude（独立工作区），在审阅页批注后发回 | 通过。批注引用为 `math.js#L6`；发回后卡片转入「运行中」，执行方按批注补上 JSDoc，审阅页差异从 +4 变为 +10，批注清单清空。 |
| 同组应用一个后丢弃其余 | 通过。出现「丢弃其余 1 个」，确认后逐个调用清理，失败原因显示在对话框内（预置的假任务在 daemon 上不存在）。 |
| 丢弃真实任务 | 通过。改动先提交到任务分支，工作区删除。 |

### 12.8 Agent 终端作为主控

终端在「可以派发任务的连接」上启动后可调用同一套派发流程。Codex 与 Claude 通过本次启动的本地 stdio MCP 接入，pi 通过本次启动的扩展接入。工具可查询执行方、发起任务、等待和读取结果、追问、停止及查看差异。Claude 执行方改为终端运行，见 §12.11。Codex 与 pi 执行方通过结构化对话运行。

- **终端身份**随 CLI 进程分配，和可复用的界面终端 id 分开。预热进程只在领用后获得调用资格，退出、关闭及休眠后失效。Claude 和 pi 有可靠的会话 id 时也核对会话。Codex 首版按同一次 CLI 运行识别，同目录终端的会话列表推断只用于显示。
- **回传**使用现有任务记录。Agent 通过工具或 `agents --current-terminal` 的 `wait` / `read` 取结果，桌面通过终端托盘、侧栏及看板查看。已经结束的终端仍可从看板查看结果。后台状态更新不往终端输入，也不调用普通对话的唤醒。主控代批继续按用户设置决定。
- **降级**由用户在桌面终端菜单复制派发说明，或在手机终端操作中把说明加入草稿，再自行提交。说明只给出命令用法，命令从当前的 CLI 环境取得身份。旧目标服务可继续手动从桌面派发。
- **验收**覆盖同目录双终端隔离、断线重连、权限撤销、预热领用、关闭终端、手机同项目接管与执行方审批。Windows、Linux SSH 和 Android 各验证原生工具显示、任务结果可读以及审批在真实 Agent 上生效。

### 12.9 临时派发和默认访问档位

- 手动打开派发对话框时自动列出有受信任项目的本机和 SSH 目标。默认匹配当前仓库，可直接选另一个受信任项目。选择非匹配项目时在其目录里直接执行。
- Codex、Claude 手动派发预选「完全访问」，用户可以改档，也可点击「以完全访问派发」进行确认。确认的访问档位随任务保存并在下一轮使用。pi 按自身配置。
- 开启 Agent 自主派发并确认使用已连接目标后，无需预配执行方。允许派发的连接留空时覆盖本机与 SSH 连接。保存的主控范围和执行方覆盖仍有效，用户可关闭自主派发而继续手动执行、追问和审阅。

### 12.10 主控安排与执行方说明

实测发现同一份分工正文原样发给多个执行方时，执行方会把分工里写给别人的部分揽过来，并调用目标机上装的其他编排技能（如 Orca 的 orchestration）去找别的 Agent。参照 Orca 由主控编排的做法调整：

- **交给当前对话安排**：派发对话框有发起对话（普通对话或 Agent 终端），且该连接在已保存的主控范围内时默认此方式。界面把任务原文和所选执行方（称呼、目标 ID、Agent、目录、独立工作区与基线）合成一条消息：普通对话按发起对话的 Agent 排入发送；Agent 终端只填入 CLI 输入框，由用户回车。主控结合上下文为每个执行方写单独说明，用派发工具派出并等结果。此方式下对话框同样为每个执行方选择访问档位（不含 plan，完全访问须点「以完全访问交给当前对话 / 填入终端」确认）；发送前经 `delegation.grantAccess` 登记到 backend，按「发起连接 + 执行目标 + Agent」计次、30 分钟有效，主控随后的派发按次取用，追问沿用该档位。主控本身仍不能指定档位。未登记时按派发设置；执行方未配置档位且未开启「使用已连接目标」时默认「替我批准」，不再落到 plan。
- **执行方说明**：backend 在每个执行方的提示词前加一段固定英文说明（`delegationBrief.ts`）：它在分工里的称呼（与对话框模板一致，经 `workers[].label` 传入）、同组其他执行方、只做自己的部分、不再委派或调用其他 Agent 与编排工具、工作区约定和完成时的汇报格式。Agent 自主派发的任务同样附加，称呼为连接名。总长仍受 32000 字符上限约束。
- **短任务名**：派发工具（终端 MCP、pi 扩展）与 `agents start` 新增可选 `title` / `--title`（≤80 字符，拒绝控制字符），记录在 `DelegatedTask.title`，侧栏子行、托盘卡片和执行方会话名优先使用；缺省从正文第一行推出。
- **模型与推理强度**：派发工具（终端 MCP）与 `agents start` 新增可选 `model` / `effort`（`--model` / `--effort`，≤200 字符，拒绝控制字符），`delegation.start` 的 worker 同样可带；原样写入 `DelegationRunParams`，缺省跟随执行方 Agent 配置。界面派发只在选了模型时传推理强度；只选强度时自动带上默认模型。
- **会话名**：`DelegationRunParams.title` 传入「派发：任务名」（去掉模板的「任务：」前缀，跳过空行）。Claude、pi 在首轮前改名；Codex 首轮开始前不落盘会话，改为 `turn/start` 之后改名，失败不影响任务。
- **列表与卡片**：执行方会话不再出现在执行方项目的会话列表（已关闭的任务同样不列出，从派发看板「已关闭」打开），只作为发起对话下的子行；子行显示任务名。悬浮托盘使用可滚动的卡片列表，有任务在跑或等你处理时默认展开。
- **终端默认**：Codex、pi 走原有 app-server / RPC 执行通道。Claude 执行方式见 §12.11。

### 12.11 Claude 执行方改为终端运行

- 目标 daemon 用同一终端启动计划运行官方交互式 `claude`，沿用其默认入口 `cli`。首轮传 `--session-id`，按任务传 `--model`、`--effort`、`--permission-mode`，CLI 2.1.76 起传 `--name`。通过本次进程的 `--settings` 登记 Hook，不装主控的派发工具。执行终端可从 `term.list` 查看，`DelegationTask.termId` 在终端存活时指向它。
- 输入区就绪后，写入引导语、一次括号粘贴和单独回车。回车等待 500 毫秒加上按 64 字节/毫秒估算的粘贴摄入时间。遇对话框等待，登录或升级提示结算为 `needs_user`。仅可代为确认当前任务独立工作区的目录级信任提示。Claude 要求信任整个源仓库、默认选中拒绝或目录位于工作区之外时，用户在终端处理。
- `UserPromptSubmit` 开始本轮，`Stop` 结束并记录末条回复（最多 8000 字符），`StopFailure` 或意外结束结算失败。工具动态继续按 2 秒节流。工作区清理前等待终端进程退出，避免 Windows 目录占用。
- `PermissionRequest` 原生 HTTP Hook 最长挂起 600 秒。界面用户或已授权的主控经 `delegation.approve` 回应单次批准或拒绝。审批应答不发送按键，Windows 同样走 HTTP；超时或终端先处理时释放挂起。用户问题和 elicitation 只在终端回答。
- 成功、失败或中断后保留可用终端。追问优先用原空闲终端，原终端已退出时通过 `--resume <threadId>` 接续。停止先写 Esc，15 秒仍未空闲就结束进程。daemon 重启时，未结束的任务记为失败。
- 桌面从侧栏子行、托盘或看板重复打开执行方时，按目标、执行目录和会话 ID 找到正在运行的终端，原终端 ID 已变更时也能切回。已退出的终端仍在目标保留期内时，也可直接重放其屏幕。目标确认无匹配终端后，已结束的任务按原会话续接一次。验收时在 WinDev 切回发起会话并重复打开同一派发，确认显示原标签和输出。再关闭执行方终端，确认首次打开接续，后续点击复用该标签。
- 用户在保留的原终端中提交新一轮时，目录与会话仍匹配的任务会更新进度、结果和改动。该轮的审批由用户在终端处理。

- **安排时传基线**：主控经 CLI 派发不中转 bundle，不带基线时执行方按自己的 HEAD 建工作区。「交给当前对话安排」选独立工作区时，对话框发送前调用 `delegation.prepareBase { originTargetId, originCwd, base?, workers: [{ targetId, agent, cwd }] }`：缺省取发起方 HEAD，跨目标执行方缺该提交时按 §12.2 的 bundle 流程导入，返回实际基线，并写进安排消息要求主控带上。
- **档位只给这次安排**：`delegation.grantAccess` 须带 `originThreadId` 或 `originTerminalId`（二选一），按「发起连接 + 发起会话 + 执行目标 + Agent」计次，同一连接上的其他对话或终端取不到；主控派发先过并发检查再取用；安排没送达（终端填入失败、发送失败）时对话框调用 `delegation.revokeAccess` 撤回。完全访问在两种方式下都须点按钮确认。
- **只填发起终端**：安排消息只填进发起派发的那个 Agent 终端（按终端 id 匹配），同目录显示着的另一个终端不接收。
- **看板归栏**：只有用户在界面派发、有改动且未应用的任务算「需要你」；Agent 派发的任务由主控用 `diff` 取回自行应用，桌面不知道是否已应用，完成后归入「已完成」。


本机冒烟用 Claude CLI 2.1.341 和「请求批准」档位。临时克隆的 worktree 提示信任整个源仓库，daemon 等待，测试从终端选择确认后提交了短任务。daemon 收到 `UserPromptSubmit`，任务进入运行中。随后 CLI 报上游连接被拒绝，真实回复与续接未完成。自动测试覆盖了终端复用、退出后续接、结果、审批和中断。

### 12.12 在执行机完成与派发连接

- 派发复用目标现有的连接，不再依赖 Agent CLI X（早期版本经它中转 SSH，已移除）。本机走 IPC。SSH 目标未开直连加速时走 SSH 通道。
- **直连派发**：桌面经 SSH 开启直连加速时执行 `direct grant --delegation`，为自己签发带派发权限的授权，并在目标配置的 `direct.delegation` 记下。daemon 对持此授权的 TLS 直连会话放行 `delegation.*`，`server.shutdown`、`direct.reload`、Agent 安装和升级等管理方法仍然禁止。授权被撤销后立即失效。粘贴连接码导入的纯直连目标不能作为执行方。
- **回退**：旧版开启的授权没有派发权限，派发时另开临时 SSH 管理通道，界面显示「派发时临时建立 SSH 通道」，重新开启直连加速后改走直连。远端仍是旧版 server、以 `forbidden` 拒绝直连派发时，同样改开临时 SSH 通道。直连不通时整条连接按原逻辑回退 SSH。
- 桌面派发弹窗顶部按已选执行方显示本机连接、TLS 直连、SSH 或派发时临时建立 SSH 通道。
- 桌面任务详情的「总览」按执行方显示初次提交任务时使用的连接：本机、TLS 直连或 SSH。旧记录中经 Agent CLI X 中转或回退的路由按 SSH 显示。重连或追问后仍保留初次派发的记录。未建立派发连接的任务省略此项。
- 桌面派发默认选「把改动留在执行机」，仍记住按项目选过的方式。执行方用其项目当前分支和提交创建 worktree。同一个任务可以反复审阅和续接。主控工具用 `--worktree worker` 或终端工具的 `worktree.delivery: "worker"`，无需准备发起方基线。也可选「把改动带回当前项目」或「直接用执行机项目目录」。
- 执行机应用前校验目标项目、Git 工作区、分支、干净状态和审阅版本。目标 daemon 在本地三方应用并暂存，冲突留在执行机供用户处理。应用回执保存在执行机任务中，重连时同步。工作区与分支保留，最终提交由用户通过执行机项目处理。
- 同机派发复用现有本机连接。配对手机通过电脑现有连接及 Agent 派发工具使用执行机方式。连接设置、派发看板审阅和应用入口位于桌面。

### 12.13 派发回执与交付验证

- **先选操作 ID**。`agents start --operation-id <id>` 或 `qingcode_start` 的 `operationId` 由主控在发起前确定。`agents receipt <id>` 或 `qingcode_receipt` 查询该操作与任务。操作 ID 限 1–128 位字母、数字、下划线或连字符，按发起连接、Agent、会话及终端身份隔离。相同 ID 和指令返回已有任务。相同 ID 与不同参数返回 `operation_conflict`。
- **连接断开后核对原任务**。桌面先保存任务与操作摘要，再调用执行端。`receipt.delivery` 区分 `pending`、`confirmed`、`unconfirmed` 和 `rejected`。`stale` 表示结果来自桌面记录。传输失败时用原 ID 查询或原样重发，后者只查询已有任务。任务滚出最近 200 条历史后保留去重标记，原 ID 返回 `receipt_expired`。
- **显式要求补丁**。`--expect-patch` 或 `expectPatch: true` 须搭配 worktree。执行方在轮次结束时核对基线与工作区之间的真实改动。`completion.patch.status` 为 `ready`、`missing`、`too_large` 或 `unavailable`。`ready` 包含文件数和补丁版本，主控可与 `diff --json` 的 `revision` 对照。结束后的手动编辑可能改变当前 `diff` 版本。
- **记录验证与执行结果**。执行方在最终答复的末行声明 `QingCode verification: passed`、`failed` 或 `not_run`，缺少有效声明时记为 `unreported`。任务的 `status` 和 `wait` 的退出码沿用原契约。桌面任务详情展示验证结果及补丁交付状态。新参数要求主控端 daemon 与桌面支持新版协议。旧执行机可继续运行，回报没有改动时可识别空补丁，其余补丁状态显示待核验。
- **验收**。模拟执行机已收到请求但回执丢失。重启桌面并重连，用原操作 ID 查询和原样重发，验证只有一个执行方会话与 worktree。完成一个要求补丁但未修改文件的任务，确认执行状态和缺少补丁能分别读取。再修改文件并对照结束回执与实际补丁的版本。
