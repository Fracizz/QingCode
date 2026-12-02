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
    ...(validCount(value.failedAt) && value.failedAt > 0 ? { failedAt: value.failedAt } : {}) }
}

function readChange(value: unknown): ThreadAttentionEvent | null {
  if (!isRecord(value) || !isAgentKind(value.agent) || typeof value.threadId !== 'string' || !value.threadId) return null
  const entry = value.entry === null ? null : readEntry(value.entry)
  if (value.entry !== null && (!entry || entry.agent !== value.agent || entry.threadId !== value.threadId)) return null
  return { agent: value.agent, threadId: value.threadId, entry }
}

type Snapshot = Readonly<Record<string, readonly ThreadAttentionEntry[]>>

/** 连接后读快照，实时变化覆盖在途中返回的旧列表上。 */
export function createThreadAttentionCache() {
  let snapshot: Snapshot = {}
  const listeners = new Set<() => void>()
  const requests = new Map<string, ThreadAttentionEvent[]>()
  const publish = (next: Snapshot) => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  const replace = (entries: readonly ThreadAttentionEntry[], event: ThreadAttentionEvent): ThreadAttentionEntry[] => {
    const next = entries.filter((entry) => entry.agent !== event.agent || entry.threadId !== event.threadId)
    if (event.entry) next.push(event.entry)
    return next
  }
  return {
    getSnapshot: () => snapshot,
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
      publish({ ...snapshot, [scope]: replace(snapshot[scope] ?? [], change) })
    },
    disconnect(scope: string): void {
      requests.delete(scope)
      if (!Object.hasOwn(snapshot, scope)) return
      const { [scope]: _removed, ...rest } = snapshot
      publish(rest)
    },
  }
}

export function attentionStatus(entry: ThreadAttentionEntry | undefined, fallback: SessionStatus): SessionStatus {
  if (entry?.approvals || fallback === 'pending') return 'pending'
  if (entry?.questions) return 'input'
  return entry?.failed && (fallback === 'idle' || fallback === 'unread') ? 'failed' : fallback
}
