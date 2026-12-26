import type { AgentKind, ScheduleRuntime } from '@qn/protocol'
import { isRateLimited, limitReset, sameScheduleRuntime } from './runner'
import type { ScheduleService } from './service'

type Json = Record<string, unknown>
type LimitedAgent = 'codex' | 'claude'
const fields = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}

type Turn = { id: string; startedAt: number; runtime: ScheduleRuntime; rejection?: number | null }
const RECENT_REJECTION = 5000

/** 限额须关联到实际失败的轮次，账号快照本身不授予继续权限。 */
export class LimitEvents {
  private readonly turns: Record<LimitedAgent, Map<string, Turn>> = { codex: new Map(), claude: new Map() }
  private readonly seen: Record<LimitedAgent, Set<string>> = { codex: new Set(), claude: new Set() }
  private readonly temporary: Record<LimitedAgent, Set<string>> = { codex: new Set(), claude: new Set() }
  private codexQuota?: { at: number; resetsAt: number | null; runtime: ScheduleRuntime }
  private readonly awaitingCodexQuota = new Map<string, { turn: Turn; at: number }>()

  constructor(private readonly schedule: Pick<ScheduleService, 'recordLimit' | 'cancelConversation' | 'observeCodexLimit'>,
    private readonly now = Date.now) {}

  clear(agent: AgentKind): void {
    if (agent === 'pi') return
    this.turns[agent].clear()
    this.seen[agent].clear()
    this.temporary[agent].clear()
    if (agent === 'codex') {
      this.codexQuota = undefined
      this.awaitingCodexQuota.clear()
    }
  }

  interrupt(agent: AgentKind, threadId: string): void {
    if (agent !== 'pi') this.turns[agent].delete(threadId)
    if (agent === 'codex') this.awaitingCodexQuota.delete(threadId)
  }

  rejected(agent: LimitedAgent, threadId: string, turnId: string, snapshot: Json): void {
    const turn = this.turns[agent].get(threadId)
    if (turn?.id === turnId) turn.rejection = limitReset(snapshot, this.now())
  }

  receive(agent: AgentKind, msg: Json, runtime: ScheduleRuntime): void {
    if (agent === 'pi') return
    const params = fields(msg.params)
    if (msg.method === 'thread/started') {
      const thread = fields(params.thread)
      if (thread.ephemeral === true && typeof thread.id === 'string') {
        const temporary = this.temporary[agent]
        if (temporary.size >= 4096) temporary.delete(temporary.values().next().value!)
        temporary.add(thread.id)
      }
      return
    }
    if (agent === 'codex' && msg.method === 'account/rateLimits/updated') {
      const snapshot = fields(params.rateLimits)
      const at = this.now()
      const resetsAt = limitReset(snapshot, at)
      this.codexQuota = { at, resetsAt, runtime }
      const exhausted = [fields(snapshot.primary), fields(snapshot.secondary)].some(({ usedPercent }) =>
        typeof usedPercent === 'number' && usedPercent >= 100)
      if (resetsAt !== null || exhausted || snapshot.rateLimitReachedType || snapshot.spendControlReached === true) {
        this.schedule.observeCodexLimit(resetsAt, runtime)
        // error 和 turn/completed 之间也可能出现更新后的窗口。
        for (const turn of this.turns.codex.values()) {
          if (turn.rejection !== undefined && sameScheduleRuntime('codex', turn.runtime, runtime) &&
            (turn.rejection === null || resetsAt === null || resetsAt > turn.rejection)) turn.rejection = resetsAt
        }
      }
      for (const [threadId, rejected] of this.awaitingCodexQuota) {
        if (at - rejected.at > RECENT_REJECTION) this.awaitingCodexQuota.delete(threadId)
        else if (resetsAt !== null && sameScheduleRuntime('codex', rejected.turn.runtime, runtime)) {
          this.schedule.recordLimit(agent, threadId, rejected.turn.id, resetsAt, rejected.turn.runtime)
          this.awaitingCodexQuota.delete(threadId)
        }
      }
      return
    }
    const { threadId } = params
    if (typeof threadId !== 'string' || this.temporary[agent].has(threadId)) return
    const turns = this.turns[agent]
    if (msg.method === 'thread/archived' || msg.method === 'thread/deleted') {
      this.interrupt(agent, threadId)
      this.schedule.cancelConversation(agent, threadId)
      return
    }
    const turn = fields(params.turn)
    if (msg.method === 'turn/started' && typeof turn.id === 'string') {
      const key = JSON.stringify([threadId, turn.id])
      const seen = this.seen[agent]
      if (seen.has(key)) return
      if (seen.size >= 4096) seen.delete(seen.values().next().value!)
      seen.add(key)
      if (agent === 'codex') this.awaitingCodexQuota.delete(threadId)
      this.schedule.cancelConversation(agent, threadId)
      turns.set(threadId, { id: turn.id, startedAt: this.now(), runtime })
      return
    }
    const active = turns.get(threadId)
    if (!active) return
    if (msg.method === 'error' && params.turnId === active.id && params.willRetry === false && isRateLimited(params.error)) {
      active.rejection = this.resetAfterStart(agent, active)
    }
    if ((msg.method === 'turn/completed' || msg.method === 'turn/aborted') && (turn.id ?? params.turnId) === active.id) {
      turns.delete(threadId)
      const rejected = active.rejection !== undefined
      if ((turn.status !== 'failed' && !(rejected && turn.status === 'interrupted')) || (!isRateLimited(turn.error) && !rejected)) return
      const resetsAt = active.rejection ?? this.resetAfterStart(agent, active)
      this.schedule.recordLimit(agent, threadId, active.id, resetsAt, active.runtime)
      if (agent === 'codex' && resetsAt === null) {
        if (this.awaitingCodexQuota.size >= 100) this.awaitingCodexQuota.delete(this.awaitingCodexQuota.keys().next().value!)
        this.awaitingCodexQuota.set(threadId, { turn: active, at: this.now() })
      }
    }
  }

  private resetAfterStart(agent: LimitedAgent, turn: Turn): number | null {
    return agent === 'codex' && this.codexQuota && this.codexQuota.at >= turn.startedAt &&
      sameScheduleRuntime('codex', turn.runtime, this.codexQuota.runtime)
      ? this.codexQuota.resetsAt : null
  }
}
