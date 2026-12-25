import { t } from '../../protocol/src/i18n'
import type { UserInput } from './codex-types'
import type { ItemView, ThreadView } from './conversation'
import { formatTokens } from './contextUsage'
import { formatStepDuration, type StepTiming } from './stepTiming'
import { sessionStatus, sessionStatusLabels } from './threadStatus'

// i18n-ignore: 发给模型的委派请求
const REQUEST = '请将适合独立处理的部分委派给子代理，等待所需结果，再汇总完成本次请求。'

export function supportsSubagentRequests(agent: string): boolean {
  return agent === 'codex' || agent === 'claude'
}

export function requestSubagents(input: UserInput[]): UserInput[] {
  const index = input.findIndex((item) => item.type === 'text')
  const firstText = input[index]
  if (firstText?.type !== 'text') {
    return [...input, { type: 'text', text: REQUEST, text_elements: [] }]
  }
  // 在正文末尾追加，保留文件引用等文本元素的原始偏移。
  const result = [...input]
  result[index] = { ...firstText, text: firstText.text ? firstText.text + '\n\n' + REQUEST : REQUEST }
  return result
}

/** 子代理一次运行的消耗，由 Agent 报告。 */
export type SubagentUsage = { tokens?: number; toolCalls?: number; durationMs?: number }

export type SubagentItemView = {
  kind: 'subagent'
  /** 列表条目的标识，与消息 ID 不同时给出，消息行据此取到同一头像。 */
  entryKey?: string
  id: string
  title: string
  status: string
  detail: string
  /** 实际的委派或协作调用；子代理状态事件没有此标记。 */
  toolCall?: true
  /** 用量统计只看调用本身的结果，避免从显示文案或子任务状态反推。 */
  callOutcome?: 'failed' | 'interrupted'
  name?: string
  role?: string
  model?: string
  result?: string
  agents?: { threadId: string; label: string; status: string; result: string }[]
  /** Agent 在委派条目里直接给出的内部调用记录（没有独立子会话时，如 Claude）。 */
  activity?: SubagentEntry['activity']
  usage?: SubagentUsage
  /** 已转入后台。结果只是启动回执，计时不代表子代理的运行时长。 */
  background?: true
} & StepTiming

export type SubagentThreadMetadata = {
  parentThreadId: string
  name: string
  role: string
  model: string
  task: string
}

export type SubagentEntry = {
  key: string
  threadId?: string
  name: string
  role: string
  model: string
  status: string
  task: string
  result: string
  usage?: SubagentUsage
  activity: { id: string; title: string; status: string; detail?: string }[]
}

export function subagentUsageLabel(usage: SubagentUsage | undefined): string {
  if (!usage) return ''
  return [
    usage.toolCalls ? usage.toolCalls === 1 ? t('1 次工具调用') : t('{count} 次工具调用', { count: usage.toolCalls }) : '',
    usage.tokens ? `${formatTokens(usage.tokens)} tokens` : '',
    usage.durationMs ? formatStepDuration(usage.durationMs) : '',
  ].filter(Boolean).join(' · ')
}

/** Codex 的子代理有独立会话，累计用量和各轮用时取自该会话。 */
function threadUsage(thread: ThreadView | undefined): SubagentUsage | undefined {
  const tokens = record(record(thread?.tokenUsage).total).totalTokens
  const durationMs = thread?.turns?.reduce((sum, turn) => sum + (turn.durationMs ?? 0), 0) ?? 0
  const usage: SubagentUsage = {
    ...(typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0 ? { tokens } : {}),
    ...(durationMs > 0 ? { durationMs } : {}),
  }
  return usage.tokens || usage.durationMs ? usage : undefined
}

function reportedUsage(value: unknown): SubagentUsage | undefined {
  const source = record(value)
  const usage: SubagentUsage = {}
  for (const key of ['tokens', 'toolCalls', 'durationMs'] as const) {
    const count = source[key]
    if (typeof count === 'number' && Number.isFinite(count) && count >= 0) usage[key] = count
  }
  return Object.keys(usage).length ? usage : undefined
}

// 图形数量与主题的配色数量独立，增加形状时沿用现有的颜色。
export const SUBAGENT_AVATAR_VARIANTS = 12
const SUBAGENT_AVATAR_COLORS = 8

export type SubagentAvatar = { icon: number; color: number }

/** 按子代理标识选出默认图标和配色，供列表分配及单独展示时使用。 */
export function subagentAvatar(seed: string): SubagentAvatar {
  let hash = 2166136261
  for (const c of seed) hash = Math.imul(hash ^ c.codePointAt(0)!, 16777619)
  hash >>>= 0
  return { icon: hash % SUBAGENT_AVATAR_VARIANTS, color: (hash >>> 8) % SUBAGENT_AVATAR_COLORS }
}

/** 每轮用遍全部取值再复用，并避免上一轮末尾和下一轮开头相同；首选值被占用时顺延。 */
function rotation(count: number): (preferred: number) => number {
  const used = new Set<number>()
  let previous = -1
  return (preferred) => {
    if (used.size === count) used.clear()
    let value = preferred
    while (value === previous || used.has(value)) value = (value + 1) % count
    used.add(value)
    previous = value
    return value
  }
}

