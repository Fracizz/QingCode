import type { AgentKind } from '../../../shared/backendApi'
import { agentLabel } from '../lib/agents'
import { AGENT_MARKS } from './agentMarks'
import piLogo from './pi-logo.svg'

export function AgentIcon({
  agent,
  size = 12,
  label = false,
  className = '',
}: {
  agent: AgentKind
  size?: number
  label?: boolean
  className?: string
}) {
  const mark = agent === 'pi' ? null : AGENT_MARKS[agent]
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 ${className}`} data-qn-tip={agentLabel(agent)}>
      {mark ? (
        <svg width={size} height={size} viewBox={mark.viewBox} style={{ fill: mark.fill }} aria-hidden="true">
          <path d={mark.path} />
        </svg>
      ) : (
        // 官方 SVG 的透明留白较宽，放大图形以匹配同排图标的视觉尺寸。
        <img src={piLogo} width={size} height={size} className="scale-150" alt="" draggable={false} />
      )}
      {label && <span className="text-ui-xs text-qn-muted">{agentLabel(agent)}</span>}
    </span>
  )
}
