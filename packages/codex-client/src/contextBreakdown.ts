import { t } from '../../protocol/src/i18n'
import type { CodexRpcLike } from './api'
import { basename, dirname } from './fileLocations'

type ContextPart = { name: string; tokens: number }
export type ContextCategory = ContextPart & {
  id: string
  /** 内容分类相对窗口上限，Token 分类相对最近上报的总数。 */
  percent: number | null
  /** 占用最多的几项，例如各个 MCP 服务或记忆文件。label 用于显示，name 是完整名称。 */
  details: (ContextPart & { label: string })[]
}
export type ContextBreakdown = {
  /** 按 Token 分项展示时，标题说明统计范围，与 SDK 的窗口构成区分。 */
  usageTitle?: string
  /** 只有同一窗口的进度条可以使用此刻度。 */
  compactAt?: { window: number; tokens: number }
  /** 从多到少排列。 */
  used: ContextCategory[]
  /** 自动压缩前预留、不能用于对话的部分。 */
  reserved: number
  /** 按需加载、尚未占用窗口的工具说明。 */
  deferred: number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const tokenCount = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0

/** 分类名称由 Agent 给出英文，按稳定的 id 显示。新版本增加的分类保留原名。 */
function categoryLabel(id: string, name: string): string {
  switch (id) {
    case 'messages': return t('对话消息')
    case 'system_prompt': return t('系统提示词')
    case 'system_tools': return t('内置工具')
    case 'mcp_tools': return t('MCP 工具')
    case 'mcp_instructions': return t('MCP 服务说明')
    case 'memory_files': return t('记忆文件')
    case 'skills': return t('技能说明')
    case 'custom_agents': return t('自定义子代理')
    default: return name || id
  }
}

/** 记忆文件常常同名，带上所在目录才分得清是哪一份。 */
const fileLabel = (path: string): string => [basename(dirname(path)), basename(path)].filter(Boolean).join('/')

function parts(id: string, value: unknown): ContextCategory['details'] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    const tokens = isRecord(entry) ? tokenCount(entry.tokens) : 0
    if (!tokens || !isRecord(entry) || typeof entry.name !== 'string' || !entry.name) return []
    return [{ name: entry.name, label: id === 'memory_files' ? fileLabel(entry.name) : entry.name, tokens }]
  })
}

export function parseContextBreakdown(value: unknown): ContextBreakdown | null {
  if (!isRecord(value) || value.available !== true || !Array.isArray(value.categories)) return null
  const window = tokenCount(value.window)
  const result: ContextBreakdown = { used: [], reserved: 0, deferred: 0 }
  const threshold = value.autoCompactThreshold
  if (typeof threshold === 'number' && Number.isSafeInteger(threshold) && threshold > 0 && threshold < window) {
    result.compactAt = { window, tokens: threshold }
  }
  for (const entry of value.categories) {
    if (!isRecord(entry)) continue
    const tokens = tokenCount(entry.tokens)
    if (!tokens) continue
    if (entry.kind === 'buffer') result.reserved += tokens
    else if (entry.kind === 'deferred') result.deferred += tokens
    else if (entry.kind === 'used') {
      const id = typeof entry.id === 'string' ? entry.id : ''
      const name = typeof entry.name === 'string' ? entry.name : ''
      if (!id && !name) continue
      result.used.push({ id: id || name, name: categoryLabel(id, name), tokens, details: parts(id, entry.details),
        percent: window ? tokens / window * 100 : null })
    }
  }
  result.used.sort((a, b) => b.tokens - a.tokens)
  return result.used.length || result.compactAt ? result : null
}

/** 会话进程没有运行、Agent 不支持或目标服务较旧时返回 null，界面不显示分类。 */
export async function readContextBreakdown(rpc: CodexRpcLike, threadId: string): Promise<ContextBreakdown | null> {
  try {
    return parseContextBreakdown(await rpc.request('qingcode/contextUsage/read', { threadId }))
  } catch {
    return null
  }
}

/** 占比不足 0.1% 时也说明它确实占用了窗口。 */
export function formatContextPercent(percent: number): string {
  if (percent > 0 && percent < 0.1) return '<0.1%'
  return `${percent < 10 ? percent.toFixed(1) : Math.round(percent)}%`
}
