// 文件、Git、终端与运行配置的 server 协议契约。
// server 实现与渲染进程调用都以此为准；改字段需同时改两侧。
import type { AgentKind } from './messages'
import type { TermAgentInfo, TermAgentLaunch } from './agentTerminal'

/** 文件/Git 方法统一错误码；server 以 res.error.code 返回。 */
export type WorkspaceErrorCode =
  | 'params'
  | 'not_found'
  | 'exists'
  | 'not_empty'
  | 'conflict'
  | 'cancelled'
  | 'too_large'
  | 'permission'
  | 'not_repo'
  | 'git_missing'
  | 'auth_required'
  | 'git_failed'
  | 'internal'
  | TermErrorCode

export type FsKind = 'dir' | 'file' | 'symlink'

export type FsStat = {
  path: string
  kind: FsKind
  size: number
  mtimeMs: number
}

/** 引用网页的那条回复。目标服务据此返回回复完成时保存的副本。 */
export type ReplyPageSource = { agent: AgentKind; threadId: string; itemId?: string }

export type FsReadParams = {
  path: string
  /** 字节偏移，默认 0 */
  offset?: number
  /** 读取字节数，默认且最多 2 MiB（图片 base64 时最多 10 MiB） */
  length?: number
  /** 'base64' 强制按二进制读（图片预览）；缺省自动判断 */
  encoding?: 'utf8' | 'base64'
  /** 仅手机网关使用：文件不存在时到同一仓库的其他工作区查找，结果的 path 为实际路径 */
  searchWorktrees?: boolean
  /** 仅手机网关使用：读取临时样式表时一并校验所属的 HTML 文件 */
  htmlPath?: string
  /** 读取回复中引用的网页时附上。没有副本或旧版目标服务时读取原文件 */
  reply?: ReplyPageSource
}

export type FsReadResult = {
  path: string
  content: string
  encoding: 'utf8' | 'base64'
  /** 文件总字节数 */
  size: number
  mtimeMs: number
  offset: number
  /** 本次读取字节数 */
  length: number
  /** offset + length < size */
  truncated: boolean
  /** 自动判断为二进制且未请求 base64 时为 true，content 为空 */
  binary: boolean
  /** 原文件带 BOM（UTF-8 或 UTF-16）；写回时把该值原样传回 fs.write.bom */
  bom?: boolean
  /** UTF-16 源文件已解码成 utf8 内容；写回时把该值原样传回 fs.write.sourceEncoding */
  sourceEncoding?: 'utf16le' | 'utf16be'
  /** 内容来自回复保存的副本，原文件已不存在 */
  sourceMissing?: boolean
}

export type FsWriteParams = {
  path: string
  content: string
  encoding?: 'utf8' | 'base64'
  /** 与当前 mtime 不符则返回 conflict；缺省不检查 */
  expectedMtimeMs?: number
  /** 文件不存在时是否创建，默认 true */
  create?: boolean
  /** 写文本 BOM：未指定 sourceEncoding 时写 UTF-8 BOM，否则写 FF FE / FE FF */
  bom?: boolean
  /** 按 UTF-16 源编码写回（content 仍是 utf8 文本）；base64 写入忽略这两个字段 */
  sourceEncoding?: 'utf16le' | 'utf16be'
}

export type FsSearchMode = 'name' | 'content'

export type FsSearchParams = {
  root: string
  query: string
  mode: FsSearchMode
  /** 仅匹配该 glob（相对 root，如 `*.ts`、`src/**`） */
  glob?: string
  caseSensitive?: boolean
  /** 默认 500，最多 5000 */
  maxResults?: number
}

export type FsSearchMatch = {
  /** 绝对路径 */
  path: string
  /** content 模式：1 起始行号与该行文本（截断到 300 字符） */
  line?: number
  column?: number
  text?: string
}

/** evt `fs.searchResult`：同一 searchId 可多次推送，最后一次 done:true */
export type FsSearchResultEvt = {
  searchId: string
  matches: FsSearchMatch[]
  done: boolean
  /** done 时给出：是否因 maxResults 截断 */
  truncated?: boolean
  error?: string
}

