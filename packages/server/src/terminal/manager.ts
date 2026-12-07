// 终端托管：终端归 daemon 所有、与连接解耦；连接只是订阅者。
// 预热条目是隐藏终端：已 spawn 的 PTY 不进 terminals 表，只在领取时转成正常终端。
import { randomBytes } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import type { TermPrewarmResult } from '@qn/protocol/src/workspace'
import type {
  TermAgentInfo,
  TermAgentLaunch,
  TermAttachResult,
  TermDataEvt,
  TermErrorEvt,
  TermExitEvt,
  TermExitInfo,
  TermInfo,
  TermOpenResult,
  TermResizedEvt,
  TermSnapshot,
} from './types'
import type { WorkspaceContext } from '../workspace/registry'
import type { PtyBackendResolver, PtyExit, PtyProcess } from './backend'
import { OutputCoalescer, TermOutputBuffer, planAttach } from './buffer'
import {
  DEFAULT_COLS,
  DEFAULT_ROWS,
  MAX_WRITE_QUEUE_BYTES,
  buildEnv,
  defaultShell,
  generateTermId,
  termError,
  type OpenRequest,
  type PrewarmRequest,
} from './logic'
import {
  PREWARM_TTL_MS,
  agentSpec,
  claimSpec,
  desiredSpecs,
  diffSpecs,
  isExpired,
  planDeclarations,
  prewarmPathKey,
  prewarmRetryDelay,
  type PrewarmDeclarationState,
} from './prewarm'
import { createDefaultResolver } from './posix'
import { defaultAgentLaunchDeps, planAgentLaunch, type AgentLaunchDeps } from './agentLaunch'

const FLUSH_DELAY_MS = 8
const EXITED_RETENTION_MS = 10 * 60 * 1000
const MAX_TERMINALS = 32

/** 声明里的一个规格：普通 Shell 或某 Agent 的常驻启动计划。 */
interface PrewarmTarget {
  spec: string
  agent?: TermAgentLaunch
}

interface PrewarmDeclaration {
  key: string
  cwd: string
  plans: PrewarmTarget[]
  declaredAt: number
  expireTimer: ReturnType<typeof setTimeout> | null
}

interface PrewarmEntry {
  key: string
  spec: string
  cwd: string
  agent?: TermAgentLaunch
  term: Terminal | null
  spawning: boolean
  failures: number
  retryTimer: ReturnType<typeof setTimeout> | null
}

export interface TerminalManagerOptions {
  resolveBackend?: PtyBackendResolver
  env?: NodeJS.ProcessEnv
  now?: () => number
  randomId?: () => string
  /** 输出节流：不足一块的数据最多攒这么久再发 */
  flushDelayMs?: number
  /** 退出后保留缓冲供接回的时长 */
  retentionMs?: number
  maxTerminals?: number
  bufferBytes?: number
  /** cwd 不存在或不是目录时抛 WorkspaceError */
  checkCwd?: (cwd: string) => Promise<void>
  /** 终端对话模式的可执行文件解析与会话 id 生成（测试注入） */
  agentLaunch?: Partial<AgentLaunchDeps>
}

interface Terminal {
  id: string
  cwd: string
  shell: string
  args: string[]
  backend: PtyProcess['backend']
  supportsResize: boolean
  pid: number | null
  startedAt: number
  cols: number
  rows: number
  proc: PtyProcess | null
  closing: boolean
  buffer: TermOutputBuffer
  coalescer: OutputCoalescer
  flushTimer: ReturnType<typeof setTimeout> | null
  retentionTimer: ReturnType<typeof setTimeout> | null
  subscribers: Set<WorkspaceContext>
  exit: TermExitInfo | null
  exitedAt: number | null
  snapshot: TermSnapshot | null
  agent?: TermAgentInfo
  /** 隐藏的预热终端：不出现在 term.list，也不能按 id attach/write */
  hidden: boolean
  prewarmEntry: PrewarmEntry | null
  /** 由预热领取而来 */
  prewarmed?: true
}

async function defaultCheckCwd(cwd: string): Promise<void> {
  let stat
  try {
    stat = await fsp.stat(cwd)
  } catch {
    throw termError('not_found', 'cwd 不存在')
  }
  if (!stat.isDirectory()) throw termError('params', 'cwd 不是目录')
}

