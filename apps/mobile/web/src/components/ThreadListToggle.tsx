import { t } from '@qn/codex-client'
import { ChevronDown } from 'lucide-react'

export function ThreadListToggle({ label, count, expanded, controls, onToggle }: {
  label: string
  count: number
  expanded: boolean
  controls: string
  onToggle: () => void
}) {
  return (
    <button type="button" className="qn-thread-list-toggle" aria-expanded={expanded} aria-controls={controls}
      aria-label={t('{label}，{count} 个对话', { label, count })} onClick={onToggle}>
      <span>{label}</span>
      <span className="qn-group-count">{count}</span>
      <ChevronDown size={18} aria-hidden />
    </button>
  )
}