/** evt `fs.changed`：仅推送给登记了监听的客户端，200ms 去抖合并 */
export type FsChangedEvt = { paths: string[] }

export type ProjectFileEntry = { path: string; name: string; kind: 'dir' | 'file'; size: number; mtimeMs: number }
export type ProjectFileList = { entries: ProjectFileEntry[]; truncated: boolean }
export type FsRepoCandidate = { path: string; name: string; depth: number }
/** isRepo：所选目录自身就是 Git 仓库；truncated：达到数量或时间上限，结果不完整 */
export type FsRepoScan = { path: string; isRepo: boolean; repos: FsRepoCandidate[]; truncated: boolean }
export const PROJECT_CHUNK_BYTES = 256 * 1024
export const BINARY_CHUNK_BYTES = 1024 * 1024

/** 仅在协议 2 及以上且下载方显式请求时使用，手机和旧连接保留 Base64。 */
export class BinaryFileChunk {
  constructor(readonly content: Uint8Array, readonly size: number, readonly version: string) {}

  get length(): number {
    return this.content.byteLength
  }
}

export type ProjectFileChunk = { content: string; length: number; size: number; version: string }

export function isProjectCredentialFile(name: string): boolean {
  // CODEX_HOME 可指向任意目录，不能只检查默认的 .codex。
  const lower = name.toLowerCase()
  return lower === 'auth.json' || lower === '.credentials.json'
}

export type GitFileStatus = {
  /** 相对仓库根，`/` 分隔 */
  path: string
  /** 重命名/复制的原路径 */
  origPath?: string
  /** porcelain XY 中的 X（暂存区）；'.' 表示无变化，'?' 未跟踪，'!' 忽略 */
  index: string
  /** porcelain XY 中的 Y（工作区） */
  worktree: string
  conflict: boolean
}

export type GitWorkspaceInfo = { root: string; branch: string | null; linked: boolean }

export type GitBranchStatus = {
  /** 当前 Git 工作树的根目录。旧版轻量状态接口可能省略。 */
  root?: string
  /** detached 时为 null */
  branch: string | null
  upstream?: string
  ahead: number
  behind: number
}

export type GitStatusResult = GitBranchStatus & {
  root: string
  head: string | null
  files: GitFileStatus[]
  /** 支持 git.discard 从暂存区恢复工作区。旧服务始终使用 HEAD。 */
  supportsDiscardUnstaged?: true
  /** 文件操作按字面路径匹配，保留 POSIX 文件名中的反斜杠。 */
  supportsLiteralPaths?: true
}

export type GitBranch = { name: string; upstream?: string; head: string }

export type GitRemoteAddress = { name: string; url: string }

/** 指向某个提交的引用。head 仅表示分离的 HEAD；名称不含 refs/heads/ 等前缀。 */
export type GitCommitRef = {
  kind: 'branch' | 'remote' | 'tag' | 'head'
  name: string
  /** HEAD 所在的分支，或分离的 HEAD */
  current?: true
}

export type GitCommit = {
  hash: string
  parents: string[]
  author: string
  email: string
  /** 毫秒时间戳 */
  date: number
  subject: string
  /** 没有引用或旧服务未提供时省略 */
  refs?: GitCommitRef[]
}

/** 增删行数，二进制文件为 null */
export type GitDiffStat = { path: string; added: number | null; removed: number | null }

export type ManagedGitWorktree = { id: string; root: string; cwd: string; branch: string; projectCwd?: string }

/** What removing a managed worktree would touch. Older servers do not have this check. */
export type WorktreeCleanupCheck = {
  /** Uncommitted or untracked files exist. Removal is always refused. */
  changed: boolean
  /** Ignored files and directories that would be deleted, relative to the worktree, possibly cut short. */
  ignored: string[]
  ignoredTotal: number
  /** Pass back as `discardIgnored`. It stops matching when the set of ignored files changes. */
  confirmation: string
}

