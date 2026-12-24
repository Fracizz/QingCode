import { t, threadDisplayStatus, type ThreadView } from '@qn/codex-client'
import { archivedThreadKey } from './agents'
import type { LocalConversationDraft } from './offlineDrafts'
import { byUpdatedAt, type ThreadSummary } from './state'

/** 项目分组首次出现的位置沿用会话创建时间，不随会话更新时间变化，手动排序与「最近更新」保持区别。 */
const byCreatedAt = (a: ThreadSummary, b: ThreadSummary) => (b.createdAt ?? b.updatedAt) - (a.createdAt ?? a.updatedAt)
import type { AgentKind, Project, Target } from './types'

export type WorkspaceTab = 'sessions' | 'projects' | 'usage' | 'connections'
type WorkspaceTabTap = { tab: WorkspaceTab; at: number }

export function isWorkspaceTabDoubleTap(previous: WorkspaceTabTap | null, current: WorkspaceTabTap): boolean {
  if (!previous || previous.tab !== current.tab) return false
  const elapsed = current.at - previous.at
  return elapsed >= 0 && elapsed <= 350
}

export type WorkspaceThread = ThreadSummary & {
  targetId: string
  projectId: string
  unread?: boolean
  localDraftId?: string
  /** 尚无历史记录，只能接回这个终端。仅用于展示，不写入最近对话缓存。 */
  terminalOnlyId?: string
}
type WorkspaceGroup = { project: Project; threads: WorkspaceThread[] }
/** forked：手机创建的分支。Claude、pi 的列表不带分支来源，靠它在列表标记分支。 */
export type ThreadPreference = { title?: string; pinned?: boolean; forked?: boolean }
export type WorkspacePreferences = {
  fp: string
  threads: Record<string, ThreadPreference>
  projectOrders: Record<string, string[]>
  /** 置顶项目的键（workspaceProjectKey），越靠前越晚置顶；旧数据没有此字段。 */
  pinnedProjects?: string[]
  /** 会话页收起了会话列表的项目键（workspaceProjectKey）；旧数据没有此字段。 */
  collapsedProjects?: string[]
  /** 会话页长按拖动后的项目分组顺序（workspaceProjectKey）；旧数据没有此字段。 */
  groupOrder?: string[]
  /** 长按拖动后的会话顺序：项目键 → 会话偏好键（threadPreferenceKey）；旧数据没有此字段。 */
  threadOrders?: Record<string, string[]>
}

/** 本机草稿在列表中的行。发送后输入框会清空，待发正文靠这一行找回。 */
export function localDraftThread({ id, agent, project, pending }: LocalConversationDraft): WorkspaceThread {
  return { id: `draft:${id}`, localDraftId: id, agent, targetId: project.targetId, projectId: project.id,
    title: pending?.error ?? (pending ? t('待发送') : t('草稿')), preview: pending?.text ?? '', cwd: project.path, updatedAt: pending?.sentAt ?? 0 }
}

export const threadPreferenceKey = (targetId: string, agent: AgentKind, threadId: string) => JSON.stringify([targetId, agent, threadId])
export const preferenceKey = (thread: Pick<WorkspaceThread, 'targetId' | 'agent' | 'id'>) => threadPreferenceKey(thread.targetId, thread.agent, thread.id)

export function workspaceThreadKey(thread: Pick<WorkspaceThread, 'targetId' | 'projectId' | 'agent' | 'id'>): string {
  return JSON.stringify([thread.targetId, thread.projectId, thread.agent, thread.id])
}

export function visibleWorkspaceThreads(threads: WorkspaceThread[], desktopId: string | null, archived: Record<string, true>): WorkspaceThread[] {
  return desktopId ? threads.filter((thread) => !archived[archivedThreadKey(desktopId, thread.targetId, thread)]) : threads
}

/** 字符按顺序出现即算命中，可跳字，忽略空白，如「qcnext」能找到 qingcode-next。 */
function fuzzyIncludes(text: string, needle: string): boolean {
  const chars = Array.from(needle.replace(/\s+/g, ''))
  let from = 0
  return chars.every((char) => {
    const at = text.indexOf(char, from)
    from = at + char.length
    return at >= 0
  })
}

