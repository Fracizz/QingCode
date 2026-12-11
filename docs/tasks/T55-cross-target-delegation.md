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
  - 支持多任务并发，单个 daemon 上限 4 个，超出返回 `busy`。
  - 内部客户端 id 与 ScheduleRunner 区分开。改 `daemon.ts` 时保证两者都能正确收到响应和事件，ScheduleRunner 现有测试不得退化。
- `delegation.run`：用 `thread/start` 在 `cwd` 新建会话，按档位设置访问模式，可选模型和推理强度。用 `thread/name/set` 命名为 `派发：<提示词首行，截断到 40 字>`，然后 `turn/start`。会话是普通会话，在电脑和手机的会话列表里照常可见，用户可以随时打开接管。
- 状态跟踪：
  - 收到 Agent 发给客户端的请求（审批、提问）时记为 `waiting`，请求解决后回到 `running`。
  - **runner 不应答任何审批或提问**，这些请求照常交给界面客户端，由用户处理（R7）。
  - 轮次结束时，取该轮最后一条 `agentMessage` 文本作为 `result`，按轮次状态记为 `completed` 或 `interrupted`，出错记为 `failed`。
  - 单轮超时沿用 ScheduleRunner 的 60 分钟。
- `delegation.send`：会话空闲时在同一会话开新一轮，`turns + 1`。运行中返回 `busy`。
- `delegation.stop`：中断当前轮。
- `delegation.read` 和 `delegation.list` 返回 DelegationTask。
- 每次状态变化都用 `broadcastUi` 推送 `delegation.update`。
- 任务记录落盘到 `<stateDir>/delegation/tasks.json`，只保留最近 200 条。daemon 重启后，未结束的任务记为 `failed`，`error: 'daemon_restart'`。
- 这些方法只接受 `ipc` 连接（主 token，包括经 SSH 的 connect --stdio）。`direct` 和 `agent` 来源一律拒绝。`agentctl/policy.ts` 的白名单不变。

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
    prompt: string              // 截断到 2000 字符，供界面显示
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