/** 迁移数据包的分块与总量上限，两端一致。 */
export const HANDOFF_CHUNK_BYTES = 512 * 1024
export const HANDOFF_MAX_BYTES = 200 * 1024 * 1024

/** 源目标打包的代码：head 是当前提交，snapshot 是以它为父、包含未提交改动的临时提交。 */
export type GitHandoffPackage = {
  size: number
  sha256: string
  head: string
  snapshot: string
  /** 分离 HEAD 时为 null */
  branch: string | null
  dirty: boolean
  /** 没有带走的文件：Agent 凭据与未登记的嵌套仓库 */
  skipped: string[]
}

export type CheckpointChat = { cwd: string; agent: AgentKind; threadId: string }
export type CheckpointResult = {
  canRewind: boolean
  filesChanged: string[]
  insertions: number
  deletions: number
  confirmation?: string
  undoId?: string
  shared: boolean
}

export interface WorkspaceMethods {
  'fs.stat': { params: { path: string }; result: FsStat }
  'fs.read': { params: FsReadParams; result: FsReadResult }
  'fs.write': { params: FsWriteParams; result: { mtimeMs: number } }
  'fs.mkdir': { params: { path: string; recursive?: boolean }; result: Record<string, never> }
  'fs.createFile': { params: { path: string }; result: Record<string, never> }
  'fs.rename': { params: { from: string; to: string }; result: Record<string, never> }
  'fs.delete': { params: { path: string; recursive?: boolean }; result: Record<string, never> }
  'fs.search': { params: FsSearchParams; result: { searchId: string } }
  'fs.searchCancel': { params: { searchId: string }; result: Record<string, never> }
  'fs.project.list': { params: { root: string; path?: string; hidden?: boolean }; result: ProjectFileList }
  'fs.project.search': { params: { root: string; path?: string; query: string; hidden?: boolean; limit?: number; searchId?: string }; result: ProjectFileList }
  'fs.project.searchCancel': { params: { searchId: string }; result: Record<string, never> }
  'fs.project.read': { params: { root: string; path: string; offset?: number; length?: number; version?: string; binary?: boolean }; result: ProjectFileChunk | BinaryFileChunk }
  'fs.project.preview': { params: FsReadParams & { root: string }; result: FsReadResult }
  'fs.temp.imagePreview': { params: { path: string }; result: FsReadResult }
  'fs.temp.htmlPreview': { params: Pick<FsReadParams, 'path' | 'offset' | 'length' | 'reply'>; result: FsReadResult }
  'fs.temp.stylePreview': { params: { path: string; htmlPath: string }; result: FsReadResult }
  /** 全量替换本连接的监听集合；空数组即取消全部 */
  'fs.watch': { params: { paths: string[] }; result: Record<string, never> }
  /** 扫描父目录下的 Git 仓库，供添加项目组时选择；不跟随符号链接，进入仓库后不再向下 */
  'fs.findRepos': { params: { path: string; maxDepth?: number; limit?: number }; result: FsRepoScan }

