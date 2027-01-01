import { Bot, FileText, Globe, Image as ImageIcon, ListChecks, Plug, Search } from 'lucide-react'
import { isRasterImagePath, toolStepKind, type ItemView } from '@qn/codex-client'

/** 按工具种类区分图标，一组步骤里不看名称也能分清读取、搜索和网页。两端共用。 */
export function ToolKindIcon({ item, className }: { item: Extract<ItemView, { kind: 'other' }>; className?: string }) {
  const kind = toolStepKind(item)
  const image = item.type === 'imageView' || item.type === 'imageGeneration' || (kind === 'read' && isRasterImagePath(item.toolDetails?.target ?? ''))
  const Icon = image ? ImageIcon : kind === 'read' ? FileText : kind === 'search' ? Search : kind === 'web' ? Globe
    : kind === 'mcp' ? Plug : kind === 'subagent' ? Bot : ListChecks
  return <Icon size={14} className={className} aria-hidden />
}
