import { getLocale, t } from '../../protocol/src/i18n'
import type { AgentKind } from '../../protocol/src/messages'
import type { ContextBreakdown } from './contextBreakdown'
import type { ItemView, ThreadView } from './conversation'
import type { TerminalChatState } from './terminalChat'

export type ContextUsage = {
  percent: number
  used: number
  window: number
  /** 按自动压缩窗口计算且小于模型完整窗口时，另给出后者。 */
  modelWindow?: number
}

export type EstimatedTurnUsage = { tokens: number }

/** Claude 和 pi 上报单轮统计，工具调用可使一轮包含多次模型请求。 */
export function estimatedTurnUsage(value: unknown): EstimatedTurnUsage | null {
  if (typeof value !== 'object' || value === null) return null
  const usage = value as { estimated?: unknown; last?: { totalTokens?: unknown } }
  if (usage.estimated !== true) return null
  const tokens = nonnegative(usage.last?.totalTokens)
  return tokens === null ? null : { tokens }
}

function nonnegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * 缺少本轮 token 数或上下文窗口时无法估计占用。
 * 有自动压缩窗口时与 Claude CLI 状态栏口径一致：输入 token（含缓存）除以自动压缩窗口。
 */
export function contextUsage(value: unknown): ContextUsage | null {
  if (typeof value !== 'object' || value === null) return null
  const usage = value as { modelContextWindow?: unknown; autoCompactWindow?: unknown; last?: { totalTokens?: unknown; inputTokens?: unknown } }
  const compactWindow = nonnegative(usage.autoCompactWindow)
  const window = compactWindow || usage.modelContextWindow
  const used = compactWindow ? nonnegative(usage.last?.inputTokens) ?? usage.last?.totalTokens : usage.last?.totalTokens
  if (typeof window !== 'number' || !Number.isFinite(window) || window <= 0
    || typeof used !== 'number' || !Number.isFinite(used) || used < 0) return null
  const modelWindow = nonnegative(usage.modelContextWindow)
  return { used, window, percent: Math.min(100, Math.round((used / window) * 100)),
    ...(modelWindow !== null && modelWindow > window ? { modelWindow } : {}) }
}

type UsageReport = Partial<Record<'totalTokens' | 'inputTokens' | 'cachedInputTokens' | 'cacheWriteInputTokens' | 'outputTokens' | 'reasoningOutputTokens', unknown>>

function usageRows(snapshot?: UsageReport) {
  return [
    { label: t('输入'), count: nonnegative(snapshot?.inputTokens), included: false },
    { label: t('其中缓存命中'), count: nonnegative(snapshot?.cachedInputTokens), included: true },
    { label: t('其中缓存写入'), count: nonnegative(snapshot?.cacheWriteInputTokens), included: true },
    { label: t('输出'), count: nonnegative(snapshot?.outputTokens), included: false },
    { label: t('其中推理'), count: nonnegative(snapshot?.reasoningOutputTokens), included: true },
  ].flatMap(({ label, count, included }) => count === null || (included && count === 0)
    ? [] : [{ label, count, included }])
}

function cacheRate(snapshot?: UsageReport) {
  const input = nonnegative(snapshot?.inputTokens)
  const hit = nonnegative(snapshot?.cachedInputTokens)
  return input && hit !== null && hit <= input ? `${(100 * hit / input).toFixed(1)}%` : null
}

function recentReport(value: unknown, agent: AgentKind, usage: ContextUsage | null) {
  const report = typeof value === 'object' && value !== null
    ? value as { last?: UsageReport; total?: UsageReport; sessionUsage?: UsageReport; estimated?: unknown }
    : undefined
  // pi 的窗口占用来自单独的读数，分项依然是整轮用量。
  const snapshot = agent === 'pi' && usage ? report?.total : report?.last
  return { report, snapshot }
}