/** 项目名模糊匹配；路径和主机较长，跳字容易误中，只按连续文字匹配。 */
export function filterProjects(projects: Project[], targets: Target[], query: string, targetId: string | null = null): Project[] {
  const scoped = targetId === null ? projects : projects.filter((project) => project.targetId === targetId)
  const needle = query.trim().toLocaleLowerCase()
  if (!needle) return scoped
  const byId = new Map(targets.map((target) => [target.id, target]))
  return scoped.filter((project) => {
    const target = byId.get(project.targetId)
    const host = target?.kind === 'direct' ? t('直连 {host}', { host: target.host })
      : target?.kind === 'ssh' ? t('远端 {host}', { host: target.host }) : undefined
    return fuzzyIncludes(project.name.toLocaleLowerCase(), needle)
      || [project.path, target?.name, host].some((value) => value?.toLocaleLowerCase().includes(needle))
  })
}

/** 会话按更新时间从新到旧排列，与电脑侧栏一致；置顶和手动拖动的顺序优先。搜索只匹配列表显示的标题。 */
export function groupWorkspaceThreads(
  threads: WorkspaceThread[], projects: Project[], query: string, preferences?: WorkspacePreferences,
): WorkspaceGroup[] {
  const needle = query.trim().toLocaleLowerCase()
  const groups = new Map<string, WorkspaceGroup>()
  const byId = new Map(projects.map((project) => [JSON.stringify([project.targetId, project.id]), project]))
  for (const entry of [...threads].sort(byCreatedAt)) {
    const title = preferences?.threads[preferenceKey(entry)]?.title
    const thread = title ? { ...entry, title } : entry
    const key = JSON.stringify([thread.targetId, thread.projectId])
    const project = byId.get(key)
    if (!project) continue
    if (needle && !thread.title.toLocaleLowerCase().includes(needle)) continue
    const group = groups.get(key)
    if (group) group.threads.push(thread)
    else groups.set(key, { project, threads: [thread] })
  }
  return [...groups.values()].map((group) => ({
    ...group,
    threads: orderWorkspaceThreads(group.threads.sort(byUpdatedAt), preferences?.threadOrders?.[workspaceProjectKey(group.project)])
      .sort((a, b) => Number(Boolean(preferences?.threads[preferenceKey(b)]?.pinned)) - Number(Boolean(preferences?.threads[preferenceKey(a)]?.pinned))),
  }))
}

/**
 * 按拖动保存的顺序排列会话；没排过的（多为新会话）保持原有顺序排在最前，
 * 这样新建的会话仍出现在顶部，已排好的会话不会被挤乱。
 */
export function orderWorkspaceThreads<T extends Pick<WorkspaceThread, 'targetId' | 'agent' | 'id'>>(threads: readonly T[], order: readonly string[] = []): T[] {
  if (!order.length) return [...threads]
  const rank = new Map(order.map((key, index) => [key, index]))
  const rankOf = (thread: T) => rank.get(preferenceKey(thread)) ?? -1
  return [...threads].sort((a, b) => rankOf(a) - rankOf(b))
}

export function workspaceProjectKey(project: Pick<Project, 'targetId' | 'id'>): string {
  return JSON.stringify([project.targetId, project.id])
}

export function workspaceGroupKey(group: WorkspaceGroup): string {
  return workspaceProjectKey(group.project)
}

/** 读取全部可见对话的更新时间，缺少对话时间时沿用项目上次打开时间。 */
export function workspaceProjectRecency(threads: readonly WorkspaceThread[], projects: readonly Project[]): Map<string, number> {
  const latest = new Map<string, number>()
  for (const { targetId, projectId, updatedAt } of threads) {
    const key = workspaceProjectKey({ targetId, id: projectId })
    if (updatedAt > (latest.get(key) ?? 0)) latest.set(key, updatedAt)
  }
  for (const project of projects) {
    const key = workspaceProjectKey(project)
    if (!latest.has(key)) latest.set(key, project.lastOpenedAt)
  }
  return latest
}

/** 置顶项目排在最前（按置顶列表顺序），其余保持原顺序。 */
export function pinnedFirst<T>(items: readonly T[], pinned: readonly string[] | undefined, keyOf: (item: T) => string): T[] {
  if (!pinned?.length) return [...items]
  const rank = new Map(pinned.map((key, index) => [key, index]))
  const top = items.filter((item) => rank.has(keyOf(item))).sort((a, b) => rank.get(keyOf(a))! - rank.get(keyOf(b))!)
  return [...top, ...items.filter((item) => !rank.has(keyOf(item)))]
}