  'git.status': { params: { cwd: string }; result: GitStatusResult }
  'git.workspaceInfo': { params: { cwd: string }; result: GitWorkspaceInfo | null }
  'git.branchStatus': { params: { cwd: string }; result: GitBranchStatus }
  'git.pr.status': { params: { cwd: string; id?: string; failureFor?: string }; result: { failureLog?: string; status: import('./threadTools').BranchPullStatus | null } }
  'git.worktree.landed': { params: { cwd: string; id: string; targetRef?: string }; result: { status: import('./threadTools').LandedStatus | null } }
  'git.checkpoint.list': { params: CheckpointChat; result: { turnIds: string[] } }
  'git.checkpoint.rewind': {
    params: CheckpointChat & { turnId: string; confirmation?: string; undoId?: string }
    result: CheckpointResult
  }
  'git.worktree.list': { params: { cwd: string }; result: { worktrees: ManagedGitWorktree[] } }
  /** 文件不在当前工作区时，到同一仓库的其他工作区找相对路径相同的文件；找不到时 path 为 null */
  'git.worktree.locate': { params: { path: string }; result: { path: string; root: string } | { path: null } }
  'git.worktree.create': { params: { cwd: string; id: string; base?: string }; result: ManagedGitWorktree }
  'git.worktree.cleanupCheck': { params: { cwd: string; id: string }; result: WorktreeCleanupCheck }
  /** Refuses when any local file is left. `discardIgnored` allows deleting exactly the ignored files that were confirmed. */
  'git.worktree.remove': { params: { cwd: string; id: string; discardIgnored?: string }; result: Record<string, never> }
  /** 跨目标迁移代码：目标上报已有提交，源据此生成增量包，客户端分块中转后在目标的新工作区还原 */
  'git.handoff.refs': { params: { cwd: string }; result: { commits: string[] } }
  'git.handoff.export': { params: { cwd: string; id: string; have: string[] }; result: GitHandoffPackage }
  'git.handoff.read': { params: { id: string; offset: number }; result: { content: string; length: number } }
  'git.handoff.write': { params: { id: string; offset: number; content: string }; result: Record<string, never> }
  'git.handoff.import': {
    params: { cwd: string; id: string; sha256: string; head: string; snapshot: string }
    result: ManagedGitWorktree
  }
  'git.handoff.drop': { params: { id: string }; result: Record<string, never> }
  'git.diff': {
    params: { cwd: string; path?: string; staged?: boolean; fromHead?: boolean; contextLines?: number; commit?: string }
    result: { diff: string; truncated: boolean }
  }
  /** 暂存区相对 HEAD、工作区相对暂存区的逐文件增删行数。未暂存组含未跟踪文件，过大或过多时省略其中一部分 */
  'git.diffStat': { params: { cwd: string }; result: { staged: GitDiffStat[]; unstaged: GitDiffStat[] } }
  'git.show': {
    params: { cwd: string; path: string; ref?: string }
    result: { content: string; binary: boolean; exists: boolean }
  }
  'git.stage': { params: { cwd: string; paths: string[] }; result: Record<string, never> }
  'git.unstage': { params: { cwd: string; paths: string[] }; result: Record<string, never> }
  'git.discard': {
    params: { cwd: string; paths: string[]; includeUntracked?: boolean; source?: 'index' }
    result: Record<string, never>
  }
  'git.commit': {
    params: { cwd: string; message: string; amend?: boolean }
    result: { commit: string }
  }
  'git.branches': {
    params: { cwd: string }
    result: { current: string | null; local: GitBranch[]; remote: GitBranch[] }
  }
  'git.switch': {
    params: { cwd: string; branch: string; create?: boolean }
    result: Record<string, never>
  }
  'git.remotes': { params: { cwd: string }; result: { remotes: GitRemoteAddress[] } }
  'git.fetch': { params: { cwd: string; remote?: string }; result: { output: string } }
  'git.pull': { params: { cwd: string; remote?: string; branch?: string }; result: { output: string } }
  'git.push': {
    params: { cwd: string; remote?: string; branch?: string; setUpstream?: boolean }
    result: { output: string }
  }
  'git.log': {
    params: { cwd: string; path?: string; limit?: number; skip?: number }
    result: { commits: GitCommit[] }
  }
  'git.commitFiles': {
    params: { cwd: string; commit: string }
    result: { files: Array<{ path: string; origPath?: string; status: string }> }
  }
  /** 可用性探测：只运行 `<exe> --version`（docs/agent-adapters.md §7）。 */
  'agent.probe': { params: AgentProbeParams; result: AgentProbeResult }
}

export type WorkspaceMethod = keyof WorkspaceMethods

/** 探测目标机上用户已安装的 Agent；不开会话、不读凭据、不下载安装。 */
export type AgentProbeAgent = 'codex' | 'claude' | 'pi'

export type AgentProbeParams = {
  agent: AgentProbeAgent
  /** 留空则按 PATH / 常见安装目录解析 */
  path?: string
}

export type AgentProbeResult = {
  found: boolean
  /** 实际找到的可执行文件；未找到时为传入路径或空串 */
  path: string
  version?: string
  error?: string
}