export class TerminalManager {
  private readonly terminals = new Map<string, Terminal>()
  private readonly opening = new Map<string, Promise<Terminal>>()
  private readonly prewarmDeclarations = new Map<string, PrewarmDeclaration>()
  private readonly prewarmEntries = new Map<string, Map<string, PrewarmEntry>>()
  private readonly watchedContexts = new WeakSet<WorkspaceContext>()
  private resolveBackend: PtyBackendResolver
  private readonly env: NodeJS.ProcessEnv
  private readonly now: () => number
  private readonly randomId: () => string
  private readonly flushDelayMs: number
  private readonly retentionMs: number
  private readonly maxTerminals: number
  private readonly bufferBytes: number | undefined
  private readonly checkCwd: (cwd: string) => Promise<void>
  private readonly agentLaunch: Partial<AgentLaunchDeps>
  private stopped = false
  private onWorkEnded?: () => void

  constructor(options: TerminalManagerOptions = {}) {
    this.resolveBackend = options.resolveBackend ?? createDefaultResolver()
    this.env = options.env ?? process.env
    this.now = options.now ?? Date.now
    this.randomId = options.randomId ?? (() => randomBytes(6).toString('hex'))
    this.flushDelayMs = options.flushDelayMs ?? FLUSH_DELAY_MS
    this.retentionMs = options.retentionMs ?? EXITED_RETENTION_MS
    this.maxTerminals = options.maxTerminals ?? MAX_TERMINALS
    this.bufferBytes = options.bufferBytes
    this.checkCwd = options.checkCwd ?? defaultCheckCwd
    this.agentLaunch = options.agentLaunch ?? {}
  }

  private agentLaunchDeps(): AgentLaunchDeps {
    return { ...defaultAgentLaunchDeps(this.env, defaultShell(this.env)), ...this.agentLaunch }
  }

  /** T31：Windows 上换成 ConPTY 解析器（可在内部回退到默认解析器）。 */
  setResolver(resolver: PtyBackendResolver): void {
    this.resolveBackend = resolver
  }

  setWorkEndedListener(listener: (() => void) | undefined): void {
    this.onWorkEnded = listener
  }

  /** 仍在运行（含启动中）的终端数：daemon 空闲退出判定要计入。 */
  get activeCount(): number {
    let count = this.opening.size
    for (const term of this.terminals.values()) if (term.proc) count++
    return count
  }

  async open(req: OpenRequest, ctx: WorkspaceContext): Promise<TermOpenResult> {
    if (this.stopped) throw termError('term_spawn_failed', 'daemon 正在退出')
    if (req.termId) {
      // 同一 termId 视为接回（含已退出、仍在保留期的终端）；正在启动的等它启动完再接回。
      const pendingOpen = this.opening.get(req.termId)
      const existing = this.terminals.get(req.termId) ?? (pendingOpen ? await pendingOpen : undefined)
      if (existing) {
        if (this.terminals.get(existing.id) !== existing) throw termError('term_not_found', `终端已关闭: ${existing.id}`)
        this.subscribe(existing, ctx)
        return { ...this.info(existing), created: false }
      }
    }
    // 先领取同 cwd 同规格的隐藏终端；任何失败都回退为正常 spawn，不让打开终端因预热失败而失败。
    const claimed = this.claimPrewarmed(req, ctx)
    if (claimed) return { ...claimed, created: true }
    // 从这里到 opening.set 之间不能有 await，否则同 termId 的并发 open 会各起一个终端。
    if (this.activeCount >= this.maxTerminals) {
      throw termError('term_limit', `同时运行的终端已达上限 ${this.maxTerminals}`)
    }
    let id = req.termId ?? generateTermId(this.randomId)
    while (!req.termId && (this.terminals.has(id) || this.opening.has(id))) id = generateTermId(this.randomId)
    const pending = this.spawn(id, req)
    this.opening.set(id, pending)
    let term: Terminal
    try {
      term = await pending
    } finally {
      this.opening.delete(id)
      this.onWorkEnded?.()
    }
    this.subscribe(term, ctx)
    return { ...this.info(term), created: true }
  }

