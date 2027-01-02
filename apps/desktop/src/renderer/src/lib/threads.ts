import { AGENT_CAPABILITIES, getLocale, projectPathKey, sessionDisplayStatus, stripUserAttachmentNotes, t, threadActivityFromStatus, threadHasActivity, withoutLeadingImages, type ThreadActivity, type ThreadView } from '@qn/codex-client'
import { withoutAgentToolGuide } from '@qn/protocol'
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
  /** 目标报告的当前或最近保存的模型。 */
  model?: string
  activity?: ThreadActivity
  previewAvailable?: true
  /** 分支来源会话 ID：Codex 由 thread/list 的 forkedFromId 给出。 */
  forkedFrom?: string
  /** 对话在目标机上的存储文件路径：仅 Codex 的 thread/list 提供（rollout 文件）。 */
  storagePath?: string
  /** 会话来源：仅 Codex 提供，`cli` 为交互式终端建的会话，`appServer` 为对话模式建的会话；用于让 Codex 终端跟随 /new。 */
  source?: string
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
    const preview = withoutLeadingImages(stripUserAttachmentNotes(withoutAgentToolGuide(text(entry.preview))))
    const activity = threadActivityFromStatus(entry.status)
    const previewSource = AGENT_CAPABILITIES[agent].historyPreview
    const previewAvailable = previewSource === 'turnSummary' ? isRecord(entry.status) && entry.status.type === 'notLoaded'
      : previewSource === 'savedReply' && activity === 'idle'
    const forkedFrom = text(entry.forkedFromId)
    const storagePath = agent === 'codex' ? text(entry.path) : ''
    const source = agent === 'codex' ? text(entry.source) : ''
    const model = text(entry.model).trim()
    summaries.push({
      id,
      title: text(entry.name) || preview.split('\n')[0]?.trim() || t('未命名对话'),
      preview: preview.length > PREVIEW_LENGTH ? `${preview.slice(0, PREVIEW_LENGTH)}…` : preview,
      cwd: text(entry.cwd),
      createdAt: toTimestamp(entry.createdAt) || undefined,
      updatedAt: toTimestamp(entry.updatedAt ?? entry.recencyAt ?? entry.createdAt),
      agent,
      ...(model ? { model } : {}),
      ...(activity ? { activity } : {}),
      ...(previewAvailable ? { previewAvailable: true } : {}),
      ...(forkedFrom ? { forkedFrom } : {}),
      ...(storagePath ? { storagePath } : {}),
      ...(source ? { source } : {}),
    })
  }
  return summaries.sort((a, b) => b.updatedAt - a.updatedAt)
}

export function threadPreviewText({ title, preview }: Pick<ThreadSummary, 'title' | 'preview'>): string {
  const excerpt = withoutLeadingImages(stripUserAttachmentNotes(preview)).trim()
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

/** 会话 id 未知的终端占位行使用的键，与会话键共用手动排序。 */
export const terminalRowKey = (termId: string): string => `term:${termId}`

export function isThreadInProgress(thread: ThreadSummary, view?: ThreadView): boolean {
  return threadHasActivity(sessionDisplayStatus(view, thread.activity), view)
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

/** 同名行用会话 ID 末四位区分。短码碰撞时按稳定键编号，拖动或更新顺序不影响标记。 */
export function duplicateTitleSuffixes(rows: readonly (ThreadSummary | { title: string; key: string })[]): Map<string, string> {
  const groups = new Map<string, string[]>()
  for (const row of rows) {
    const key = 'key' in row ? row.key : threadKey(row.agent, row.id)
    const title = row.title.trim()
    const group = groups.get(title)
    if (group) group.push(key)
    else groups.set(title, [key])
  }
  const suffixes = new Map<string, string>()
  for (const keys of groups.values()) {
    if (keys.length < 2) continue
    const ids = keys.map((key) => key.slice(key.indexOf(':') + 1).slice(-4))
    if (new Set(ids).size !== ids.length) {
      keys.sort().forEach((key, index) => suffixes.set(key, `#${index + 1}`))
    } else {
      keys.forEach((key, index) => suffixes.set(key, `#${ids[index]}`))
    }
  }
  return suffixes
}

/** 同一个 Agent 的重复记录保留最新一条，标题相同的不同会话各自保留。 */
export function mergeThreadSummaries(lists: readonly ThreadSummary[][]): ThreadSummary[] {
  const seen = new Set<string>()
  return lists
    .flat()
    .sort((a, b) => b.updatedAt - a.updatedAt || a.agent.localeCompare(b.agent))
    .filter((thread) => {
      const key = threadKey(thread.agent, thread.id)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
}

function sameThreadSummary(left: ThreadSummary, right: ThreadSummary): boolean {
  const leftKeys = Object.keys(left) as Array<keyof ThreadSummary>
  if (leftKeys.length !== Object.keys(right).length) return false
  return leftKeys.every((key) => left[key] === right[key])
}

/**
 * 列表定时刷新时沿用内容未变的旧行对象；整表未变时返回旧数组。
 * 侧栏各行按引用跳过重绘，否则 Agent 终端运行期间每次轮询都会整树重绘，阻塞终端输入。
 */
export function reuseThreadSummaries(previous: ThreadSummary[], next: ThreadSummary[]): ThreadSummary[] {
  if (previous === next || !previous.length) return next
  const known = new Map(previous.map((thread) => [threadKey(thread.agent, thread.id), thread]))
  let changed = previous.length !== next.length
  const rows = next.map((thread, index) => {
    const old = known.get(threadKey(thread.agent, thread.id))
    const row = old && sameThreadSummary(old, thread) ? old : thread
    if (row !== previous[index]) changed = true
    return row
  })
  return changed ? rows : previous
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