// ---- 终端 term.*（docs/spikes/terminal.md §6，T29 定稿） ----
// PTY 字节一律 base64；终端归 daemon 所有，连接断开只取消订阅、不关终端。

export type TermErrorCode =
  /** 目标上没有可用的 PTY 后端（远端缺 python3 与 util-linux script；Windows 未接 ConPTY） */
  | 'pty_unavailable'
  | 'term_not_found'
  /** 终端已退出（缓冲仍可 attach），不能再写入 */
  | 'term_exited'
  /** 写入队列积压，客户端应稍后重试 */
  | 'term_backpressure'
  /** 聊天的回车在写入终端之前就被拒绝，同一发送 ID 也没有写出过：内容一定没有提交 */
  | 'term_input_rejected'
  /** term.write 单次超过 1 MiB 原始字节 */
  | 'term_input_too_large'
  | 'term_spawn_failed'
  /** 旧版 daemon 限制同时存活的终端数时返回；新版不再限制，保留以兼容旧版 */
  | 'term_limit'

export type TermBackend = 'python' | 'script' | 'conpty'
export type TermBackendPreference = 'auto' | TermBackend

export type TermOpenParams = {
  /** 留空由 server 生成；已存在则直接接回（created:false），忽略其余参数 */
  termId?: string
  /** 必须是绝对路径且存在 */
  cwd: string
  /** 默认 $SHELL，否则 /bin/sh */
  shell?: string
  args?: string[]
  /** 默认 80×24，规整到 1..1000 */
  cols?: number
  rows?: number
  /** 叠加到 daemon 环境上；LD_*、DYLD_*、PYTHON*、QN_* 等被拒绝 */
  env?: Record<string, string>
  backend?: TermBackendPreference
  /** 终端对话模式：在登录 Shell 里启动该 Agent 的官方交互式 CLI，退出后留在 Shell；忽略 shell/args */
  agent?: TermAgentLaunch
  /** Dedicated interactive CLI or shell. The user enters every auth command. */
  accountTerminal?: Pick<TermAgentLaunch, 'kind' | 'runtime'>
}

export type TermExitInfo = {
  code: number | null
  /** 信号名，如 'SIGHUP' */
  signal: string | null
  /** hibernated：daemon 因 Agent 终端长时间空闲自动结束了 CLI，会话已由官方程序保存，可按会话 id 接续 */
  reason?: 'hibernated'
}

/** Agent 终端空闲自动休眠的默认时长：0，即不休眠。 */
export const TERM_HIBERNATE_DEFAULT_MS = 0
/** term.hibernate 允许的非零最小值与最大值，0 表示关闭。 */
export const TERM_HIBERNATE_MIN_MS = 60 * 1000
export const TERM_HIBERNATE_MAX_MS = 7 * 24 * 60 * 60 * 1000

/** term.hibernate：设置 daemon 的 Agent 终端空闲休眠时长（毫秒），0 关闭；daemon 未收到时按默认值 */
export type TermHibernateParams = { idleMs: number }

/**
 * term.agentSession：客户端推断出 Codex 终端里的当前会话后告知 daemon（Codex 交互式 CLI 不能预先指定会话 id，
 * 也没有只作用于本次启动的 Hook）。daemon 改关联并经 term.activity 的 agent 下发，其他电脑与手机随之跟随，
 * 空闲休眠后也接续这个会话。只接受仍在运行的 Codex 终端；applied 为 false 表示未改动。
 */
export type TermAgentSessionParams = { termId: string; sessionId: string }

