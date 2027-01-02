import { isActiveThread } from '@qn/codex-client'
import type { ThreadSummary } from './threads'
import { threadKey } from './threads'

/**
 * 会话的本地偏好（只存在本机，不回写 agent）：
 * - pinned：置顶，值为置顶时间，越晚置顶越靠前
 * - unread：手动标记为未读，打开会话即清除
 * - names：agent 不支持 thread/name/set 时（如 Claude）的本地重命名
 * - hidden：只在本机的归档（旧版 Claude/pi，或目标机找不到历史的 Codex 对话）；加载列表时补写到目标机后清除
 * - restoredAt：恢复后重新计算自动归档的等待时间
 * - revisionTurns：修订分支中开始新对话的轮次 ID
 * - orderByProject：按项目记录拖动后的顺序
 * - forkedFrom：本机创建的分支对应的来源会话 ID；Claude、pi 的列表不带分支来源，靠它在侧栏标记分支
 * - sideBranches：主聊 → 名下侧聊的会话 ID（同一 Agent），按创建顺序排列，重启后据此接回
 * - closedSides：已关闭的侧聊，不占标签，可从侧聊面板重新打开
 * - terminal：在本机 Agent 终端里运行过的会话；CLI 关闭后侧栏仍以灰色终端图标标记
 * 键统一用 threadKey(agent, id)，并按目标隔离，避免不同主机的同 id 会话互相影响。
 */
export type ThreadPrefs = {
  pinned: Record<string, number>
  unread: Record<string, true>
  names: Record<string, string>
  hidden: Record<string, true>
  restoredAt: Record<string, number>
  revisionTurns: Record<string, string>
  orderByProject?: Record<string, string[]>
  forkedFrom?: Record<string, string>
  sideBranches?: Record<string, string[]>
  closedSides?: Record<string, true>
  terminal?: Record<string, true>
}

export const emptyThreadPrefs = (): ThreadPrefs => ({ pinned: {}, unread: {}, names: {}, hidden: {}, restoredAt: {}, revisionTurns: {} })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function pick<T>(value: unknown, accept: (entry: unknown) => entry is T): Record<string, T> {
  const result: Record<string, T> = {}
  if (!isRecord(value)) return result
  for (const [key, entry] of Object.entries(value)) {
    if (accept(entry)) result[key] = entry
  }
  return result
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const isTrue = (value: unknown): value is true => value === true
const isName = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const isOrder = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every(isName)

/** 旧版每个主聊只记一个分支，值为字符串。 */
function parseSideBranches(value: unknown): Record<string, string[]> {
  if (!isRecord(value)) return {}
  return Object.fromEntries(Object.entries(value)
    .map(([key, entry]) => [key, [...new Set((Array.isArray(entry) ? entry : [entry]).filter(isName))]] as [string, string[]])
    .filter(([, branches]) => branches.length))
}

export function parseThreadPrefs(raw: string | null): Record<string, ThreadPrefs> {
  if (!raw) return {}
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return {}
  }
  if (!isRecord(data)) return {}
  const result: Record<string, ThreadPrefs> = {}
  for (const [targetId, value] of Object.entries(data)) {
    if (!isRecord(value)) continue
    const orderByProject = pick(value.orderByProject, isOrder)
    const forkedFrom = pick(value.forkedFrom, isName)
    const sideBranches = parseSideBranches(value.sideBranches)
    const closedSides = pick(value.closedSides, isTrue)
    const terminal = pick(value.terminal, isTrue)
    result[targetId] = {
      pinned: pick(value.pinned, isNumber),
      unread: pick(value.unread, isTrue),
      names: pick(value.names, isName),
      hidden: pick(value.hidden, isTrue),
      restoredAt: pick(value.restoredAt, isNumber),
      revisionTurns: pick(value.revisionTurns, isName),
      ...(Object.keys(orderByProject).length ? { orderByProject } : {}),
      ...(Object.keys(forkedFrom).length ? { forkedFrom } : {}),
      ...(Object.keys(sideBranches).length ? { sideBranches } : {}),
      ...(Object.keys(closedSides).length ? { closedSides } : {}),
      ...(Object.keys(terminal).length ? { terminal } : {}),
    }
  }
  return result
}

