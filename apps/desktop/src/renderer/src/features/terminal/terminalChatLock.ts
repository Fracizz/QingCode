// 终端对话在对话页里的只读状态：会话属于终端里的官方 CLI，对话页只用于阅读记录，
// 避免与 CLI 同写一个会话；CLI 已退出时由用户选择回到终端续接，或改在对话中继续。
import { AGENT_CAPABILITIES, type AgentKind } from '@qn/protocol'
import { threadKey } from '../../lib/threads'
import { useThreadPrefs } from '../../store/threadPrefs'
import { useAgentTerminalLink } from './agentTerminals'

export type TerminalChatLock = { state: 'live'; termId: string } | { state: 'exited' } | null

/** live：CLI 仍在终端里运行；exited：会话来自终端、CLI 已退出；null：普通对话。 */
export function terminalChatLock(input: { terminalMode: boolean; ranInTerminal: boolean; termId?: string | null }): TerminalChatLock {
  if (!input.terminalMode) return null
  if (input.termId) return { state: 'live', termId: input.termId }
  return input.ranInTerminal ? { state: 'exited' } : null
}

export function useTerminalChatLock(targetId: string | null, agent: AgentKind, threadId: string | null): TerminalChatLock {
  const link = useAgentTerminalLink(targetId ?? '', agent, threadId ?? '')
  const ranInTerminal = useThreadPrefs((state) => targetId && threadId
    ? state.byTarget[targetId]?.terminal?.[threadKey(agent, threadId)] === true : false)
  if (!targetId || !threadId) return null
  return terminalChatLock({ terminalMode: AGENT_CAPABILITIES[agent].terminalMode, ranInTerminal, termId: link?.termId })
}
