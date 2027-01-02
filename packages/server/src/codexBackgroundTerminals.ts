import type { BackgroundTask, BackgroundTaskSnapshot } from '@qn/protocol'
import { AgentHostError } from './agentHost'
import { asRecord } from './agentV2'

const POLL_INTERVAL_MS = 5_000
const REQUEST_TIMEOUT_MS = 5_000

export type BackgroundTerminalMethod = 'thread/backgroundTerminals/list' | 'thread/backgroundTerminals/terminate'
type TerminalSession = {
  tasks: BackgroundTask[]
  inTurn: boolean
  timer?: NodeJS.Timeout
  listing?: Promise<BackgroundTask[]>
}

/** 官方实验接口只提供列表，运行中的轮次和终端由 daemon 统一补读。 */
export class CodexBackgroundTerminals {
  private readonly sessions = new Map<string, TerminalSession>()
  unsupported = false

  constructor(
    private readonly request: (method: BackgroundTerminalMethod, params: Record<string, unknown>, timeout: number) => Promise<unknown>,
    private readonly notify: (msg: Record<string, unknown>) => void,
  ) {}

  get count(): number {
    let count = 0
    for (const { tasks } of this.sessions.values()) count += tasks.length
    return count
  }

  snapshot(): BackgroundTaskSnapshot {
    const threads = [...this.sessions].flatMap(([threadId, { tasks }]) => tasks.length ? [{ threadId, tasks }] : [])
    return { method: 'qingcode/backgroundTasks/snapshot', params: { threads } }
  }

  turnChanged(threadId: string, inTurn: boolean): void {
    const session = this.getSession(threadId)
    session.inTurn = inTurn
    // 完成通知可能与已有查询交错，已有查询完成后再读取轮次结束时的状态。
    const before = session.listing
    if (!inTurn && before) {
      void before.catch(() => {}).then(() => {
        if (this.sessions.get(threadId) === session) return this.refresh(threadId, session)
      }).catch(() => {})
    } else {
      void this.refresh(threadId, session).catch(() => {})
    }
  }

  list(threadId: string): Promise<BackgroundTask[]> {
    return this.refresh(threadId, this.getSession(threadId))
  }

  async stop(threadId: string, processId: string): Promise<void> {
    const session = this.getSession(threadId)
    const result = asRecord(await this.request('thread/backgroundTerminals/terminate', { threadId, processId }, REQUEST_TIMEOUT_MS))
    if (this.sessions.get(threadId) !== session) return
    if (session.listing) await session.listing.catch(() => {})
    if (this.sessions.get(threadId) !== session) return
    if (result?.terminated === true) {
      this.setTasks(threadId, session, session.tasks.filter(({ id }) => id !== processId))
    } else if ((await this.refresh(threadId, session)).some(({ id }) => id === processId)) {
      // 未终止且仍在列表中才算失败，任务已自行结束时照常返回。
      throw new Error('Background terminal is still running')
    }
    void this.refresh(threadId, session).catch(() => {})
  }

  remove(threadId: string): void {
    const session = this.sessions.get(threadId)
    if (!session) return
    clearTimeout(session.timer)
    this.sessions.delete(threadId)
    this.setTasks(threadId, session, [])
  }

  clear(): void {
    for (const session of this.sessions.values()) clearTimeout(session.timer)
    this.sessions.clear()
    this.unsupported = false
  }

  private getSession(threadId: string): TerminalSession {
    let session = this.sessions.get(threadId)
    if (!session) {
      session = { tasks: [], inTurn: false }
      this.sessions.set(threadId, session)
    }
    return session
  }

  private refresh(threadId: string, session: TerminalSession): Promise<BackgroundTask[]> {
    if (session.listing) return session.listing
    clearTimeout(session.timer)
    session.listing = this.read(threadId).then((found) => {
      if (this.sessions.get(threadId) !== session) return []
      // 官方列表不含开始时间，记录首次看到的时刻。
      const tasks = found.map((task) => ({ ...task, startedAt: session.tasks.find(({ id, itemId }) =>
        id === task.id && itemId === task.itemId)?.startedAt ?? Date.now() }))
      this.setTasks(threadId, session, tasks)
      return tasks
    }).catch((error: unknown) => {
      if (this.sessions.get(threadId) === session && error instanceof AgentHostError && error.code === 'agent_method_unsupported') {
        this.unsupported = true
        for (const id of this.sessions.keys()) this.remove(id)
      }
      throw error
    }).finally(() => {
      session.listing = undefined
      if (this.sessions.get(threadId) !== session) return
      if (session.inTurn || session.tasks.length) {
        session.timer = setTimeout(() => void this.refresh(threadId, session).catch(() => {}), POLL_INTERVAL_MS).unref()
      }
    })
    return session.listing
  }

  private async read(threadId: string): Promise<BackgroundTask[]> {
    const tasks = new Map<string, BackgroundTask>()
    const cursors = new Set<string>()
    let cursor: string | undefined
    do {
      const params = { threadId, limit: 100, ...(cursor ? { cursor } : {}) }
      const result = asRecord(await this.request('thread/backgroundTerminals/list', params, REQUEST_TIMEOUT_MS))
      if (!Array.isArray(result?.data)) throw new Error('Invalid background terminals response')
      for (const entry of result.data) {
        const terminal = asRecord(entry)
        const id = terminal?.processId
        if (typeof id !== 'string' || !id || typeof terminal.command !== 'string') continue
        const itemId = typeof terminal.itemId === 'string' && terminal.itemId ? terminal.itemId : undefined
        tasks.set(id, { id, type: 'local_bash', description: terminal.command, ...(itemId ? { itemId } : {}) })
      }
      const next = result.nextCursor
      if (typeof next !== 'string' || !next) break
      if (cursors.has(next)) throw new Error('Invalid background terminals cursor')
      cursors.add(next)
      cursor = next
    } while (cursor)
    return [...tasks.values()]
  }

  private setTasks(threadId: string, session: TerminalSession, tasks: BackgroundTask[]): void {
    if (session.tasks.length === tasks.length && tasks.every((task, index) =>
      task.id === session.tasks[index]?.id && task.itemId === session.tasks[index]?.itemId &&
      task.description === session.tasks[index]?.description)) return
    session.tasks = tasks
    this.notify({ method: 'qingcode/backgroundTasks/updated', params: { threadId, tasks } })
  }
}