/** 悬停只读已有用量，不请求分类，也不遍历会话历史。 */
export function contextPreviewRows(value: unknown, agent: AgentKind) {
  const { snapshot } = recentReport(value, agent, contextUsage(value))
  return usageRows({
    inputTokens: snapshot?.inputTokens, cachedInputTokens: snapshot?.cachedInputTokens, outputTokens: snapshot?.outputTokens,
  })
}

/**
 * 用量面板只列上下文概览、一组 Token 用量和一组工具调用。
 * 逐次上报的明细在桌面圆环的悬停卡中查看。
 */
export function contextUsageDetails(value: unknown, agent: AgentKind, thread?: ThreadView, terminal?: TerminalChatState,
  breakdown?: ContextBreakdown | null) {
  const reported = contextUsage(value)
  // 中断或刚恢复的对话可能只上报零值或缺少窗口，此时用占用构成的合计补上概览。
  const measured = reported?.used ? null : breakdownUsage(breakdown)
  const usage = measured ?? reported
  const compactAt = breakdown?.compactAt
  const { report, snapshot } = recentReport(value, agent, reported)
  // 只有 Codex 的 total 是整段对话累计。Claude 和 pi 的 total 可能仅覆盖一轮。
  const cumulative = agent === 'codex' ? report?.total : report?.sessionUsage ?? thread?.sessionUsage
  const session = !terminal && cumulative && typeof cumulative === 'object' ? cumulative as UsageReport : undefined
  const partial = terminal ? !!terminal.hasEarlier : !!thread?.historyCursor
  return {
    overview: usage && {
      ...usage,
      compactMark: !terminal && compactAt && compactAt.window === usage.window ? {
        percent: compactAt.tokens / usage.window * 100,
        label: t('自动压缩阈值 {count}', { count: formatContextWindowTokens(compactAt.tokens) }),
      } : null,
      estimated: !!measured || report?.estimated === true,
    },
    // 没有对话累计时退回最近一次上报，例如 Claude 终端聊天。只有总数且概览已显示时不重复列出。
    tokens: tokenSection(t('对话累计用量'), session)
      ?? (reported && !usageRows(snapshot).length ? null : tokenSection(agent === 'pi' ? t('最近一轮用量') : t('最近上报用量'), snapshot)),
    // 历史可能只加载了最后几页，标题注明范围，不当作对话总数。
    tools: toolUsage(terminal?.items ?? thread?.items ?? [], agent, partial ? t('工具调用（已加载部分）') : t('工具调用')),
  }
}

function breakdownUsage(breakdown?: ContextBreakdown | null): ContextUsage | null {
  const used = breakdown?.used.reduce((sum, { tokens }) => sum + tokens, 0)
  if (!breakdown?.window || !used) return null
  return { used, window: breakdown.window, percent: Math.min(100, Math.round(used / breakdown.window * 100)) }
}

/** 全为零的上报没有参考价值，不占一行。 */
function tokenSection(title: string, report: UsageReport | undefined) {
  const tokens = nonnegative(report?.totalTokens)
  const rows = usageRows(report)
  if (!tokens && !rows.some(({ count }) => count > 0)) return null
  return { title, tokens, rows, cacheRate: cacheRate(report) }
}

type ToolGroup = 'command' | 'fileChange' | 'subagent' | 'builtin' | 'mcp' | 'other'

// 动态调用也可能来自扩展。只认对应 Agent 的已知工具名，其他名称原样列出。
const builtinNames: Record<AgentKind, ReadonlySet<string>> = {
  codex: new Set(),
  claude: new Set([
    'Read', 'NotebookRead', 'Grep', 'Glob', 'LSP', 'ToolSearch', 'WebSearch', 'WebFetch', 'Skill',
    'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'TaskOutput', 'TaskStop',
    'EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion',
  ]),
  pi: new Set(['read', 'grep', 'ls', 'find']),
}

