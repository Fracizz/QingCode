import { t } from '../../protocol/src/i18n'
import type { ItemView } from './conversationState'
import { isAbsolutePath, normalizePath, projectPathKey } from './fileLocations'

/** 工具步骤的种类。命令、改文件和思考由条目类型决定，其余按工具名归类。 */
export type ToolStepKind = 'read' | 'search' | 'web' | 'command' | 'edit' | 'mcp' | 'subagent' | 'reasoning' | 'other'
export type ToolStepCounts = Record<ToolStepKind, number>

/** 三种 Agent 的内置工具名，统一按小写比较。 */
const NAMED_TOOLS: ReadonlyMap<string, ToolStepKind> = new Map([
  ...['read', 'notebookread'].map((name) => [name, 'read'] as const),
  ...['grep', 'glob', 'ls', 'find', 'lsp', 'toolsearch'].map((name) => [name, 'search'] as const),
  ...['websearch', 'webfetch', 'web_search', 'web_fetch'].map((name) => [name, 'web'] as const),
  ...['agent', 'task'].map((name) => [name, 'subagent'] as const),
])

export function toolStepKind(item: Extract<ItemView, { kind: 'other' }>): ToolStepKind {
  if (item.type === 'webSearch') return 'web'
  if (item.type === 'imageView') return 'read'
  const name = (item.toolDetails?.name ?? item.summary).toLowerCase()
  if (item.type === 'mcpToolCall' || name.startsWith('mcp__')) return 'mcp'
  return NAMED_TOOLS.get(name) ?? 'other'
}

/** Codex 内置工具只有类型名，显示成可读的名称，其他工具沿用自己的名称。 */
export function toolStepName(item: Extract<ItemView, { kind: 'other' }>): string {
  switch (item.type) {
    case 'webSearch': return t('搜索网页')
    case 'imageView': return t('查看图片')
    case 'imageGeneration': return t('生成图片')
    default: return item.toolDetails?.name ?? item.type
  }
}

/** 按种类统计步骤。同一文件分几次读取只算一个文件。 */
export function countToolSteps(items: readonly ItemView[]): ToolStepCounts {
  const counts: ToolStepCounts = {
    read: 0, search: 0, web: 0, command: 0, edit: 0, mcp: 0, subagent: 0, reasoning: 0, other: 0,
  }
  const files = new Set<string>()
  for (const item of items) {
    switch (item.kind) {
      case 'command':
        if (!item.explore) {
          counts.command++
          break
        }
        for (const path of item.explore.reads) files.add(projectPathKey(path) || path)
        counts.search += item.explore.searches
        break
      case 'fileChange': counts.edit += Math.max(1, item.changes.length); break
      case 'reasoning': counts.reasoning++; break
      case 'subagent': counts.subagent++; break
      case 'other': {
        const kind = toolStepKind(item)
        const target = item.toolDetails?.target
        if (kind === 'read' && target) files.add(projectPathKey(target) || target)
        else counts[kind]++
        break
      }
      default: counts.other++
    }
  }
  counts.read += files.size
  return counts
}

// 单数单独成词条，英文才能用正确的单复数。
/** 命令、失败和改动以外的步骤说明。摘要只有一行，接在它们后面，宽度不够时先省略这部分。 */
export function toolStepLabels({ read, search, web, mcp, subagent, other }: ToolStepCounts): string[] {
  return [
    ...(read ? [read === 1 ? t('读取了 1 个文件') : t('读取了 {count} 个文件', { count: read })] : []),
    ...(search ? [search === 1 ? t('搜索了 1 次') : t('搜索了 {count} 次', { count: search })] : []),
    ...(web ? [web === 1 ? t('查阅了 1 次网页') : t('查阅了 {count} 次网页', { count: web })] : []),
    ...(mcp ? [mcp === 1 ? t('调用了 1 次 MCP 工具') : t('调用了 {count} 次 MCP 工具', { count: mcp })] : []),
    ...(subagent ? [subagent === 1 ? t('委派了 1 个子代理') : t('委派了 {count} 个子代理', { count: subagent })] : []),
    ...(other ? [other === 1 ? t('1 个其他步骤') : t('{count} 个其他步骤', { count: other })] : []),
  ]
}

/** 工具操作的对象。项目内的路径只显示相对部分。 */
export function toolTargetLabel(target: string | undefined, cwd: string | undefined): string | undefined {
  if (!target || !cwd || !isAbsolutePath(target)) return target
  const root = projectPathKey(cwd)
  const path = normalizePath(target)
  return root && projectPathKey(path).startsWith(`${root}/`) ? path.slice(normalizePath(cwd).replace(/[\\/]+$/, '').length + 1) : target
}