export type TermAgentState = 'idle' | 'working' | 'blocked' | 'done' | 'error'
export type TermAgentBlockKind = 'permission' | 'question' | 'auth'
/** 终端里 Agent 的运行状态；hook 来自 Claude 的 HTTP Hook，program 来自 CLI 自报的 OSC 7501，output 来自输出节奏推断 */
export type TermAgentStatus = {
  state: TermAgentState
  kind?: TermAgentBlockKind
  /** CLI 自报的一行说明，已去控制字符，最长 200 字 */
  msg?: string
  /** 本轮已停下、仍在后台运行的任务数（命令、监视、子代理等）。state 不变，仍可发送消息；缺省表示没有或目标版本较旧。 */
  backgroundTasks?: number
  /** backgroundTasks 中的命令和监视数。全部都是时不算在等，照常提示结果；缺省表示没有或目标版本较旧。 */
  backgroundCommands?: number
  /** 只随 done 出现：这一轮的完成此前已上报过，其间 CLI 只执行了 /effort、/compact 等不产生新一轮的操作。客户端不再提醒；缺省表示新完成或目标版本较旧。 */
  repeat?: true
  source: 'hook' | 'program' | 'output'
}

export type TermInfo = {
  terminalChat?: boolean
  termId: string
  cwd: string
  shell: string
  args: string[]
  pid: number | null
  backend: TermBackend
  /** script 兜底为 false：运行时改尺寸无效 */
  supportsResize: boolean
  alive: boolean
  exit?: TermExitInfo
  lastSeq: number
  cols: number
  rows: number
  /** 毫秒时间戳 */
  startedAt: number
  exitedAt?: number
  /** 以终端对话模式启动时的 Agent 信息 */
  agent?: TermAgentInfo
  /** 是否正在工作：等价于 status.state === 'working'，保留给旧客户端；变化经 evt term.activity 推送 */
  busy?: boolean
  /** 终端里 Agent 的运行状态；Agent 终端恒有，普通终端只在程序自报（OSC 7501）后才有 */
  status?: TermAgentStatus
  /** 该终端输出里最近发现的本地服务地址，去重、旧的在前，最多 5 个；新增经 evt term.url 推送 */
  urls?: string[]
  /** 由预热条目领取而来，便于客户端标识（非必须） */
  prewarmed?: true
  /** Agent 在 CLI 里切换后的当前目录（如 Claude 的 /cd），与 cwd 不同时才有；客户端据此解析输出里的相对路径。变化经 evt term.activity 推送 */
  agentCwd?: string
  /** Claude 终端聊天的共享队列摘要：有待发消息时才有。客户端据此在聊天隐藏或卸载时仍可代发，变化经 evt term.activity 推送 */
  chatQueue?: TermChatQueueSummary
}

/** 当前会话的待发队列。scheduled 表示已绑定原轮、原轮正常结束后可自动发送；暂停或待核对时为 false。 */
export type TermChatQueueSummary = { sessionId: string; items: number; scheduled: boolean }

/* 对话列表发现终端时只传关联与展示字段，不下发启动参数、进程信息或终端输出里的地址。 */
export type TerminalThreadInfo = Pick<TermInfo, 'termId' | 'agent' | 'cwd' | 'startedAt' | 'alive' | 'exit' | 'busy' | 'status' | 'terminalChat'>

export type TermOpenResult = TermInfo & { created: boolean; accountCommand?: string }

/** 声明某项目希望保持的预热终端；空集合表示清除该目录的预热。 */
export type TermPrewarmParams = {
  cwd: string
  /** 预热一个普通 Shell（默认 Shell，无自定义 shell/args/env） */
  shell: boolean
  /** 预热这些 Agent 的终端（只允许 kind 与 runtime，不允许 from/fork） */
  agents: TermAgentLaunch[]
} | {
  /** Windows 连接就绪时仅预热专用目录里的 Claude。省略 cwd，旧 daemon 会拒绝并沿用项目声明。 */
  scope: 'connection'
  cwd?: never
  shell: false
  agents: TermAgentLaunch[]
}

export type TermPrewarmResult = { ready: number; preparing: number }

export type TermOutputChunk = { seq: number; data: string }

/** 渲染端序列化的屏幕快照（如 @xterm/addon-serialize），代表 seq ≤ snapshot.seq 的全部输出 */
export type TermSnapshot = { seq: number; data: string; cols: number; rows: number }

export type TermAttachParams = {
  termId: string
  /** 客户端已收到的最大 seq；首次接回传 0 */
  sinceSeq?: number
}