export function subagentAvatars(entries: readonly Pick<SubagentEntry, 'key' | 'threadId'>[]): ReadonlyMap<string, SubagentAvatar> {
  const nextIcon = rotation(SUBAGENT_AVATAR_VARIANTS)
  const nextColor = rotation(SUBAGENT_AVATAR_COLORS)
  return new Map(entries.map(({ key, threadId }) => {
    const { icon, color } = subagentAvatar(threadId || key)
    return [key, { icon: nextIcon(icon), color: nextColor(color) }]
  }))
}

export function subagentStatusTone(status: string): 'active' | 'ok' | 'warn' | 'danger' | 'muted' {
  switch (status) {
    case t('运行中'): case t('已启动'): case t('等待启动'): case t('调用中'): return 'active'
    case t('待审批'): case t('待回答'): return 'warn'
    case t('已完成'): case t('调用已返回'): return 'ok'
    case t('失败'): case t('调用失败'): return 'danger'
    default: return 'muted'
  }
}

export function subagentRecordStatus(status: string, view?: ThreadView): string {
  const recorded = sessionStatus(view)
  if (recorded === 'idle' || (status && status !== t('已启动') && status !== t('等待启动'))) return status
  return sessionStatusLabels[recorded]
}

export function subagentThreadMetadata(thread: Record<string, unknown>): SubagentThreadMetadata | undefined {
  const parentThreadId = string(thread.parentThreadId)
  if (!parentThreadId || parentThreadId === thread.id) return undefined
  return {
    parentThreadId,
    name: string(thread.agentNickname) || string(thread.name),
    role: string(thread.agentRole),
    model: string(thread.model),
    task: string(thread.preview),
  }
}

function updateAgentStatus(entry: SubagentEntry, status: string) {
  // 启动和交互事件可能在更具体的运行状态之后出现。
  if (!status || status === activityStatuses.interacted) return
  if (status === activityStatuses.started && entry.status && entry.status !== agentStatuses.pendingInit) return
  entry.status = status
}

export function collectSubagents(
  items: readonly ItemView[],
  parentThreadId?: string,
  threads?: Readonly<Record<string, ThreadView>>,
): SubagentEntry[] {
  const entries = new Map<string, SubagentEntry>()
  const findThread = (threadId: string) => threads && Object.hasOwn(threads, threadId) ? threads[threadId] : undefined
  const getEntry = (key: string, threadId?: string) => {
    const existing = entries.get(key)
    if (existing) return existing
    const entry: SubagentEntry = { key, threadId, name: '', role: '', model: '', status: '', task: '', result: '', activity: [] }
    entries.set(key, entry)
    return entry
  }

  for (const item of items) {
    if (item.kind !== 'subagent') continue
    const title = item.title === t('子代理') ? activityTitles[item.status] ?? item.title : item.title
    const event = { id: item.id, title, status: item.status, detail: item.detail || undefined }
    if (item.agents?.length) {
      for (const agent of item.agents) {
        if (agent.threadId === parentThreadId) continue
        const knownParent = findThread(agent.threadId)?.subagent?.parentThreadId
        if (parentThreadId && knownParent && parentThreadId !== knownParent) continue
        const entry = getEntry(`thread:${agent.threadId}`, agent.threadId)
        entry.name ||= agent.label.split('/').filter(Boolean).at(-1) || ''
        entry.model ||= item.model || ''
        updateAgentStatus(entry, agent.status)
        if (item.title === toolLabels.spawnAgent) entry.task = item.detail || entry.task
        entry.result = agent.result || entry.result
        entry.activity.push(event)
      }
    } else if (item.title === t('子代理') && item.detail) {
      const entry = getEntry(`path:${item.detail}`)
      entry.name = item.detail.split('/').filter(Boolean).at(-1) || item.detail
      entry.model ||= item.model || ''
      updateAgentStatus(entry, item.status)
      entry.activity.push(event)
    } else if (item.role || item.result || item.title === t('委派给子代理') || item.title === toolLabels.spawnAgent || item.title === t('子代理')) {
      const entry = getEntry(item.entryKey ?? `item:${item.id}`)
      entry.name = item.name || ''
      entry.role = item.role || ''
      entry.model = item.model || ''
      entry.task = item.detail
      entry.status = item.status
      entry.result = item.result || ''
      if (item.usage) entry.usage = item.usage
      entry.activity.push(event, ...(item.activity ?? []))
    }
  }

  if (parentThreadId && threads) {
    for (const thread of Object.values(threads)) {
      if (thread.subagent?.parentThreadId === parentThreadId) getEntry(`thread:${thread.id}`, thread.id)
    }
  }

  return [...entries.values()].map((entry, index) => {
    const live = entry.threadId ? findThread(entry.threadId) : undefined
    const identity = live?.subagent
    const status = sessionStatus(live)
    const usage = entry.usage ?? threadUsage(live)
    return {
      ...entry,
      ...(usage ? { usage } : {}),
      name: identity?.name || entry.name || identity?.role || entry.role || t('子代理 {index}', { index: index + 1 }),
      role: identity?.role || entry.role,
      model: identity?.model || entry.model,
      task: entry.task || identity?.task || '',
      status: status === 'idle' ? entry.status : sessionStatusLabels[status],
    }
  })
}

