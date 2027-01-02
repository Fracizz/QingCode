import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  AGENT_TOOL_GUIDE_END, AGENT_TOOL_GUIDE_START, COLLABORATION_AGENTS, isCollaborationAgent,
  type AgentKind, type CollaborationAgent, type CollaborationChild, type CollaborationReadResult, type CollaborationState,
  type ScheduleRun, type ScheduleRuntime,
} from '@qn/protocol'
import type { AgentHost } from '../agentHost'
import { asRecord, type Json } from '../agentV2'
import { ScheduleRunner } from '../schedule/runner'
import { parseRuntime, projectPath, resolveProject } from '../schedule/service'
import { normalizePathForCompare } from '../workspace/paths'
import { WorkspaceError } from '../workspace/registry'

// Lets an Agent start other chats from a chat where the user turned this on (T84).
// Started chats run at the ask-for-approval level, and only the user answers approvals.

/** Limits the whole target, which also keeps every parent at or below it. */
const SLOTS = 3
/** -1 belongs to scheduled tasks. */
const FIRST_CLIENT = -2
const KEPT_CHILDREN = 20
const KEPT_PARENTS = 200
const PROMPT_LIMIT = 100_000
const RESULT_LIMIT = 32_000
const MAX_WAIT_SECONDS = 600

type Child = CollaborationChild & { result?: string; truncated?: true; reason?: string }
type Parent = {
  agent: CollaborationAgent
  threadId: string
  cwd: string
  /** Proves that a `qn chat` command comes from this chat. Missing while the switch is off. */
  grant?: string
  runtimes: Partial<Record<CollaborationAgent, ScheduleRuntime>>
  children: Child[]
}

const isActive = ({ status }: Pick<Child, 'status'>): boolean => status === 'starting' || status === 'running' || status === 'waiting'
const isText = (value: unknown, limit: number): value is string => typeof value === 'string' && !!value.trim() && value.length <= limit

const STATUS: Record<ScheduleRun['status'], Child['status']> = {
  running: 'running', waiting: 'waiting', succeeded: 'completed', failed: 'failed', skipped: 'failed', missed: 'failed',
  interrupted: 'interrupted', rateLimited: 'rateLimited',
}

const publicChild = ({ id, agent, threadId, title, status, at }: Child): CollaborationChild =>
  ({ id, agent, ...(threadId ? { threadId } : {}), title, status, at })

function parseParent(value: unknown): Parent | undefined {
  const raw = asRecord(value)
  if (!raw || !isCollaborationAgent(raw.agent) || !isText(raw.threadId, 1024) || !isText(raw.cwd, 4096)) return
  const children = (Array.isArray(raw.children) ? raw.children : []).flatMap((item): Child[] => {
    const child = asRecord(item)
    if (!child || !isText(child.id, 64) || !isCollaborationAgent(child.agent) || typeof child.title !== 'string' ||
      typeof child.at !== 'number' || typeof child.status !== 'string') return []
    // Nothing survives the process that ran it.
    const status = Object.values(STATUS).find((known) => known === child.status && !isActive({ status: known })) ?? 'interrupted'
    return [{ id: child.id, agent: child.agent, title: child.title, at: child.at, status,
      ...(typeof child.threadId === 'string' ? { threadId: child.threadId } : {}),
      ...(typeof child.result === 'string' ? { result: child.result } : {}),
      ...(child.truncated === true ? { truncated: true as const } : {}),
      ...(typeof child.reason === 'string' ? { reason: child.reason } : {}) }]
  })
  const runtimes: Parent['runtimes'] = {}
  try {
    for (const agent of COLLABORATION_AGENTS) {
      const runtime = asRecord(raw.runtimes)?.[agent]
      if (runtime) runtimes[agent] = parseRuntime(agent, runtime)
    }
  } catch { return }
  return { agent: raw.agent, threadId: raw.threadId, cwd: raw.cwd, runtimes, children,
    ...(isText(raw.grant, 128) ? { grant: raw.grant } : {}) }
}

export class CollaborationService {
  readonly runners: readonly ScheduleRunner[]
  private readonly file: string
  private parents: Parent[] = []
  private readonly waiters = new Set<() => void>()