function toolCall(item: ItemView, agent: AgentKind): { group: ToolGroup; name?: string } | undefined {
  if (item.kind === 'command' || item.kind === 'fileChange') return { group: item.kind }
  if (item.kind === 'subagent' && item.toolCall) return { group: 'subagent' }
  if (item.kind !== 'other') return
  switch (item.type) {
    case 'webSearch': return { group: 'builtin', name: t('网页搜索') }
    case 'imageView': return { group: 'builtin', name: t('查看图片') }
    case 'imageGeneration': return { group: 'builtin', name: t('生成图片') }
    case 'mcpToolCall':
    case 'dynamicToolCall': {
      const name = item.toolDetails?.name || item.summary
      if (item.type === 'mcpToolCall' || name.startsWith('mcp__')) return { group: 'mcp', name }
      if (agent === 'claude' && (name === 'Agent' || name === 'Task')) return { group: 'subagent', name }
      return { group: builtinNames[agent].has(name) ? 'builtin' : 'other', name }
    }
  }
}

/** 每条调用只归入一类。命令内的读写、修改的文件个数和回放的完成事件都不增加调用次数。 */
function toolUsage(items: ItemView[], agent: AgentKind, title: string) {
  // 回放里可能同时有开始和完成的条目，保留首次出现顺序和最后一次状态。
  const calls = new Map<string, { group: ToolGroup; name?: string; status?: string }>()
  for (const item of items) {
    const call = toolCall(item, agent)
    if (!call) continue
    const status = item.kind === 'subagent' ? item.callOutcome : 'status' in item ? item.status : undefined
    calls.set(item.id, { ...call, status })
  }
  if (!calls.size) return null
  let failed = 0
  let interrupted = 0
  const groups = new Map<ToolGroup, { count: number; names: Map<string, number> }>()
  for (const { group, name, status } of calls.values()) {
    if (status === 'interrupted') interrupted++
    else if (status === 'failed') failed++
    const row = groups.get(group) ?? { count: 0, names: new Map<string, number>() }
    row.count++
    if (name) row.names.set(name, (row.names.get(name) ?? 0) + 1)
    groups.set(group, row)
  }
  const labels: Record<ToolGroup, string> = {
    command: t('命令执行'), fileChange: t('文件修改'), subagent: t('子代理'),
    builtin: t('内置工具'), mcp: t('MCP 工具'), other: t('其余工具'),
  }
  const rows = [...groups].map(([group, { count, names }]) => ({
    label: labels[group], count,
    details: [...names].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count),
  })).sort((a, b) => b.count - a.count)
  const summary = [
    formatTokenCount(calls.size),
    failed && t('失败 {count}', { count: formatTokenCount(failed) }),
    interrupted && t('中断 {count}', { count: formatTokenCount(interrupted) }),
  ].filter(Boolean).join(' · ')
  return { title, total: calls.size, summary, rows }
}

export function formatTokenCount(value: number): string {
  return value.toLocaleString(getLocale() === 'zh' ? 'zh-CN' : 'en-US')
}

const contextTokenFormatter = new Intl.NumberFormat('en-US', {
  useGrouping: false, minimumFractionDigits: 2, maximumFractionDigits: 2,
})

export function formatContextWindowTokens(value: number): string {
  // 对话用量统一从 K 起步，避免少量非零用量被舍入成零。
  if (value > 0 && value < 5) return '<0.01 K'
  if (value >= 1_000_000_000) return `${contextTokenFormatter.format(value / 1_000_000_000)} B`
  if (value >= 1_000_000) return `${contextTokenFormatter.format(value / 1_000_000)} M`
  return `${contextTokenFormatter.format(value / 1000)} K`
}

/** 缩写 token 数：中文按万、亿进位，英文按 K、M、B。 */
export function formatTokens(value: number): string {
  return new Intl.NumberFormat(getLocale() === 'en' ? 'en-US' : 'zh-CN', {
    notation: 'compact', maximumFractionDigits: 2,
  }).format(value)
}