/**
 * 项目分组的固定顺序：已出现过的项目保持原位，不随会话状态变化上下跳；
 * 新出现的项目按当前顺序插到最前。暂时被搜索过滤掉的项目也保留位置，清空搜索后回到原处。
 */
export function stickyGroupOrder(fresh: readonly string[], previous: readonly string[]): string[] {
  const known = new Set(previous)
  const added = fresh.filter((key) => !known.has(key))
  return added.length ? [...added, ...previous] : [...previous]
}

/** 按 groupOrder 固定项目分组顺序；不在其中的分组排在最前。 */
export function applyGroupOrder(groups: WorkspaceGroup[], groupOrder: readonly string[]): WorkspaceGroup[] {
  if (!groupOrder.length) return groups
  const groupRank = new Map(groupOrder.map((key, index) => [key, index]))
  const groupRankOf = (group: WorkspaceGroup) => groupRank.get(workspaceGroupKey(group)) ?? -1
  return [...groups].sort((a, b) => groupRankOf(a) - groupRankOf(b))
}

export function orderWorkspaceProjects(projects: Project[], ids: string[] = []): Project[] {
  const order = new Map(ids.map((id, index) => [id, index]))
  return [...projects].sort((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size))
}

export function parsePreferences(raw: unknown): WorkspacePreferences | undefined {
  if (!raw || typeof raw !== 'object') return
  const value = raw as Partial<WorkspacePreferences>
  if (typeof value.fp !== 'string') return
  const threads = Object.fromEntries(Object.entries(value.threads ?? {}).flatMap(([key, item]) => {
    if (!item || typeof item !== 'object') return []
    const title = typeof item.title === 'string' ? item.title : undefined
    const forked = item.forked === true
    return title || item.pinned === true || forked
      ? [[key, { title, pinned: item.pinned === true, ...(forked ? { forked } : {}) }]] : []
  }))
  const projectOrders = Object.fromEntries(Object.entries(value.projectOrders ?? {}).flatMap(([key, order]) =>
    Array.isArray(order) ? [[key, [...new Set(order.filter((id) => typeof id === 'string'))]]] : []))
  const pinnedProjects = Array.isArray(value.pinnedProjects)
    ? [...new Set(value.pinnedProjects.filter((key) => typeof key === 'string'))] : []
  const collapsedProjects = Array.isArray(value.collapsedProjects)
    ? [...new Set(value.collapsedProjects.filter((key) => typeof key === 'string'))] : []
  const threadOrders = Object.fromEntries(Object.entries(value.threadOrders ?? {}).flatMap(([key, order]) =>
    Array.isArray(order) ? [[key, [...new Set(order.filter((id) => typeof id === 'string'))]]] : []))
  const groupOrder = Array.isArray(value.groupOrder)
    ? [...new Set(value.groupOrder.filter((key) => typeof key === 'string'))] : []
  return {
    fp: value.fp, threads, projectOrders,
    ...(groupOrder.length ? { groupOrder } : {}),
    ...(pinnedProjects.length ? { pinnedProjects } : {}),
    ...(collapsedProjects.length ? { collapsedProjects } : {}),
    ...(Object.keys(threadOrders).length ? { threadOrders } : {}),
  }
}

export function recentThreadStatus(thread: WorkspaceThread, threads?: Readonly<Record<string, ThreadView>>) {
  return threadDisplayStatus(threads, thread.id, thread.activity, thread.unread)
}

/**
 * 标题和摘要都可能由首条消息截断而来。两者互为前缀时隐藏重复的摘要。
 */
export function threadPreviewLine(title: string, preview: string): string {
  const squash = (value: string) => value.replace(/\s+/g, ' ').trim()
  const withoutEllipsis = (value: string) => value.replace(/(?:\.\.\.|…)$/, '').trimEnd()
  const body = squash(preview)
  if (!body) return ''
  const head = withoutEllipsis(squash(title))
  const excerpt = withoutEllipsis(body)
  return head && (body.startsWith(head) || (excerpt && head.startsWith(excerpt))) ? '' : body
}

/** 远端 Windows 路径可能以 `/D:/code/x` 形式返回；显示成用户熟悉的 `D:\code\x`，打开时仍用原始路径。 */
export function displayPath(path: string): string {
  const windows = /^\/?([A-Za-z]:)([\\\/].*)?$/.exec(path)
  if (!windows) return path
  return `${windows[1]!.toUpperCase()}${(windows[2] ?? '\\').replace(/\//g, '\\')}`
}