  constructor(stateDir: string, hosts: Record<AgentKind, AgentHost>, private readonly options: {
    changed: (chat: { agent: AgentKind; threadId: string }) => void
    /** Whether the chat is in the middle of a turn. */
    working: (agent: AgentKind, threadId: string) => boolean
    /** Why this Agent cannot be used right now. */
    unavailable: (agent: AgentKind) => string | undefined
    workEnded: () => void
    warn: () => void
  }) {
    this.file = path.join(stateDir, 'collaboration.json')
    this.runners = Array.from({ length: SLOTS }, (_, index) =>
      new ScheduleRunner(hosts, options.workEnded, undefined, FIRST_CLIENT - index))
    try {
      const saved: unknown = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (Array.isArray(saved)) this.parents = saved.map(parseParent).filter((item) => item !== undefined)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') options.warn()
    }
  }

  runnerFor(clientId: number): ScheduleRunner | undefined {
    return this.runners[FIRST_CLIENT - clientId]
  }

  get(agent: AgentKind, threadId: unknown): CollaborationState {
    const own = this.parents.find((item) => item.agent === agent && item.threadId === threadId)
    const starter = this.starterOf(agent, threadId)
    return { enabled: !!own?.grant, children: (own?.children ?? []).map(publicChild),
      ...(starter ? { parent: { agent: starter.agent, threadId: starter.threadId } } : {}) }
  }

  set(agent: AgentKind, params: Json): CollaborationState {
    const { threadId } = params
    if (!isCollaborationAgent(agent) || !isText(threadId, 1024) || typeof params.enabled !== 'boolean') {
      throw new WorkspaceError('params', '这个对话不支持发起其他对话')
    }
    const existing = this.parents.find((item) => item.agent === agent && item.threadId === threadId)
    if (!params.enabled) {
      if (existing) this.disable(existing)
      return this.get(agent, threadId)
    }
    if (this.starterOf(agent, threadId)) throw new WorkspaceError('params', '由其他对话发起的对话不能再发起新对话')
    const cwd = resolveProject(projectPath(params.cwd))
    const runtimes: Parent['runtimes'] = {}
    for (const kind of COLLABORATION_AGENTS) {
      const runtime = asRecord(params.runtimes)?.[kind]
      if (runtime) runtimes[kind] = parseRuntime(kind, runtime)
    }
    if (!Object.keys(runtimes).length) throw new WorkspaceError('params', '没有可用来发起对话的 Agent')
    const parent: Parent = { agent, threadId, cwd, runtimes, children: existing?.children ?? [],
      grant: existing?.grant ?? randomBytes(18).toString('base64url') }
    const others = this.parents.filter((item) => item !== existing)
    // Forget the oldest chats that are switched off. Chats that are still enabled always stay.
    const excess = others.length + 1 - KEPT_PARENTS
    const dropped = new Set(others.filter((item) => !item.grant).slice(0, Math.max(0, excess)))
    this.parents = [...others.filter((item) => !dropped.has(item)), parent]
    this.save(true)
    this.options.changed(parent)
    return this.get(agent, threadId)
  }

  /** Added to the user's message, so the Agent learns about the commands only where the user allowed them. */
  withGuide(agent: AgentKind, msg: Json): Json {
    const params = asRecord(msg.params)
    if (msg.method !== 'turn/start' || !params || !Array.isArray(params.input)) return msg
    const parent = this.parents.find((item) => item.grant && item.agent === agent && item.threadId === params.threadId)
    if (!parent || params.input.some((item) => asRecord(item)?.type === 'skill')) return msg
    const index = params.input.findIndex((item) => asRecord(item)?.type === 'text')
    const part = asRecord(params.input[index])
    if (typeof part?.text !== 'string' || !part.text.trim() || part.text.trimStart().startsWith('/')) return msg
    const agents = COLLABORATION_AGENTS.filter((kind) => parent.runtimes[kind]).join('|')
    const guide = [
      AGENT_TOOL_GUIDE_START,
      'The user lets this chat start separate QingCode chats on this machine. Use this only when the user asks for another agent, a second opinion or a hand-off. Every chat uses the user\'s quota.',
      `qn chat start --grant ${parent.grant} --agent ${agents} "<task with all needed context>"`,
      `qn chat read <id> --grant ${parent.grant} --wait 90`,
      `qn chat list --grant ${parent.grant}`,
      'A new chat works in the same project, cannot see this conversation and asks the user before it changes anything. Run $QN_CLI if qn is not in PATH. If shell approval is required, use the normal approval flow.',
      AGENT_TOOL_GUIDE_END,
    ].join('\n')
    // Same text part, because translation handles a message with a single part only.
    const input = params.input.map((item, at) => at === index ? { ...part, text: `${part.text as string}\n${guide}` } : item)
    return { ...msg, params: { ...params, input } }
  }