  write(termId: string, data: Buffer): { acceptedBytes: number } {
    const term = this.require(termId)
    if (!term.proc || term.closing) throw termError('term_exited', '终端已退出')
    if (data.byteLength === 0) return { acceptedBytes: 0 }
    if (term.proc.pendingWriteBytes() + data.byteLength > MAX_WRITE_QUEUE_BYTES) {
      throw termError('term_backpressure', '终端写入积压，请稍后重试')
    }
    term.proc.write(data)
    return { acceptedBytes: data.byteLength }
  }

  resize(termId: string, cols: number, rows: number, ctx: WorkspaceContext): { applied: boolean; cols: number; rows: number } {
    const term = this.require(termId)
    if (!term.proc || term.closing || !term.supportsResize || !term.proc.resize(cols, rows)) {
      return { applied: false, cols: term.cols, rows: term.rows }
    }
    term.cols = cols
    term.rows = rows
    const evt: TermResizedEvt = { termId, cols, rows, by: ctx.clientId }
    this.broadcast(term, 'term.resized', evt)
    return { applied: true, cols, rows }
  }

  close(termId: string): Record<string, never> {
    const term = this.terminals.get(termId)
    if (!term) return {}
    if (term.proc) {
      // 等退出事件到达后再移除：订阅者还要收到 term.exit。
      term.closing = true
      term.proc.kill()
    } else {
      this.remove(term)
    }
    return {}
  }

  attach(termId: string, sinceSeq: number, ctx: WorkspaceContext): TermAttachResult {
    const term = this.require(termId)
    // 先订阅再取回放：合并器里尚未入缓冲的数据随后以 term.data 下发，seq 不重不漏。
    this.subscribe(term, ctx)
    const plan = planAttach(term.buffer, sinceSeq, term.snapshot)
    return {
      ...this.info(term),
      lastSeq: plan.lastSeq,
      mode: plan.mode,
      truncated: plan.truncated,
      chunks: plan.chunks,
      ...(plan.snapshot ? { snapshot: plan.snapshot } : {}),
    }
  }

  detach(termId: string, ctx: WorkspaceContext): Record<string, never> {
    this.terminals.get(termId)?.subscribers.delete(ctx)
    return {}
  }

  snapshot(termId: string, snapshot: TermSnapshot): { stored: boolean } {
    const term = this.require(termId)
    if (snapshot.seq > term.buffer.lastSeq) throw termError('params', 'snapshot.seq 超过终端当前输出进度')
    if (term.snapshot && term.snapshot.seq > snapshot.seq) return { stored: false }
    term.snapshot = snapshot
    return { stored: true }
  }

  list(): { terminals: TermInfo[] } {
    // 主动关闭后仍等进程退出以发送 term.exit，但终端列表已无需恢复它。
    return { terminals: [...this.terminals.values()].filter((term) => !term.closing).map((term) => this.info(term)) }
  }

  /** daemon 退出时调用：结束全部终端与全部预热条目（PTY 宿主在控制通道断开时也会自行收尾）。 */
  shutdown(): void {
    this.stopped = true
    for (const term of this.terminals.values()) {
      if (term.flushTimer) clearTimeout(term.flushTimer)
      if (term.retentionTimer) clearTimeout(term.retentionTimer)
      term.subscribers.clear()
      term.proc?.kill()
    }
    this.terminals.clear()
    this.clearPrewarm()
  }

