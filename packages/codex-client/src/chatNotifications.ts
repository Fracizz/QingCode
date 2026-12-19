import { AGENT_CAPABILITIES } from '../../protocol/src/agents'
import { t } from '../../protocol/src/i18n'
import { isJsonRpcRequest } from '../../protocol/src/jsonrpc'
import { mcpFormFields } from '../../protocol/src/mcpForm'
import { isAgentKind } from '../../protocol/src/messages'
import { agentInteractionFields } from '../../protocol/src/remoteAgent'
import { agentLabel } from './agentLabels'
import { parseAsyncQuestions } from './asyncQuestions'
import { asRecord, threadIdFrom, turnIdFrom } from './conversationPayload'
import { ELICITATION_METHOD } from './elicitation'
import { USER_INPUT_METHOD } from './userInput'

// 通知可能出现在锁屏上，正文只使用固定文案和 Agent 名，不带项目路径、消息正文或命令。
// 桌面端另外用对话标题作通知标题，由调用方提供。
function terminalStatusText(state: unknown, kind?: unknown): string | null {
  if (state === 'done') return t('本轮对话已完成')
  if (state === 'error') return t('本轮对话执行失败')
  if (state !== 'blocked') return null
  if (kind === 'permission') return t('等待审批')
  if (kind === 'question') return t('等待回答')
  return t('需要你处理')
}

export function createChatNotifications() {
  const recent = new Map<string, string>()
  function changed(key: string, value: string): boolean {
    if (recent.get(key) === value) return false
    recent.delete(key)
    recent.set(key, value)
    if (recent.size > 512) recent.delete(recent.keys().next().value!)
    return true
  }

  function agentEvent(desktopId: string, raw: unknown): string | null {
    const event = asRecord(raw)
    if (!event || event.replay || typeof event.seq !== 'number' || typeof event.targetId !== 'string') return null
    const msg = asRecord(event.msg)
    if (!msg || typeof msg.method !== 'string') return null
    const { method } = msg
    if (method !== 'turn/completed' && method !== 'item/completed' && !agentInteractionFields(method)) return null
    const params = asRecord(msg.params)
    const agent = event.agent ?? 'codex'
    if (!params || !isAgentKind(agent)) return null
    const threadId = threadIdFrom(params)
    if (!threadId) return null
    const turnId = turnIdFrom(params)
    let id: string | number
    let text: string
    if (method === 'turn/completed') {
      const status = asRecord(params.turn)?.status
      if (!turnId || (status !== 'completed' && status !== 'failed')) return null
      id = turnId
      text = status === 'completed' ? t('本轮对话已完成') : t('本轮对话执行失败')
    } else if (method === 'item/completed') {
      const item = asRecord(params.item)
      if (!AGENT_CAPABILITIES[agent].asyncQuestions || item?.type !== 'agentMessage' ||
        typeof item.id !== 'string' || !parseAsyncQuestions(item.id, item.questions).length) return null
      id = item.id
      text = t('等待回答')
    } else {
      if (!isJsonRpcRequest(msg)) return null
      const question = method === USER_INPUT_METHOD || (method === ELICITATION_METHOD && !!mcpFormFields(params)?.length)
      if (!question && !AGENT_CAPABILITIES[agent].approvals) return null
      id = msg.id
      text = question ? t('等待回答') : t('等待审批')
    }
    const key = JSON.stringify([desktopId, event.targetId, agent, threadId, turnId, method, id])
    return changed(key, text) ? `${agentLabel(agent)} · ${text}` : null
  }

  // 同一终端的目录、队列和后台任务变化也会重发当前状态。
  function terminalEvent(desktopId: string, targetId: string, raw: unknown): string | null {
    const event = asRecord(raw)
    const status = asRecord(event?.status)
    if (!event || typeof event.termId !== 'string' || !status || typeof status.state !== 'string') return null
    const key = JSON.stringify([desktopId, targetId, event.termId])
    const text = terminalStatusText(status.state, status.kind)
    if (!changed(key, text ?? status.state) || !text) return null
    return `${t('终端')} · ${text}`
  }

  return { agentEvent, terminalEvent }
}
