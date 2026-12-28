import { isAgentKind, type ThreadAttentionEntry, type ThreadAttentionEvent } from '../../protocol/src/messages'
import type { SessionStatus } from './threadStatus'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const validCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function readEntry(value: unknown): ThreadAttentionEntry | null {
  if (!isRecord(value) || !isAgentKind(value.agent) || typeof value.threadId !== 'string' || !value.threadId ||
    typeof value.at !== 'number' || !Number.isFinite(value.at) ||
    !validCount(value.approvals) || !validCount(value.questions) || typeof value.failed !== 'boolean') return null
  return { agent: value.agent, threadId: value.threadId, at: value.at,
    approvals: value.approvals, questions: value.questions, failed: value.failed,
    ...(validCount(value.failedAt) && value.failedAt > 0 ? { failedAt: value.failedAt } : {}),
    ...(value.interrupted === true ? { interrupted: true } : {}) }
}

function readChange(value: unknown): ThreadAttentionEvent | null {
  if (!isRecord(value) || !isAgentKind(value.agent) || typeof value.threadId !== 'string' || !value.threadId) return null
  const entry = value.entry === null ? null : readEntry(value.entry)
  if (value.entry !== null && (!entry || entry.agent !== value.agent || entry.threadId !== value.threadId)) return null
  return { agent: value.agent, threadId: value.threadId, entry, dismissed: readIds(value.dismissed) }
}

const readIds = (value: unknown): string[] => Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []

type Snapshot = Readonly<Record<string, readonly ThreadAttentionEntry[]>>
type Dismissed = Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>
const NONE: readonly string[] = []
const threadOf = ({ agent, threadId }: Pick<ThreadAttentionEvent, 'agent' | 'threadId'>) => JSON.stringify([agent, threadId])

/** 连接后读快照，实时变化覆盖在途中返回的旧列表上。 */
export function createThreadAttentionCache() {
  let snapshot: Snapshot = {}
  let dismissed: Dismissed = {}
  const listeners = new Set<() => void>()
  const requests = new Map<string, ThreadAttentionEvent[]>()
  const received = new Set<string>()
  const publish = (next: Snapshot) => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  const replace = (entries: readonly ThreadAttentionEntry[], event: ThreadAttentionEvent): ThreadAttentionEntry[] => {
    const next = entries.filter((entry) => entry.agent !== event.agent || entry.threadId !== event.threadId)
    if (event.entry) next.push(event.entry)
    return next
  }
  // 目标每次给出该对话的完整列表。旧版目标不带此字段。
  const noteDismissed = (threads: Readonly<Record<string, readonly string[]>>, event: ThreadAttentionEvent) =>
    event.dismissed?.length ? { ...threads, [threadOf(event)]: event.dismissed } : threads
  return {
    getSnapshot: () => snapshot,
    /** 列表返回前的增量只能证明对应对话的状态，不能据此撤下其他对话的通知。 */
    hasSnapshot: (scope: string) => received.has(scope),
    /** 用户在任一端关闭、不再作答的异步题。 */
    dismissedQuestions: (scope: string, address: Pick<ThreadAttentionEvent, 'agent' | 'threadId'>): readonly string[] =>
      dismissed[scope]?.[threadOf(address)] ?? NONE,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async refresh(scope: string, read: () => Promise<unknown>): Promise<void> {
      if (requests.has(scope)) return
      const changes: ThreadAttentionEvent[] = []
      requests.set(scope, changes)
      try {
        const result = await read()
        if (requests.get(scope) !== changes || !isRecord(result) || !Array.isArray(result.threads)) return
        const entries: ThreadAttentionEntry[] = result.threads.flatMap((item: unknown) => readEntry(item) ?? [])
        const closed = (Array.isArray(result.dismissed) ? result.dismissed : []).flatMap((item: unknown) =>
          readChange(isRecord(item) ? { ...item, entry: null } : null) ?? [])
        dismissed = { ...dismissed, [scope]: [...closed, ...changes].reduce(noteDismissed, {}) }
        received.add(scope)
        publish({ ...snapshot, [scope]: changes.reduce(replace, entries) })
      } catch {
        // 老版本或断开时仍使用会话已有状态。
      } finally {
        if (requests.get(scope) === changes) requests.delete(scope)
      }
    },
    observe(scope: string, value: unknown): void {
      const change = readChange(value)
      if (!change) return
      requests.get(scope)?.push(change)
      dismissed = { ...dismissed, [scope]: noteDismissed(dismissed[scope] ?? {}, change) }
      publish({ ...snapshot, [scope]: replace(snapshot[scope] ?? [], change) })
    },
    /** 目标已确认关闭。事件流可能晚于请求应答，先在本端生效。 */
    dismiss(scope: string, address: Pick<ThreadAttentionEvent, 'agent' | 'threadId'>, ids: readonly string[]): void {
      const key = threadOf(address)
      const threads = dismissed[scope] ?? {}
      dismissed = { ...dismissed, [scope]: { ...threads, [key]: [...new Set([...threads[key] ?? [], ...ids])] } }
      publish(snapshot)
    },
    disconnect(scope: string): void {
      requests.delete(scope)
      received.delete(scope)
      // 已关闭的题留到重连后由新列表替换，断线期间不重新弹出。
      if (!Object.hasOwn(snapshot, scope)) return
      const { [scope]: _removed, ...rest } = snapshot
      publish(rest)
    },
  }
}

export function attentionStatus(entry: ThreadAttentionEntry | undefined, fallback: SessionStatus): SessionStatus {
  if (entry?.approvals || fallback === 'pending') return 'pending'
  if (entry?.questions) return 'input'
  if (!entry?.failed || (fallback !== 'idle' && fallback !== 'unread')) return fallback
  return entry.interrupted ? 'interrupted' : 'failed'
}