  private async spawn(id: string, req: OpenRequest, prewarmEntry: PrewarmEntry | null = null): Promise<Terminal> {
    await this.checkCwd(req.cwd)
    const backend = await this.resolveBackend(req.backend)
    const plan = req.agent ? planAgentLaunch(req.agent, this.agentLaunchDeps()) : null
    const shell = plan?.shell ?? req.shell ?? defaultShell(this.env)
    const args = plan?.args ?? req.args
    const proc = await backend.spawn({
      shell,
      args,
      cwd: req.cwd,
      cols: req.cols,
      rows: req.rows,
      env: buildEnv(this.env, { ...req.env, ...plan?.env }, req.cols, req.rows),
    })
    if (this.stopped) {
      proc.kill()
      throw termError('term_spawn_failed', 'daemon 正在退出')
    }
    const term: Terminal = {
      id,
      cwd: req.cwd,
      shell,
      args,
      ...(plan ? { agent: plan.info } : {}),
      backend: proc.backend,
      supportsResize: proc.supportsResize,
      pid: proc.pid,
      startedAt: this.now(),
      cols: req.cols,
      rows: req.rows,
      proc,
      closing: false,
      buffer: new TermOutputBuffer(this.bufferBytes !== undefined ? { maxRawBytes: this.bufferBytes } : {}),
      coalescer: new OutputCoalescer(),
      flushTimer: null,
      retentionTimer: null,
      subscribers: new Set(),
      exit: null,
      exitedAt: null,
      snapshot: null,
      hidden: prewarmEntry !== null,
      prewarmEntry,
    }
    // 隐藏终端不进 terminals 表：term.list 看不到，也不能按 id attach/write。
    if (!term.hidden) this.terminals.set(id, term)
    proc.onData((chunk) => this.onData(term, chunk))
    proc.onExit((exit) => this.onExit(term, exit))
    return term
  }

  private onData(term: Terminal, chunk: Buffer): void {
    for (const ready of term.coalescer.push(chunk)) this.emitChunk(term, ready)
    if (term.coalescer.pendingBytes > 0 && !term.flushTimer) {
      term.flushTimer = setTimeout(() => {
        term.flushTimer = null
        this.flush(term)
      }, this.flushDelayMs)
      term.flushTimer.unref?.()
    }
  }

  private flush(term: Terminal): void {
    if (term.flushTimer) {
      clearTimeout(term.flushTimer)
      term.flushTimer = null
    }
    const rest = term.coalescer.drain()
    if (rest) this.emitChunk(term, rest)
  }

  private emitChunk(term: Terminal, raw: Buffer): void {
    const chunk = term.buffer.append(raw)
    if (term.subscribers.size === 0) return
    const evt: TermDataEvt = { termId: term.id, seq: chunk.seq, data: chunk.data }
    this.broadcast(term, 'term.data', evt)
  }

  private onExit(term: Terminal, exit: PtyExit): void {
    this.flush(term)
    term.proc = null
    term.exit = { code: exit.code, signal: exit.signal }
    term.exitedAt = this.now()
    if (term.hidden) {
      // 隐藏终端无人订阅，异常退出只触发退避重试；启动输出随丢弃的条目一起释放。
      const entry = term.prewarmEntry
      term.prewarmEntry = null
      this.dispose(term)
      if (entry && this.prewarmEntries.get(entry.key)?.get(entry.spec) === entry) {
        entry.term = null
        entry.spawning = false
        this.schedulePrewarmRetry(entry)
      }
      return
    }
    const evt: TermExitEvt = { termId: term.id, ...term.exit }
    this.broadcast(term, 'term.exit', evt)
    this.onWorkEnded?.()
    if (this.terminals.get(term.id) !== term) return
    if (term.closing) {
      this.remove(term)
      return
    }
    term.retentionTimer = setTimeout(() => this.remove(term), this.retentionMs)
    term.retentionTimer.unref?.()
  }

  private dispose(term: Terminal): void {
    if (term.flushTimer) clearTimeout(term.flushTimer)
    if (term.retentionTimer) clearTimeout(term.retentionTimer)
    term.flushTimer = null
    term.retentionTimer = null
    term.subscribers.clear()
    term.buffer.clear()
    term.snapshot = null
  }

  private remove(term: Terminal): void {
    this.dispose(term)
    if (this.terminals.get(term.id) === term) this.terminals.delete(term.id)
  }

  private subscribe(term: Terminal, ctx: WorkspaceContext): void {
    term.subscribers.add(ctx)
    if (this.watchedContexts.has(ctx)) return
    this.watchedContexts.add(ctx)
    // 连接断开只取消订阅，终端继续运行等待接回。
    ctx.onClose(() => {
      for (const t of this.terminals.values()) t.subscribers.delete(ctx)
    })
  }