  async start(params: Json): Promise<CollaborationReadResult> {
    const parent = this.authorize(params.grant)
    const { agent, prompt } = params
    if (!isCollaborationAgent(agent)) throw new WorkspaceError('params', `--agent must be one of: ${COLLABORATION_AGENTS.join(', ')}`)
    if (!isText(prompt, PROMPT_LIMIT)) throw new WorkspaceError('params', `The task must have 1 to ${PROMPT_LIMIT} characters`)
    const runtime = parent.runtimes[agent]
    if (!runtime) throw new WorkspaceError('params', `The user has not made ${agent} available for this`)
    // A command left behind by a finished or stopped turn must not start anything.
    if (!this.options.working(parent.agent, parent.threadId)) throw new WorkspaceError('conflict', 'This chat is not running a turn')
    const reason = this.options.unavailable(agent)
    if (reason) throw new WorkspaceError('conflict', reason)
    const runner = this.runners.find((item) => !item.busy)
    if (!runner) throw new WorkspaceError('conflict', `${SLOTS} started chats are already running. Wait for one to finish`)
    const cwd = resolveProject(parent.cwd)
    const child: Child = { id: randomUUID().slice(0, 8), agent, status: 'starting', at: Date.now(),
      title: prompt.trim().split('\n', 1)[0]!.slice(0, 80) }
    parent.children = [...parent.children, child]
    const spare = parent.children.length - KEPT_CHILDREN
    if (spare > 0) {
      const old = new Set(parent.children.filter((item) => !isActive(item)).slice(0, spare))
      parent.children = parent.children.filter((item) => !old.has(item))
    }
    // Recorded before anything is sent. A chat that cannot be recorded is not started.
    try { this.save(true) } catch (error) {
      parent.children = parent.children.filter((item) => item !== child)
      throw error
    }
    runner.start({
      taskId: child.id, agent, cwd, prompt, runtime, access: 'default',
      ...(agent === 'claude' ? { claudeSdk: true as const } : {}),
      update: ({ status, reason: why, threadId }) => {
        this.update(parent, child, { status: STATUS[status], ...(why ? { reason: why } : {}), ...(threadId ? { threadId } : {}) })
        return true
      },
    })
    this.options.changed(parent)
    await this.until(() => child.status !== 'starting', MAX_WAIT_SECONDS * 1000)
    return this.view(child)
  }

  async read(params: Json): Promise<CollaborationReadResult> {
    const child = this.authorize(params.grant).children.find(({ id }) => id === params.id)
    if (!child) throw new WorkspaceError('not_found', 'This chat did not start a chat with that id')
    const wait = typeof params.wait === 'number' && params.wait > 0 ? Math.min(params.wait, MAX_WAIT_SECONDS) : 0
    if (wait) await this.until(() => !isActive(child), wait * 1000)
    return this.view(child)
  }

  list(params: Json): { chats: CollaborationChild[] } {
    return { chats: this.authorize(params.grant).children.map(publicChild) }
  }

  /** Keeps results current, also after the user continues a started chat by hand. */
  observe(agent: AgentKind, msg: Json): void {
    const params = asRecord(msg.params)
    const threadId = params?.threadId
    if (typeof threadId !== 'string') return
    if (msg.method === 'thread/archived' || msg.method === 'thread/deleted') {
      const own = this.parents.find((item) => item.agent === agent && item.threadId === threadId)
      if (own) this.disable(own, msg.method === 'thread/deleted')
      return
    }
    if (msg.method !== 'item/completed' && msg.method !== 'turn/started' && msg.method !== 'turn/completed') return
    const parent = this.starterOf(agent, threadId)
    const child = parent?.children.find((item) => item.agent === agent && item.threadId === threadId)
    if (!parent || !child) return
    if (msg.method === 'item/completed') {
      const item = asRecord(params?.item)
      if (item?.type !== 'agentMessage' || typeof item.text !== 'string' || !item.text.trim()) return
      child.result = item.text.slice(0, RESULT_LIMIT)
      child.truncated = item.text.length > RESULT_LIMIT ? true : undefined
    } else if (msg.method === 'turn/started') {
      if (!isActive(child)) this.update(parent, child, { status: 'running', reason: undefined })
    } else if (isActive(child)) {
      const status = asRecord(params?.turn)?.status
      this.update(parent, child, { status: status === 'completed' ? 'completed' : status === 'interrupted' ? 'interrupted' : 'failed' })
    }
  }

