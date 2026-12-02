import { getLocale, isActiveThread, projectPathKey, sessionDisplayStatus, stripUserAttachmentNotes, t, threadActivityFromStatus, type ThreadActivity, type ThreadView } from '@qn/codex-client'
import type { AgentKind } from '../../../shared/backendApi'
import { DEFAULT_AGENT } from './agents'

const PREVIEW_LENGTH = 160

export type ThreadSummary = {
  id: string
  title: string
  preview: string
  cwd: string
  createdAt?: number
  updatedAt: number
  agent: AgentKind
  activity?: ThreadActivity
  /** 分支来源会话 ID：Codex 由 thread/list 的 forkedFromId 给出。 */
  forkedFrom?: string
  /** 对话在目标机上的存储文件路径：仅 Codex 的 thread/list 提供（rollout 文件）。 */
  storagePath?: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

// 旧会话可能以秒或毫秒给时间戳，统一成毫秒。
export function toTimestamp(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return value < 1e12 ? value * 1000 : value
}

export function toThreadSummaries(
  value: unknown,
  agent: AgentKind = DEFAULT_AGENT,
): ThreadSummary[] {
  const wrapper = isRecord(value) ? value : null
  const data = wrapper && Array.isArray(wrapper.data) ? wrapper.data : Array.isArray(value) ? value : []
  const summaries: ThreadSummary[] = []
  for (const entry of data) {
    if (!isRecord(entry)) continue
    const id = text(entry.id)
    if (!id) continue
    // 在截断前移除自动说明，避免截断后无法识别末尾的附件清单。
    const preview = stripUserAttachmentNotes(text(entry.preview))
    const activity = threadActivityFromStatus(entry.status)
    const forkedFrom = text(entry.forkedFromId)
    const storagePath = agent === 'codex' ? text(entry.path) : ''
    summaries.push({
      id,
      title: text(entry.name) || preview.split('\n')[0]?.trim() || t('未命名对话'),
      preview: preview.length > PREVIEW_LENGTH ? `${preview.slice(0, PREVIEW_LENGTH)}…` : preview,
      cwd: text(entry.cwd),
      createdAt: toTimestamp(entry.createdAt) || undefined,
      updatedAt: toTimestamp(entry.updatedAt ?? entry.recencyAt ?? entry.createdAt),
      agent,
      ...(activity ? { activity } : {}),
      ...(forkedFrom ? { forkedFrom } : {}),
      ...(storagePath ? { storagePath } : {}),
    })
  }
  return summaries.sort((a, b) => b.updatedAt - a.updatedAt)
}

export function threadPreviewText({ title, preview }: Pick<ThreadSummary, 'title' | 'preview'>): string {
  const excerpt = stripUserAttachmentNotes(preview).trim()
  const [firstLine = '', ...remaining] = excerpt.split('\n')
  const heading = title.trim()
  // 未命名会话用摘要首行作标题，摘要也可能截在首行中间。
  if (firstLine.trim() === heading) return remaining.join('\n').trim()
  if (preview.length === PREVIEW_LENGTH + 1 && excerpt.endsWith('…') && heading.startsWith(excerpt.slice(0, -1))) {
    return ''
  }
  return excerpt
}

/** 两个 agent 的 id 各自独立，列表 key 必须带上 agent，避免 UUID 碰撞时错行。 */
export function threadKey(agent: AgentKind, id: string): string {
  return `${agent}:${id}`
}

export function isThreadInProgress(thread: ThreadSummary, view?: ThreadView): boolean {
  return isActiveThread(sessionDisplayStatus(view, thread.activity))
}

/** 临时将活动项提到前面，两组内部沿用当前顺序。 */
export function activeFirst<T>(items: readonly T[], isActive: (item: T) => boolean): T[] {
  const active: T[] = []
  const rest: T[] = []
  for (const item of items) {
    (isActive(item) ? active : rest).push(item)
  }
  return [...active, ...rest]
}

/** 合并 Codex / Claude 的会话，按更新时间降序；同时间时 Codex 在前保证顺序稳定。 */
export function mergeThreadSummaries(lists: readonly ThreadSummary[][]): ThreadSummary[] {
  return lists
    .flat()
    .sort((a, b) => b.updatedAt - a.updatedAt || a.agent.localeCompare(b.agent))
}

// 用已有行原来的时间定位新行，避免补齐旧页或更新时间变化时重排已显示的对话。
export function refreshThreadOrder(
  previous: ThreadSummary[], incoming: ThreadSummary[], { partial = false }: { partial?: boolean } = {},
): ThreadSummary[] {
  if (!previous.length) return incoming
  const remaining = new Map(incoming.map(thread => [threadKey(thread.agent, thread.id), thread]))
  const existing: Array<{ row: ThreadSummary; previousTime: number }> = []
  for (const thread of previous) {
    const key = threadKey(thread.agent, thread.id)
    const updated = remaining.get(key)
    if (updated || partial) existing.push({ row: updated ?? thread, previousTime: thread.updatedAt })
    remaining.delete(key)
  }
  const added = [...remaining.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  const ordered: ThreadSummary[] = []
  let next = 0
  for (const { row, previousTime } of existing) {
    while (next < added.length && added[next]!.updatedAt > previousTime) ordered.push(added[next++]!)
    ordered.push(row)
  }
  return ordered.concat(added.slice(next))
}

/**
 * 刚建的会话在首轮结束前，Agent 的 thread/list 可能还查不到（Codex 首轮落盘后才列出）。
 * 把本地记下的会话补进列表，cwd 为 null 的列表不限项目；服务端已返回的以服务端为准。
 */
export function withLocalThreads(incoming: ThreadSummary[], local: readonly ThreadSummary[], cwd: string | null): ThreadSummary[] {
  if (!local.length) return incoming
  const known = new Set(incoming.map((thread) => threadKey(thread.agent, thread.id)))
  const path = cwd === null ? null : projectPathKey(cwd)
  const missing = local.filter((thread) => !known.has(threadKey(thread.agent, thread.id)) && (path === null || projectPathKey(thread.cwd) === path))
  return missing.length ? refreshThreadOrder(incoming, mergeThreadSummaries([missing]), { partial: true }) : incoming
}

export function formatTime(ms: number, detailed = false): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const date = new Date(ms)
  return date.toLocaleString(getLocale() === 'en' ? 'en-US' : 'zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    ...(detailed ? { year: 'numeric', second: '2-digit' } : {}),
  })
}

// 「标题 (n)」的后缀；分支与排队继承新开的会话会复制原标题，靠它区分。
const COPY_SUFFIX = /^(.*?)\s*\((\d+)\)$/

/**
 * 分支会话的标题：去掉原标题已有的 (n) 后缀，取同名系列里最大编号 + 1。
 * 原会话视为第 1 个，所以首个分支是「标题 (2)」。
 */
export function nextCopyTitle(source: string, existing: readonly string[]): string {
  const trimmed = source.trim()
  const base = trimmed.match(COPY_SUFFIX)?.[1]?.trim() || trimmed
  let max = 1
  for (const title of existing) {
    const value = title.trim()
    const match = value.match(COPY_SUFFIX)
    if (match && match[1]?.trim() === base) max = Math.max(max, Number(match[2]))
  }
  return `${base} (${max + 1})`
}