  private broadcast(term: Terminal, name: string, payload: TermDataEvt | TermExitEvt | TermResizedEvt | TermErrorEvt): void {
    for (const ctx of term.subscribers) {
      try {
        ctx.emit(name, payload)
      } catch {
        // 单个连接写失败不影响其他订阅者；连接关闭时会自行清理订阅。
      }
    }
  }

  private require(termId: string): Terminal {
    const term = this.terminals.get(termId)
    if (!term) throw termError('term_not_found', `终端不存在: ${termId}`)
    return term
  }

  private info(term: Terminal): TermInfo {
    return {
      termId: term.id,
      cwd: term.cwd,
      shell: term.shell,
      args: [...term.args],
      pid: term.pid,
      backend: term.backend,
      supportsResize: term.supportsResize,
      alive: term.proc !== null,
      ...(term.exit ? { exit: { ...term.exit } } : {}),
      lastSeq: term.buffer.lastSeq,
      cols: term.cols,
      rows: term.rows,
      startedAt: term.startedAt,
      ...(term.exitedAt !== null ? { exitedAt: term.exitedAt } : {}),
      ...(term.agent ? { agent: { ...term.agent } } : {}),
      ...(term.prewarmed ? { prewarmed: true as const } : {}),
    }
  }

  /** 声明式预热：对该 cwd 算差集，立即结束不再需要的条目，异步补齐缺少的条目。 */
  prewarm(req: PrewarmRequest): TermPrewarmResult {
    if (this.stopped) return { ready: 0, preparing: 0 }
    const key = prewarmPathKey(req.cwd)
    const at = this.now()
    const targets = this.prewarmTargets(req)
    const plan = planDeclarations(this.declarationStates(), {
      key,
      cwd: req.cwd,
      specs: targets.map((target) => target.spec),
      at,
    })
    for (const closed of new Set(plan.closedKeys)) this.closePrewarmCwd(closed)
    // 其他 cwd 的启动计划对象留在原声明里，纯逻辑只负责规格与声明时刻。
    const plansByKey = new Map<string, PrewarmTarget[]>()
    for (const decl of this.prewarmDeclarations.values()) plansByKey.set(decl.key, decl.plans)
    const nextKeys = new Set(plan.declarations.map((decl) => decl.key))
    for (const stored of [...this.prewarmDeclarations.keys()]) {
      if (!nextKeys.has(stored)) this.closePrewarmCwd(stored)
    }
    for (const state of plan.declarations) {
      const previous = this.prewarmDeclarations.get(state.key)
      if (previous?.expireTimer) clearTimeout(previous.expireTimer)
      // 未重新声明的 cwd 只续上剩余寿命，避免计时器与 isExpired 判定不一致。
      const remaining = Math.min(PREWARM_TTL_MS, Math.max(0, PREWARM_TTL_MS - (at - state.declaredAt)))
      const expireTimer = setTimeout(() => this.expirePrewarm(state.key, state.declaredAt), remaining)
      expireTimer.unref?.()
      this.prewarmDeclarations.set(state.key, {
        key: state.key,
        cwd: state.cwd,
        plans: state.key === key ? targets : plansByKey.get(state.key) ?? [],
        declaredAt: state.declaredAt,
        expireTimer,
      })
    }
    // 空集合已清除该 cwd 的声明与全部条目。
    if (!nextKeys.has(key)) return { ready: 0, preparing: 0 }
    const wanted = targets.map((target) => target.spec)
    const existing = [...(this.prewarmEntries.get(key)?.keys() ?? [])]
    const diff = diffSpecs(wanted, existing)
    for (const spec of diff.remove) {
      const entry = this.prewarmEntries.get(key)?.get(spec)
      if (entry) this.dropPrewarmEntry(entry)
    }
    for (const spec of diff.keep) {
      const entry = this.prewarmEntries.get(key)?.get(spec)
      if (!entry) continue
      // 下次声明给失败或在途的条目一次全新机会：退避计数归零并立即重试。
      entry.failures = 0
      if (!entry.term?.proc && !entry.spawning) {
        if (entry.retryTimer) clearTimeout(entry.retryTimer)
        entry.retryTimer = null
        this.startPrewarm(entry)
      }
    }
    for (const target of targets) {
      if (!diff.add.includes(target.spec)) continue
      this.startPrewarm(this.createPrewarmEntry(key, target, req.cwd))
    }
    return this.prewarmCounts(key)
  }