const toolLabels = {
  spawnAgent: t('启动子代理'),
  sendInput: t('向子代理发送消息'),
  sendMessage: t('向子代理发送消息'),
  resumeAgent: t('恢复子代理'),
  followupTask: t('继续子代理任务'),
  wait: t('等待子代理'),
  closeAgent: t('关闭子代理'),
  interruptAgent: t('中断子代理'),
  listAgents: t('列出子代理'),
}

const callStatuses: Readonly<Record<string, string>> = {
  inProgress: t('调用中'),
  completed: t('调用已返回'),
  failed: t('调用失败'),
  interrupted: t('调用已中断'),
}

const activityStatuses = {
  started: t('已启动'),
  interacted: t('已交互'),
  interrupted: t('已中断'),
  completed: t('已完成'),
}

const activityTitles: Readonly<Record<string, string>> = {
  [activityStatuses.started]: t('启动子代理'),
  [activityStatuses.interacted]: t('与子代理交互'),
  [activityStatuses.interrupted]: t('子代理中断'),
  [activityStatuses.completed]: t('子代理完成'),
}

const agentStatuses: Readonly<Record<string, string>> = {
  pendingInit: t('等待启动'),
  running: t('运行中'),
  interrupted: t('已中断'),
  completed: t('已完成'),
  errored: t('失败'),
  shutdown: t('已关闭'),
  notFound: t('未找到'),
}

function label(labels: Readonly<Record<string, string>>, key: unknown): string {
  return typeof key === 'string' && Object.hasOwn(labels, key) ? labels[key] ?? '' : ''
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function describeSubagentItem(
  item: Record<string, unknown>,
  id: string,
): SubagentItemView | undefined {
  const callOutcome = item.status === 'failed' || item.status === 'interrupted' ? item.status : undefined
  if (item.type === 'collabAgentToolCall') {
    const states = record(item.agentsStates)
    const receivers = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.map(string).filter(Boolean) : []
    const agents = [...new Set([...receivers, ...Object.keys(states)])]
      .filter((threadId) => threadId && threadId !== item.senderThreadId)
      .map((threadId) => {
        const state = record(Object.hasOwn(states, threadId) ? states[threadId] : undefined)
        return { threadId, label: '', status: label(agentStatuses, state.status), result: string(state.message) }
      })
    return {
      kind: 'subagent', id, toolCall: true, ...(callOutcome && { callOutcome }), title: label(toolLabels, item.tool) || t('子代理协作'),
      status: label(callStatuses, item.status), detail: string(item.prompt),
      ...(string(item.model) ? { model: string(item.model) } : {}),
      ...(agents.length ? { agents } : {}),
    }
  }
  if (item.type === 'subAgentActivity') {
    const threadId = string(item.agentThreadId)
    const path = string(item.agentPath)
    const status = label(activityStatuses, item.kind)
    return {
      kind: 'subagent', id, title: t('子代理'), status, detail: threadId ? '' : path,
      ...(string(item.model) ? { model: string(item.model) } : {}),
      ...(threadId ? { agents: [{ threadId, label: path, status, result: '' }] } : {}),
    }
  }
  if (item.type === 'dynamicToolCall' && item.namespace === 'claude' && (item.tool === 'Agent' || item.tool === 'Task')) {
    const args = record(item.arguments)
    const description = [string(args.subagent_type), string(args.description)].filter(Boolean).join(' · ')
    const detail = [description, string(args.prompt)].filter(Boolean).join('\n\n')
    const result = Array.isArray(item.contentItems) ? item.contentItems.map((part: unknown) => {
      const block = record(part)
      return block.type === 'text' || block.type === 'inputText' ? string(block.text) : ''
    }).filter(Boolean).join('\n\n') : ''
    const activity = (Array.isArray(item.activity) ? item.activity : []).map((value: unknown, index) => {
      const call = record(value)
      const summary = string(call.summary)
      return {
        id: string(call.id) || `${id}:${index}`, title: string(call.tool) || t('子代理'),
        status: label(callStatuses, call.status), ...(summary ? { detail: summary } : {}),
      }
    })
    const usage = reportedUsage(item.agentUsage)
    return {
      kind: 'subagent', id, toolCall: true, ...(callOutcome && { callOutcome }), title: t('委派给子代理'), status: label(callStatuses, item.status), detail,
      ...(usage ? { usage } : {}),
      ...(item.background === true ? { background: true } : {}),
      ...(string(args.description) ? { name: string(args.description) } : {}),
      ...(string(args.subagent_type) ? { role: string(args.subagent_type) } : {}),
      ...(result ? { result } : {}),
      ...(activity.length ? { activity } : {}),
    }
  }
}
