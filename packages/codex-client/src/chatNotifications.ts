import { AGENT_CAPABILITIES } from '../../protocol/src/agents'
import { t } from '../../protocol/src/i18n'
import { isJsonRpcRequest } from '../../protocol/src/jsonrpc'
import { mcpFormFields } from '../../protocol/src/mcpForm'
import { isAgentKind, type AgentKind } from '../../protocol/src/messages'
import { agentInteractionFields } from '../../protocol/src/remoteAgent'
import { agentLabel } from './agentLabels'
import { parseAsyncQuestions } from './asyncQuestions'
import { asRecord, threadIdFrom, turnIdFrom } from './conversationPayload'
import { ELICITATION_METHOD } from './elicitation'
import { subagentThreadMetadata } from './subagents'
import { USER_INPUT_METHOD } from './userInput'

type Outcome = 'done' | 'failed' | 'permission' | 'question' | 'auth' | 'attention'

// 通知可能出现在锁屏上，正文只使用固定文案和 Agent 名，不带项目路径、消息正文或命令。
// 桌面端另外用对话标题作通知标题，由调用方提供。
function notificationText(agent: AgentKind | undefined, outcome: Outcome): string {
  const name = { agent: agent ? agentLabel(agent) : t('终端 Agent') }
  switch (outcome) {
    case 'done': return t('{agent} 已完成本轮任务', name)
    case 'failed': return t('{agent} 运行出错，本轮已停止', name)
    case 'permission': return t('{agent} 等待你审批', name)
    case 'question': return t('{agent} 等待你回答', name)
    case 'auth': return t('{agent} 需要登录', name)
    case 'attention': return t('{agent} 需要你处理', name)
  }
}

type TerminalState = { state: string; outcome?: Outcome }

function terminalState(raw: unknown): TerminalState {
  const status = asRecord(raw)
  if (!status || typeof status.state !== 'string') return { state: '' }
  const { state, kind } = status
  // 重复的完成不提醒，但要与新完成区分：其后真正结束的一轮仍需提醒。
  if (state === 'done') return status.repeat ? { state: 'done:repeat' } : { state, outcome: 'done' }
  if (state === 'error') return { state, outcome: 'failed' }
  if (state !== 'blocked') return { state }
  const outcome = kind === 'permission' || kind === 'question' || kind === 'auth' ? kind : 'attention'
  return { state: `blocked:${outcome}`, outcome }
}

type TerminalSnapshot = { termId: string; status?: unknown; agent?: { kind: AgentKind } | undefined }

const LIMIT = 512

function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > LIMIT) map.delete(map.keys().next().value!)
}

export function createChatNotifications() {
  const recent = new Map<string, string>()
  const subagents = new Map<string, true>()
  const terminals = new Map<string, { state: string; agent?: AgentKind | undefined }>()
  function changed(key: string, value: string): boolean {
    if (recent.get(key) === value) return false
    remember(recent, key, value)
    return true
  }

  function agentEvent(desktopId: string, raw: unknown): string | null {
    const event = asRecord(raw)
    if (!event || typeof event.targetId !== 'string') return null
    const msg = asRecord(event.msg)
    if (!msg || typeof msg.method !== 'string') return null
    const { method } = msg
    if (method === 'thread/started') {
      // 回放里的也要记下：重连后子代理才结束时仍能认出。
      const thread = asRecord(asRecord(msg.params)?.thread)
      if (thread && typeof thread.id === 'string' && subagentThreadMetadata(thread)) {
        remember(subagents, JSON.stringify([desktopId, event.targetId, thread.id]), true)
      }
      return null
    }
    if (event.replay || typeof event.seq !== 'number') return null
    if (method !== 'turn/completed' && method !== 'item/completed' && !agentInteractionFields(method)) return null
    const params = asRecord(msg.params)
    const agent = event.agent ?? 'codex'
    if (!params || !isAgentKind(agent)) return null
    const threadId = threadIdFrom(params)
    if (!threadId) return null
    const turnId = turnIdFrom(params)
    let id: string | number
    let outcome: Outcome
    if (method === 'turn/completed') {
      const status = asRecord(params.turn)?.status
      if (!turnId || (status !== 'completed' && status !== 'failed')) return null
      // 子代理结束后由主对话继续汇总，只在主对话结束时提醒。
      if (subagents.has(JSON.stringify([desktopId, event.targetId, threadId]))) return null
      id = turnId
      outcome = status === 'completed' ? 'done' : 'failed'
    } else if (method === 'item/completed') {
      const item = asRecord(params.item)
      if (!AGENT_CAPABILITIES[agent].asyncQuestions || item?.type !== 'agentMessage' ||
        typeof item.id !== 'string' || !parseAsyncQuestions(item.id, item.questions).length) return null
      id = item.id
      outcome = 'question'
    } else {
      if (!isJsonRpcRequest(msg)) return null
      const question = method === USER_INPUT_METHOD || (method === ELICITATION_METHOD && !!mcpFormFields(params)?.length)
      if (!question && !AGENT_CAPABILITIES[agent].approvals) return null
      id = msg.id
      outcome = question ? 'question' : 'permission'
    }
    const key = JSON.stringify([desktopId, event.targetId, agent, threadId, turnId, method, id])
    return changed(key, outcome) ? notificationText(agent, outcome) : null
  }

  /** 用终端列表校准当前状态：列表里已有的结果不是新事件，离线期间的变化也不补发。 */
  function syncTerminals(desktopId: string, targetId: string, list: readonly TerminalSnapshot[]): void {
    for (const { termId, status, agent } of list) {
      const key = JSON.stringify([desktopId, targetId, termId])
      remember(terminals, key, { state: terminalState(status).state, agent: agent?.kind ?? terminals.get(key)?.agent })
    }
  }

  // 同一终端的目录、队列和后台任务变化也会重发当前状态，只在状态真正变化时提醒。
  function terminalEvent(desktopId: string, targetId: string, raw: unknown): string | null {
    const event = asRecord(raw)
    if (!event || typeof event.termId !== 'string' || typeof asRecord(event.status)?.state !== 'string') return null
    const key = JSON.stringify([desktopId, targetId, event.termId])
    const previous = terminals.get(key)
    const kind = asRecord(event.agent)?.kind
    const agent = isAgentKind(kind) ? kind : previous?.agent
    const { state, outcome } = terminalState(event.status)
    remember(terminals, key, { state, agent })
    if (!outcome || previous?.state === state) return null
    // 没见过之前的状态时，结果可能早已产生，只是因切换视图、排队等原因重发。待处理事项仍在等用户，照常提醒。
    if (!previous && (outcome === 'done' || outcome === 'failed')) return null
    return notificationText(agent, outcome)
  }

  return { agentEvent, terminalEvent, syncTerminals }
}
