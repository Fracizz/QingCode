import { readAgentAuthStatus } from '@qn/codex-client'
import type { AgentKind } from '@qn/protocol'
import { configuredAgentRuntime } from '../../../shared/agentOpenConfig'
import { call } from './backend'

export function queryAgentAuth(targetId: string, agent: AgentKind, preferences: { path?: string | null; configDir?: string | null }, provider?: string) {
  return readAgentAuthStatus(() => call('server.req', {
    targetId,
    method: 'agent.authStatus',
    params: { agent, ...configuredAgentRuntime(agent, preferences), ...(provider ? { provider } : {}) },
  }))
}
