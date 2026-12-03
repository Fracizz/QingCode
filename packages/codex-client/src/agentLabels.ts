import { t } from '../../protocol/src/i18n'
import type { AgentKind } from '../../protocol/src/messages'

export const AGENT_LABELS: Readonly<Record<AgentKind, string>> = {
  codex: 'Codex',
  claude: 'Claude',
  pi: 'Pi',
}

export function agentLabel(agent: AgentKind): string {
  return AGENT_LABELS[agent]
}

export function agentPlaceholder(agent: AgentKind): string {
  return t('和 {agent} 一起工作', { agent: agentLabel(agent) })
}