/** 应用本地名称、归档和置顶偏好，按项目排序时在置顶和普通分组内应用手动顺序。 */
export function applyThreadPrefs(
  threads: readonly ThreadSummary[],
  prefs: Pick<ThreadPrefs, 'hidden' | 'names' | 'pinned' | 'orderByProject'> | undefined,
  projectId?: string,
): ThreadSummary[] {
  if (!prefs) return [...threads]
  const visible = threads
    .filter((thread) => !prefs.hidden[threadKey(thread.agent, thread.id)])
    .map((thread) => {
      const name = prefs.names[threadKey(thread.agent, thread.id)]
      return name ? { ...thread, title: name } : thread
    })
  const pinned = visible
    .filter((thread) => prefs.pinned[threadKey(thread.agent, thread.id)] !== undefined)
    .sort(
      (a, b) =>
        (prefs.pinned[threadKey(b.agent, b.id)] ?? 0) - (prefs.pinned[threadKey(a.agent, a.id)] ?? 0),
    )
  const rest = visible.filter((thread) => prefs.pinned[threadKey(thread.agent, thread.id)] === undefined)
  const saved = projectId ? prefs.orderByProject?.[projectId] : undefined
  if (saved?.length) {
    const ranks = new Map(saved.map((key, index) => [key, index]))
    // 新对话沿用列表给出的顺序，放在已手动排序的对话之前。
    const rank = (thread: ThreadSummary) => ranks.get(threadKey(thread.agent, thread.id)) ?? -1
    const compare = (a: ThreadSummary, b: ThreadSummary) => rank(a) - rank(b)
    pinned.sort(compare)
    rest.sort(compare)
  }
  return [...pinned, ...rest]
}

/**
 * 把终端占位行并入已应用偏好的会话列表。占位行属于普通分组，排在置顶之后。
 * 没有手动位置时排在普通分组最前，与会话进入列表后的位置一致。
 */
export function mergePendingRows<T extends { key: string }>(
  threads: readonly ThreadSummary[],
  pending: readonly T[],
  prefs: Pick<ThreadPrefs, 'pinned' | 'orderByProject'> | undefined,
  projectId: string,
): (T | ThreadSummary)[] {
  if (!pending.length) return [...threads]
  const keyOf = (row: T | ThreadSummary) => 'key' in row ? row.key : threadKey(row.agent, row.id)
  const isPinned = (thread: ThreadSummary) => prefs?.pinned[keyOf(thread)] !== undefined
  const rest = [...pending, ...threads.filter((thread) => !isPinned(thread))]
  const saved = prefs?.orderByProject?.[projectId]
  if (saved?.length) {
    const ranks = new Map(saved.map((key, index) => [key, index]))
    const rank = (row: T | ThreadSummary) => ranks.get(keyOf(row)) ?? -1
    rest.sort((a, b) => rank(a) - rank(b))
  }
  return [...threads.filter(isPinned), ...rest]
}

/** 草稿页「最近对话」：去掉本地归档、套用本地名称，按最近更新取前几条，不受置顶和手动排序影响。 */
export function recentThreads(threads: readonly ThreadSummary[], prefs: ThreadPrefs | undefined, limit: number): ThreadSummary[] {
  return applyThreadPrefs(threads, prefs)
    .filter((thread) => thread.updatedAt > 0)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit)
}

export function archivedThreadSummaries(threads: readonly ThreadSummary[], prefs: ThreadPrefs | undefined): ThreadSummary[] {
  return threads.flatMap((thread) => {
    const key = threadKey(thread.agent, thread.id)
    const name = prefs?.names[key]
    return [name ? { ...thread, title: name } : thread]
  })
}

export function isInactiveForArchive(thread: ThreadSummary, prefs: ThreadPrefs | undefined, cutoff: number): boolean {
  const key = threadKey(thread.agent, thread.id)
  return thread.updatedAt > 0 && Math.max(thread.updatedAt, prefs?.restoredAt[key] ?? 0) <= cutoff &&
    !prefs?.hidden[key] && prefs?.pinned[key] === undefined && !isActiveThread(thread.activity ?? 'idle')
}

/** 不可变地切换某个集合里的键。 */
export function toggleKey<T>(map: Record<string, T>, key: string, value: T | undefined): Record<string, T> {
  const next = { ...map }
  if (value === undefined) delete next[key]
  else next[key] = value
  return next
}