export type TermAttachResult = TermInfo & {
  /**
   * replay：chunks 即缺失的增量，直接写入；
   * snapshot：先清屏写 snapshot，再写 chunks；
   * resync：缓冲已截断且无可用快照，清屏后写 chunks 并提示历史输出已丢失
   */
  mode: 'replay' | 'snapshot' | 'resync'
  truncated: boolean
  chunks: TermOutputChunk[]
  snapshot?: TermSnapshot
}

/** evt `term.data`：只发给订阅了该终端（open/attach 过且未 detach）的连接 */
export type TermDataEvt = { termId: string; seq: number; data: string }
/** evt `term.exit`：在最后一块 term.data 之后发出 */
export type TermExitEvt = { termId: string } & TermExitInfo
/** evt `term.resized`：by 为发起改尺寸的连接 clientId */
export type TermResizedEvt = { termId: string; cols: number; rows: number; by: number | null }
/**
 * evt `term.activity`：终端运行状态变化，发给调用过 term.list/open/attach 的全部连接；status 缺省表示无状态或已清除。
 * agent 在 Claude 首发撤销 newChat 标记或终端里的会话换了 id 时带上（Claude 的 /clear、/resume，pi 的 /new、/resume、/fork，或客户端经 term.agentSession 告知的 Codex 会话），客户端据此把终端改关联到新会话。
 */
export type TermActivityEvt = {
  termId: string
  busy: boolean
  status?: TermAgentStatus
  agent?: TermAgentInfo
  /** Agent 当前目录变化时附带（回到启动目录时为启动目录） */
  agentCwd?: string
  /** 同 TermInfo.chatQueue；新版服务每次活动都带上当前摘要，缺省表示没有待发消息 */
  chatQueue?: TermChatQueueSummary
}
/** evt `term.url`：终端输出里新出现的本地服务地址，发送范围同 term.activity；url 保留原始 host（0.0.0.0 由客户端换成 localhost），host 为 URL 形式（IPv6 带方括号） */
export type TermUrlEvt = { termId: string; url: string; host: string; port: number }
/** evt `term.error`：终端运行中的异步错误（同步错误走 res.error） */
export type TermErrorEvt = { termId: string; code: TermErrorCode | 'internal'; message: string }

// 用接口合并追加 term.* 条目，避免与其他任务在同一接口体内交叉编辑。
export interface WorkspaceMethods {
  'term.open': { params: TermOpenParams; result: TermOpenResult }
  /** 声明式：对 cwd 计算规格差集，异步补齐隐藏终端；返回该 cwd 当前就绪与准备中的数量 */
  'term.prewarm': { params: TermPrewarmParams; result: TermPrewarmResult }
  /** data 为 base64；返回实际接受的原始字节数 */
  'term.chatQueue': { params: import('./terminalChat').TerminalQueueParams; result: import('./terminalChat').TerminalQueueSnapshot }
  'term.chatRead': { params: import('./terminalChat').TerminalChatReadParams; result: import('./terminalChat').TerminalChatReadResult }
  'term.chatInput': { params: import('./terminalChat').TerminalChatInputParams; result: import('./terminalChat').TerminalChatInputResult }
  /** 仅由用户在会话内确认「完全访问」触发；终端 id 与输出序号保持连续 */
  'term.chatRestart': { params: import('./terminalChat').TerminalChatRestartParams; result: Record<string, never> }
  /** 自定义快捷键的正文和延迟回车都标记为 true，普通终端输入为 false。旧客户端缺省，无法区分菜单编号和快捷键。 */
  'term.write': { params: { termId: string; data: string; shortcut?: boolean }; result: { acceptedBytes: number } }
  /** applied:false 表示后端不支持运行时改尺寸（script 兜底），尺寸保持不变 */
  'term.resize': {
    params: { termId: string; cols: number; rows: number }
    result: { applied: boolean; cols: number; rows: number }
  }
  /** 终止并释放缓冲；未知或已关闭的 termId 也返回成功（幂等） */
  'term.close': { params: { termId: string }; result: Record<string, never> }
  /** 订阅并取回缺失输出；之后的输出经 evt term.data 推送 */
  'term.attach': { params: TermAttachParams; result: TermAttachResult }
  /** 仅取消本连接的订阅，终端继续运行 */
  'term.detach': { params: { termId: string }; result: Record<string, never> }
  /** 上传屏幕快照供缓冲截断后的接回使用；seq 比已存快照旧时 stored:false */
  'term.snapshot': { params: { termId: string } & TermSnapshot; result: { stored: boolean } }
  'term.list': { params: Record<string, never>; result: { terminals: TermInfo[] } }
  /** daemon 级设置，对全部 Agent 终端生效；返回生效值 */
  'term.hibernate': { params: TermHibernateParams; result: { idleMs: number } }
  'term.agentSession': { params: TermAgentSessionParams; result: { applied: boolean } }
}