  /** The Agent process ended. Runners report their own chats, this covers the ones the user continued. */
  exited(agent: AgentKind, threads?: ReadonlySet<string>): void {
    for (const parent of this.parents) {
      for (const child of parent.children) {
        if (child.agent === agent && child.threadId && isActive(child) && (!threads || threads.has(child.threadId))) {
          this.update(parent, child, { status: 'interrupted', reason: 'agentExited' })
        }
      }
    }
  }

  /** The user stopped the chat, so the work it handed out stops as well. */
  stopChildren(agent: AgentKind, threadId: string): void {
    const parent = this.parents.find((item) => item.agent === agent && item.threadId === threadId)
    if (parent) this.stopRunning(parent)
  }

  disableProject(rawCwd: unknown): void {
    if (typeof rawCwd !== 'string') return
    const keys = new Set([rawCwd])
    try { keys.add(resolveProject(projectPath(rawCwd))) } catch { /* A removed directory still matches by its saved path. */ }
    const targets = new Set([...keys].map((key) => normalizePathForCompare(key)))
    for (const parent of [...this.parents]) if (targets.has(normalizePathForCompare(parent.cwd))) this.disable(parent)
  }

  stop(): void {
    for (const runner of this.runners) runner.stop()
  }

  private authorize(grant: unknown): Parent {
    const parent = isText(grant, 128) ? this.parents.find((item) => item.grant === grant) : undefined
    if (!parent) throw new WorkspaceError('permission', 'The user has not allowed this chat to start other chats, or has turned it off')
    return parent
  }

  private starterOf(agent: AgentKind, threadId: unknown): Parent | undefined {
    return typeof threadId !== 'string' ? undefined
      : this.parents.find((item) => item.children.some((child) => child.agent === agent && child.threadId === threadId))
  }

  private view(child: Child): CollaborationReadResult {
    return { ...publicChild(child), ...(child.reason ? { reason: child.reason } : {}),
      // An earlier turn's answer would look like the result of the current one.
      ...(child.result && !isActive(child) ? { result: child.result, ...(child.truncated ? { truncated: true } : {}) } : {}) }
  }

  private disable(parent: Parent, remove = false): void {
    if (remove) this.parents = this.parents.filter((item) => item !== parent)
    else if (!parent.grant) return
    delete parent.grant
    this.stopRunning(parent)
    this.save()
    this.options.changed(parent)
  }

  private stopRunning(parent: Parent): void {
    const ids = new Set(parent.children.filter(isActive).map(({ id }) => id))
    if (ids.size) for (const runner of this.runners) runner.stop(ids)
  }

  private update(parent: Parent, child: Child, patch: Partial<Child>): void {
    const before = child.status
    const thread = child.threadId
    Object.assign(child, patch)
    if (child.status === before && child.threadId === thread) return
    this.save()
    for (const wake of [...this.waiters]) wake()
    this.options.changed(parent)
  }

  private until(done: () => boolean, ms: number): Promise<void> {
    if (done()) return Promise.resolve()
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer)
        this.waiters.delete(check)
        resolve()
      }
      const check = () => { if (done()) finish() }
      const timer = setTimeout(finish, ms)
      timer.unref()
      this.waiters.add(check)
    })
  }

  private save(required = false): void {
    const tmp = `${this.file}.${process.pid}.tmp`
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.parents), { mode: 0o600 })
      fs.renameSync(tmp, this.file)
    } catch {
      this.options.warn()
      if (required) throw new WorkspaceError('internal', '无法保存对话协作设置')
    }
  }
}