  private prewarmTargets(req: PrewarmRequest): PrewarmTarget[] {
    const launches = new Map(req.agents.map((agent) => [agentSpec(agent), agent]))
    return desiredSpecs(req.shell, req.agents).map((spec) => {
      const agent = launches.get(spec)
      return agent ? { spec, agent } : { spec }
    })
  }

  private declarationStates(): PrewarmDeclarationState[] {
    return [...this.prewarmDeclarations.values()].map((decl) => ({
      key: decl.key,
      cwd: decl.cwd,
      specs: decl.plans.map((plan) => plan.spec),
      declaredAt: decl.declaredAt,
    }))
  }

  private prewarmCounts(key: string): TermPrewarmResult {
    const entries = [...(this.prewarmEntries.get(key)?.values() ?? [])]
    const ready = entries.filter((entry) => !!entry.term?.proc && !entry.spawning).length
    return { ready, preparing: entries.length - ready }
  }

  private createPrewarmEntry(key: string, target: PrewarmTarget, cwd: string): PrewarmEntry {
    let entries = this.prewarmEntries.get(key)
    if (!entries) {
      entries = new Map()
      this.prewarmEntries.set(key, entries)
    }
    const entry: PrewarmEntry = {
      key,
      spec: target.spec,
      cwd: this.prewarmDeclarations.get(key)?.cwd ?? cwd,
      ...(target.agent ? { agent: target.agent } : {}),
      term: null,
      spawning: false,
      failures: 0,
      retryTimer: null,
    }
    entries.set(target.spec, entry)
    return entry
  }

  private startPrewarm(entry: PrewarmEntry): void {
    if (this.stopped || !this.isPrewarmEntryCurrent(entry) || entry.spawning || entry.term?.proc) return
    entry.spawning = true
    // 只用官方公开参数启动 CLI；预热全程不向 PTY 写入任何输入。
    const req: OpenRequest = {
      cwd: this.prewarmDeclarations.get(entry.key)?.cwd ?? entry.cwd,
      args: [],
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      env: {},
      backend: 'auto',
      ...(entry.agent ? { agent: entry.agent } : {}),
    }
    void this.spawn(`pw-${this.randomId()}`, req, entry).then(
      (term) => {
        entry.spawning = false
        if (!this.isPrewarmEntryCurrent(entry)) {
          term.proc?.kill()
          this.dispose(term)
          return
        }
        // spawn 与回调之间若已退出，onExit 已安排退避重试。
        if (term.proc) entry.term = term
      },
      () => {
        entry.spawning = false
        if (this.isPrewarmEntryCurrent(entry)) this.schedulePrewarmRetry(entry)
      },
    )
  }