// ---- 运行配置 run.*（兼容旧版 .qingcode/run.json） ----
// 运行配置是用户自己的命令：只有用户点击才 run.start，server 不自动执行任何命令。
// 进程归 daemon 所有，客户端断开不停止；输出以 utf8 文本推送，保留 ANSI 转义。

export type RunTaskType = 'command' | 'ps1' | 'bat' | 'sh' | 'script'
export type RunOs = 'windows' | 'linux' | 'macos'

/** 旧版 run.json 中 `task.os.<系统>` 的覆盖字段 */
export type RunTaskOverride = {
  type?: RunTaskType
  target?: string
  cwd?: string
  env?: Record<string, string>
}

export type RunStartTask = {
  type: RunTaskType
  /** command 为命令行；其余类型为脚本路径（相对 task.cwd） */
  target: string
  /** 相对 params.cwd，也可为绝对路径 */
  cwd?: string
  env?: Record<string, string>
  /** 可选：按 server 所在系统合并覆盖后再执行（客户端已解析时不传） */
  os?: Partial<Record<RunOs, RunTaskOverride>>
}

export type RunStartParams = {
  /** 项目根，绝对路径 */
  cwd: string
  task: RunStartTask
  /** 显示名 */
  label?: string
  /** 客户端自定义关联键（如 `<configId>/<taskId>`），原样出现在 RunInfo 中 */
  key?: string
}

export type RunInfo = {
  runId: string
  label: string
  key?: string
  /** run.start 的 params.cwd（项目根） */
  cwd: string
  /** 实际工作目录 */
  workdir: string
  /** 便于展示的完整命令行 */
  command: string
  pid: number | null
  startedAt: number
  /** 运行中为 undefined；被信号结束时为 null */
  exitCode?: number | null
  signal?: string | null
  endedAt?: number
  lastSeq: number
}

export type RunOutputChunk = { seq: number; stream: 'stdout' | 'stderr'; data: string }

export type RunOutputResult = {
  runId: string
  chunks: RunOutputChunk[]
  /** 缓冲（每个 run 1 MiB）已丢弃了 seq > sinceSeq 的部分旧输出 */
  truncated: boolean
  lastSeq: number
  running: boolean
}

/** evt `run.data`：广播给调用过任意 run.* 的连接，前端按 runId 过滤 */
export type RunDataEvt = { runId: string } & RunOutputChunk
/** evt `run.exit`：在该 run 最后一块 run.data 之后发出 */
export type RunExitEvt = { runId: string; exitCode: number | null; signal: string | null }

// 用接口合并追加 run.* 条目，避免与其他任务在同一接口体内交叉编辑。
export interface WorkspaceMethods {
  'run.start': { params: RunStartParams; result: { runId: string; pid: number | null } }
  /** 未知或已结束的 runId 也返回成功（幂等） */
  'run.stop': { params: { runId: string }; result: Record<string, never> }
  /** 运行中的全部 + 最近结束的 20 条；platform 供客户端按 task.os 过滤 */
  'run.list': { params: Record<string, never>; result: { platform: RunOs; runs: RunInfo[] } }
  'run.output': { params: { runId: string; sinceSeq?: number }; result: RunOutputResult }
}
