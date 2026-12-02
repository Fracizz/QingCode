import { createAgentAuthCache, readAgentAuthStatus } from '@qn/codex-client'
import type { AgentKind, TargetStateEvent } from '@qn/protocol'
import { configuredAgentRuntime } from '../../../shared/agentOpenConfig'
import { useTargets } from '../store/targets'
import { call } from './backend'

// 连接状态被替换后，旧连接的状态不能用于新连接。
const connectionCaches = new WeakMap<TargetStateEvent, ReturnType<typeof createAgentAuthCache>>()

export function queryAgentAuth(targetId: string, agent: AgentKind, preferences: { path?: string | null; configDir?: string | null }, provider?: string, refresh = false) {
  const params = { agent, ...configuredAgentRuntime(agent, preferences), ...(provider ? { provider } : {}) }
  const request = () => call('server.req', { targetId, method: 'agent.authStatus', params: refresh ? { ...params, force: true } : params })
  const connection = useTargets.getState().states[targetId]
  if (connection?.state !== 'ready') return readAgentAuthStatus(request)
  let read = connectionCaches.get(connection)
  if (!read) {
    read = createAgentAuthCache()
    connectionCaches.set(connection, read)
  }
  return read(JSON.stringify([targetId, params]), request, refresh)
}