  private schedulePrewarmRetry(entry: PrewarmEntry): void {
    if (!this.isPrewarmEntryCurrent(entry)) return
    entry.term = null
    entry.failures += 1
    const delay = prewarmRetryDelay(entry.failures)
    if (delay === null) {
      // 退避用尽：移除条目，等下次声明再补齐。
      this.dropPrewarmEntry(entry)
      return
    }
    if (entry.retryTimer) clearTimeout(entry.retryTimer)
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null
      if (this.isPrewarmEntryCurrent(entry)) this.startPrewarm(entry)
    }, delay)
    entry.retryTimer.unref?.()
  }

  private hasValidDeclaration(key: string): boolean {
    const decl = this.prewarmDeclarations.get(key)
    return !!decl && !isExpired(decl.declaredAt, this.now())
  }

  private isPrewarmEntryCurrent(entry: PrewarmEntry): boolean {
    return !this.stopped &&
      this.prewarmEntries.get(entry.key)?.get(entry.spec) === entry &&
      this.hasValidDeclaration(entry.key)
  }

  private dropPrewarmEntry(entry: PrewarmEntry): void {
    if (entry.retryTimer) clearTimeout(entry.retryTimer)
    entry.retryTimer = null
    const entries = this.prewarmEntries.get(entry.key)
    if (entries?.get(entry.spec) === entry) {
      entries.delete(entry.spec)
      if (entries.size === 0) this.prewarmEntries.delete(entry.key)
    }
    const term = entry.term
    entry.term = null
    if (!term) return
    // 断开关联后退出回调不会再安排重试。
    term.prewarmEntry = null
    if (term.proc) {
      term.closing = true
      term.proc.kill()
    }
    this.dispose(term)
  }

  private closePrewarmCwd(key: string): void {
    const decl = this.prewarmDeclarations.get(key)
    if (decl?.expireTimer) clearTimeout(decl.expireTimer)
    this.prewarmDeclarations.delete(key)
    const entries = this.prewarmEntries.get(key)
    if (!entries) return
    this.prewarmEntries.delete(key)
    for (const entry of entries.values()) this.dropPrewarmEntry(entry)
  }

  private expirePrewarm(key: string, declaredAt: number): void {
    if (this.prewarmDeclarations.get(key)?.declaredAt !== declaredAt) return
    this.closePrewarmCwd(key)
  }

  private clearPrewarm(): void {
    for (const decl of this.prewarmDeclarations.values()) {
      if (decl.expireTimer) clearTimeout(decl.expireTimer)
    }
    this.prewarmDeclarations.clear()
    for (const [key, entries] of this.prewarmEntries) {
      for (const entry of entries.values()) {
        if (entry.retryTimer) clearTimeout(entry.retryTimer)
        entry.retryTimer = null
        const term = entry.term
        entry.term = null
        if (!term) continue
        term.prewarmEntry = null
        if (term.proc) {
          term.closing = true
          term.proc.kill()
        }
        this.dispose(term)
      }
      this.prewarmEntries.delete(key)
    }
  }

  /** 领取同 cwd 同规格的存活隐藏终端；任何失败都返回 null，由 open 走正常 spawn。 */
  private claimPrewarmed(req: OpenRequest, ctx: WorkspaceContext): TermInfo | null {
    // 自定义 shell/args/env/backend 改变启动计划；from/fork 是一次性会话，都不领取。
    if (this.stopped || this.activeCount >= this.maxTerminals) return null
    if (req.shell !== undefined || req.args.length > 0 || Object.keys(req.env).length > 0 || req.backend !== 'auto') return null
    const spec = claimSpec(req.agent)
    if (!spec) return null
    try {
      const key = prewarmPathKey(req.cwd)
      const entries = this.prewarmEntries.get(key)
      const entry = entries?.get(spec)
      if (!entries || !entry) return null
      if (entry.spawning) return null
      const term = entry.term
      if (!term?.proc || term.closing) {
        // 条目进程已退出：丢弃失效条目、补位，term.open 回退为正常 spawn。
        this.dropPrewarmEntry(entry)
        if (this.hasValidDeclaration(key)) {
          this.startPrewarm(this.createPrewarmEntry(key, { spec, ...(entry.agent ? { agent: entry.agent } : {}) }, entry.cwd))
        }
        return null
      }
      const resized = term.supportsResize
        ? term.proc.resize(req.cols, req.rows)
        : term.cols === req.cols && term.rows === req.rows
      if (!resized && (req.cols !== term.cols || req.rows !== term.rows)) return null
      const id = req.termId ?? generateTermId(this.randomId)
      if (!req.termId && (this.terminals.has(id) || this.opening.has(id))) return null
      // 原子领取：先移出预热集合，再转成正常终端。
      entries.delete(spec)
      if (entries.size === 0) this.prewarmEntries.delete(key)
      if (entry.retryTimer) {
        clearTimeout(entry.retryTimer)
        entry.retryTimer = null
      }
      term.prewarmEntry = null
      term.hidden = false
      term.id = id
      term.cols = req.cols
      term.rows = req.rows
      // Codex 终端转对话按启动时间匹配会话；领取时刻才是用户可见的启动时间。
      term.startedAt = this.now()
      term.prewarmed = true
      this.terminals.set(id, term)
      // 声明仍有效时立即异步补一个同规格条目。
      if (this.hasValidDeclaration(key)) {
        this.startPrewarm(this.createPrewarmEntry(key, { spec, ...(entry.agent ? { agent: entry.agent } : {}) }, entry.cwd))
      }
      this.subscribe(term, ctx)
      return this.info(term)
    } catch {
      return null
    }
  }
}
