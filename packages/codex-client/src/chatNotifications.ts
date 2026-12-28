import { AGENT_CAPABILITIES } from '../../protocol/src/agents'
import { t } from '../../protocol/src/i18n'
import { isJsonRpcRequest } from '../../protocol/src/jsonrpc'
import { mcpFormFields } from '../../protocol/src/mcpForm'
import { isAgentKind, type AgentKind, type NotificationSnapshot, type ThreadAttentionEntry } from '../../protocol/src/messages'
import { agentInteractionFields } from '../../protocol/src/remoteAgent'
import { agentLabel } from './agentLabels'
import { asyncQuestionAnswerState, asyncQuestionReply, parseAsyncQuestions } from './asyncQuestions'
import { asRecord, threadIdFrom, turnIdFrom } from './conversationPayload'
import { ELICITATION_METHOD } from './elicitation'
import { subagentThreadMetadata } from './subagents'
import { planApproval } from './planMode'
import type { ThreadView } from './conversationState'
import { parseUserInputQuestions, USER_INPUT_METHOD, type UserInputQuestion } from './userInput'

/** qn notify 的标题和正文仅在应用内展示，系统通知不拼入外部输入。 */
export function agentReminder(payload: unknown) {
  const event = asRecord(payload)
  if (typeof event?.body !== 'string') return
  const body = event.body.trim().slice(0, 2000)
  if (!body) return
  const title = typeof event.title === 'string' ? event.title.trim().slice(0, 120) : ''
  return { title, body, notification: t('你有一条新提醒') }
}

type Outcome = 'done' | 'failed' | 'permission' | 'question' | 'auth' | 'attention'

// 通知可能出现在锁屏上，正文只使用固定文案和 Agent 名，不带项目路径、消息正文或命令。
// 桌面端另外用对话标题作通知标题，由调用方提供。
function notificationText(agent: AgentKind | undefined, outcome: Outcome): string {
  const name = { agent: agent ? agentLabel(agent) : t('终端 Agent') }
  switch (outcome) {
    case 'done': return t('{agent} 对话已完成', name)
    case 'failed': return t('{agent} 对话出错了', name)
    case 'permission': return t('{agent} 等你审批', name)
    case 'question': return t('{agent} 等你回答', name)
    case 'auth': return t('{agent} 需要登录', name)
    case 'attention': return t('{agent} 等你处理', name)
  }
}

export const MOBILE_NOTIFICATION_TYPES = ['action', 'question', 'failed', 'done', 'reminder'] as const
export type MobileNotificationType = typeof MOBILE_NOTIFICATION_TYPES[number]

export function mobileNotificationType(outcome: Outcome): MobileNotificationType {
  return outcome === 'auth' || outcome === 'attention' || outcome === 'permission' ? 'action' : outcome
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

type TerminalSnapshot = { termId: string; status?: unknown; alive?: boolean; agent?: { kind: AgentKind; sessionId?: string } }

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
        remember(subagents, JSON.stringify([desktopId, event.targetId, event.agent ?? 'codex', thread.id]), true)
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
      if (subagents.has(JSON.stringify([desktopId, event.targetId, agent, threadId]))) return null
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

export type ChatAddress = { desktopId: string; targetId: string; agent: AgentKind; threadId: string }
export type TerminalAddress = {
  desktopId: string; targetId: string; projectId: string; termId: string; agent?: AgentKind; threadId?: string
}
export type AlertAddress = ChatAddress | TerminalAddress
export type AlertTap = { address: AlertAddress; revision: string; operation: 'open' | 'accept' | 'decline' | 'reply'; text?: string }
export type NotificationGuard = { instance: string; seq: number; raw: string }

type Alert = {
  address: AlertAddress
  revision: string
  seq: number
  outcome: Outcome
  requestId?: string | number
  raw?: string
  instance?: string
  question?: UserInputQuestion
  buttons?: 'approval' | 'reply'
}
type AlertChange =
  | { method: 'notifications.show'; params: { address: AlertAddress; category: MobileNotificationType; revision: string; body: string; buttons?: Alert['buttons'] } }
  | { method: 'notifications.cancel'; params: { address: AlertAddress } | { all: true } }
  | { method: 'notifications.activity'; params: { running: number; pending: number; address?: AlertAddress } }

function addressKey(a: AlertAddress): string {
  return 'termId' in a ? JSON.stringify([a.desktopId, a.targetId, 'term', a.termId])
    : JSON.stringify([a.desktopId, a.targetId, a.agent, a.threadId])
}

function freeText(questions: UserInputQuestion[]): UserInputQuestion | undefined {
  const q = questions[0]
  return questions.length === 1 && q?.isOther && !q.isSecret && !q.multiSelect && !q.inputType ? q : undefined
}

function inlineRequest(msg: Record<string, unknown>, params: Record<string, unknown>): Partial<Alert> {
  // 私密、多题、固定选项、MCP 表单与权限扩大均交给应用内的完整交互。
  const raw = JSON.stringify(msg)
  if (raw.length > 32_768) return {}
  if (msg.method === USER_INPUT_METHOD) {
    const question = freeText(parseUserInputQuestions(params))
    return question && Array.isArray(params.questions) && params.questions.length === 1
      ? { raw, buttons: 'reply', question } : {}
  }
  if (msg.method !== 'item/commandExecution/requestApproval' && msg.method !== 'item/fileChange/requestApproval'
    && msg.method !== 'execCommandApproval' && msg.method !== 'applyPatchApproval') return {}
  if (params.grantRoot || params.permissions || params.additionalPermissions || params.fullAccess ||
    (typeof params.command === 'string' && /^ExitPlanMode\b/.test(params.command))) return {}
  const options = params.availableDecisions
  if (options !== undefined && (!Array.isArray(options) || !options.includes('accept') || !options.includes('decline'))) return {}
  return { raw, buttons: 'approval' }
}

export type AlertResponse =
  | { kind: 'approval'; id: string | number; decision: 'accept' | 'decline'; guard: NotificationGuard }
  | { kind: 'input'; id: string | number; answers: Record<string, string[]>; guard: NotificationGuard }
  | { kind: 'message'; text: string; steer: boolean }

/** 只在原 WebView 仍持有同一份请求且目标机确认序号有效时返回可提交的操作。 */
export function checkedAlertResponse(
  alert: Alert | undefined, tap: AlertTap, view: ThreadView, snapshot: NotificationSnapshot,
  queue?: readonly { text: string }[], dismissed?: readonly string[],
): AlertResponse | undefined {
  if (!alert?.buttons || 'termId' in tap.address || !tap.revision || tap.revision !== alert.revision ||
    addressKey(alert.address) !== addressKey(tap.address) || tap.address.threadId !== view.id ||
    snapshot.through < alert.seq || !snapshot.instance || alert.instance && alert.instance !== snapshot.instance) return
  const text = tap.operation === 'reply' && tap.text && tap.text.length <= 4096 ? tap.text.trim() : ''
  if (alert.requestId !== undefined) {
    const approval = view.pendingApprovals.find((a) => a.requestId === alert.requestId)
    if (!approval || !alert.raw || alert.raw !== JSON.stringify(approval.raw) ||
      !snapshot.requests.includes(alert.seq) || planApproval(view, approval)) return
    const guard = { instance: snapshot.instance, seq: alert.seq, raw: alert.raw }
    if (alert.buttons === 'approval' && (tap.operation === 'accept' || tap.operation === 'decline')) {
      return { kind: 'approval', id: alert.requestId, decision: tap.operation, guard }
    }
    if (text && alert.buttons === 'reply' && alert.question && freeText(approval.questions ?? [])?.id === alert.question.id) {
      return { kind: 'input', id: alert.requestId, answers: { [alert.question.id]: [text] }, guard }
    }
    return
  }
  if (!text || view.pendingApprovals.length || queue?.length || view.items.some((item) => item.kind === 'user' && item.pending)) return
  if (alert.outcome === 'done' && view.status === 'idle' && !view.activeTurnId && snapshot.completed.includes(alert.seq)) {
    return { kind: 'message', text, steer: false }
  }
  if (alert.question && snapshot.questionPending === true) {
    const question = alert.question
    const states = asyncQuestionAnswerState(view.items, queue, dismissed)
    if (states.pending.has(question.id) || states.answered.has(question.id) ||
      !view.items.some((item) => item.kind === 'agent' && JSON.stringify(freeText(item.asyncQuestions ?? [])) === JSON.stringify(question))) return
    return { kind: 'message', text: asyncQuestionReply([question], { [question.id]: [text] }), steer: true }
  }
}

/** 手机通知按配对电脑划分。断开只作废快捷操作，撤下必须看到目标确认、用户打开或关闭通知。 */
export function createMobileChatNotifications(
  send: (change: AlertChange) => void, revision: () => string,
  enabled: (category: MobileNotificationType) => boolean = () => true,
) {
  const messages = createChatNotifications()
  const shown = new Map<string, Alert>()
  const running = new Map<string, AlertAddress>()
  const pending = new Map<string, AlertAddress>()
  const terminals = new Map<string, TerminalAddress>()
  const instances = new Map<string, string>()
  const latest = new Map<string, number>()
  let lastActivity = ''
  const publish = () => {
    const address = pending.values().next().value
    let active = 0
    for (const key of running.keys()) if (!pending.has(key)) active++
    const params = { running: active, pending: pending.size, ...(address ? { address } : {}) }
    const signature = JSON.stringify(params)
    if (signature !== lastActivity) send({ method: 'notifications.activity', params })
    lastActivity = signature
  }
  const cancel = (a: AlertAddress, force = false) => {
    const key = addressKey(a)
    const current = shown.get(key)
    if (!shown.delete(key) && !force) return
    send({ method: 'notifications.cancel', params: { address: current?.address ?? a } })
  }
  // 静音不等于处理完成。仍需跟踪待办，避免丢失计数，但不能再通过旧通知提交。
  const silence = (alert: Alert) => {
    const { address, outcome, seq, revision, instance, requestId } = alert
    const key = addressKey(address)
    if (requestId !== undefined || (outcome === 'question' && !('termId' in address))) {
      remember(shown, key, { address, outcome, seq, revision, instance, requestId })
    } else shown.delete(key)
  }
  const show = (alert: Alert, body: string) => {
    const { address, buttons, revision } = alert
    const category = mobileNotificationType(alert.outcome)
    if (!enabled(category)) {
      cancel(address)
      silence(alert)
      return
    }
    remember(shown, addressKey(address), alert)
    send({ method: 'notifications.show', params: { address, category, revision, body, ...(buttons ? { buttons } : {}) } })
  }
  function agentEvent(desktopId: string, raw: unknown) {
    const body = messages.agentEvent(desktopId, raw)
    const event = asRecord(raw)
    const msg = asRecord(event?.msg)
    const params = asRecord(msg?.params)
    const agent = event?.agent ?? 'codex'
    if (!event || event.replay || !isAgentKind(agent) || typeof event.targetId !== 'string' ||
      typeof event.seq !== 'number' || !msg || !params) return
    const { targetId, seq } = event
    const { method } = msg
    if (!body && method !== 'serverRequest/resolved' && method !== 'turn/started' &&
      method !== 'turn/completed' && method !== 'turn/aborted') return
    const scope = JSON.stringify([desktopId, targetId, agent])
    remember(latest, scope, Math.max(seq, latest.get(scope) ?? 0))
    if (method === 'serverRequest/resolved') {
      for (const { address, requestId } of shown.values()) {
        if ('termId' in address || address.desktopId !== desktopId || address.targetId !== targetId || address.agent !== agent ||
          requestId === undefined || requestId !== (params.requestId ?? params.id) ||
          (params.threadId && address.threadId !== params.threadId)) continue
        cancel(address)
        pending.delete(addressKey(address))
      }
      publish()
      return
    }
    const threadId = threadIdFrom(params)
    if (!threadId) return
    const address = { desktopId, targetId, agent, threadId }
    const key = addressKey(address)
    if (method === 'turn/started' || method === 'turn/aborted' || method === 'turn/completed') {
      if (method === 'turn/started') remember(running, key, address)
      else running.delete(key)
      // 非阻塞提问可跨过轮次结束，等用户回答或目标撤下，不被完成提醒覆盖。
      const previous = shown.get(key)
      if (method === 'turn/completed' && previous && (previous.seq >= seq ||
        (!body && (previous.outcome === 'done' || previous.outcome === 'failed')) ||
        (previous.outcome === 'question' && previous.requestId === undefined && asRecord(params.turn)?.status === 'completed'))) {
        publish()
        return
      }
      pending.delete(key)
      if (!body) cancel(address)
    }
    if (body) {
      const base = { address, revision: revision(), seq, instance: instances.get(scope) }
      if (method === 'turn/completed') {
        const done = asRecord(params.turn)?.status === 'completed'
        show({ ...base, outcome: done ? 'done' : 'failed', ...(done ? { buttons: 'reply' } : {}) }, body)
      } else {
        remember(pending, key, address)
        if (method === 'item/completed') {
          const item = asRecord(params.item)
          const question = freeText(parseAsyncQuestions(String(item?.id), item?.questions))
          show({ ...base, outcome: 'question', ...(question ? { question, buttons: 'reply' } : {}) }, body)
        } else if (isJsonRpcRequest(msg)) {
          show({ ...base, outcome: method === USER_INPUT_METHOD || mcpFormFields(params)?.length ? 'question' : 'permission',
            requestId: msg.id, ...inlineRequest(msg, params) }, body)
        }
      }
    }
    publish()
  }

  function terminal(desktopId: string, targetId: string, projectId: string, raw: unknown, sync = false) {
    const event = asRecord(raw)
    if (!event || typeof event.termId !== 'string') return
    const { termId } = event
    const key = addressKey({ desktopId, targetId, projectId, termId })
    const info = asRecord(event.agent)
    const address: TerminalAddress = info && isAgentKind(info.kind)
      ? { desktopId, targetId, projectId, termId, agent: info.kind, ...(typeof info.sessionId === 'string' ? { threadId: info.sessionId } : {}) }
      : terminals.get(key) ?? { desktopId, targetId, projectId, termId }
    const bound = terminals.get(key)
    if (bound?.threadId && bound.threadId !== address.threadId) cancel(bound)
    remember(terminals, key, address)
    const body = sync ? null : messages.terminalEvent(desktopId, targetId, event)
    const { state, outcome } = terminalState(event.alive === false ? null : event.status)
    if (state === 'working') remember(running, key, address)
    else running.delete(key)
    if (state.startsWith('blocked:')) remember(pending, key, address)
    else pending.delete(key)
    // 终端事件没有稳定请求 ID 或可验证的内容，只能打开原 PTY，由用户在应用中确认。
    if (body && outcome) show({ address, outcome, revision: revision(), seq: 0 }, body)
    else if (shown.get(key)?.outcome !== outcome || event.alive === false) cancel(address)
    publish()
  }

  return {
    agentEvent, terminal,
    syncTerminals(desktopId: string, targetId: string, list: readonly TerminalSnapshot[], projectId: string) {
      messages.syncTerminals(desktopId, targetId, list)
      for (const item of list) terminal(desktopId, targetId, projectId, item, true)
      for (const [key, address] of terminals) {
        if (address.desktopId === desktopId && address.targetId === targetId && address.projectId === projectId &&
          !list.some((item) => item.termId === address.termId)) {
          terminals.delete(key)
          running.delete(key)
          pending.delete(key)
          cancel(address)
        }
      }
      publish()
    },
    attention(desktopId: string, targetId: string, entries: readonly ThreadAttentionEntry[]) {
      const waiting = new Set<string>()
      for (const entry of entries) {
        if (!entry.approvals && !entry.questions) continue
        const address = { desktopId, targetId, agent: entry.agent, threadId: entry.threadId }
        const key = addressKey(address)
        waiting.add(key)
        remember(pending, key, address)
      }
      for (const [key, a] of pending) {
        if ('termId' in a || a.desktopId !== desktopId || a.targetId !== targetId || waiting.has(key)) continue
        pending.delete(key)
        cancel(a)
      }
      publish()
    },
    reconcile(desktopId: string, targetId: string, agent: AgentKind, snapshot: NotificationSnapshot) {
      const matches = (a: AlertAddress) => !('termId' in a) && a.desktopId === desktopId && a.targetId === targetId && a.agent === agent
      const scope = JSON.stringify([desktopId, targetId, agent])
      const previous = instances.get(scope)
      remember(instances, scope, snapshot.instance)
      if ((previous && previous !== snapshot.instance) || (latest.get(scope) ?? 0) <= snapshot.through) {
        remember(latest, scope, snapshot.through)
        for (const [key, a] of running) if (matches(a)) running.delete(key)
        for (const threadId of snapshot.running) {
          const a = { desktopId, targetId, agent, threadId }
          remember(running, addressKey(a), a)
        }
      }
      for (const { address, outcome, seq, requestId, instance } of shown.values()) {
        if (!matches(address)) continue
        // 进程变化后序号从头计数。只有非阻塞提问还可能由持久化的待办列表恢复。
        if (instance && instance !== snapshot.instance && (requestId !== undefined || outcome !== 'question')) {
          cancel(address)
          pending.delete(addressKey(address))
          continue
        }
        if (seq > snapshot.through) continue
        if (requestId !== undefined && !snapshot.requests.includes(seq)) {
          cancel(address)
          pending.delete(addressKey(address))
        }
        if ((outcome === 'done' || outcome === 'failed') && !snapshot.completed.includes(seq)) cancel(address)
      }
      publish()
    },
    mute(category: MobileNotificationType) {
      const addresses: AlertAddress[] = []
      for (const alert of [...shown.values()]) {
        if (mobileNotificationType(alert.outcome) !== category) continue
        addresses.push(alert.address)
        silence(alert)
      }
      return addresses
    },
    // 另一端读过结果后撤下对应通知。已读回执不能代替审批或回答。
    resultRead(address: AlertAddress) {
      const outcome = shown.get(addressKey(address))?.outcome
      if (outcome === 'done' || outcome === 'failed') cancel(address)
    },
    opened(address: AlertAddress) { cancel(address, true) },
    disconnect(desktopId: string, targetId?: string) {
      for (const scope of latest.keys()) {
        const [pc, target] = JSON.parse(scope) as string[]
        if (pc === desktopId && (!targetId || targetId === target)) {
          latest.delete(scope)
          instances.delete(scope)
        }
      }
      for (const item of shown.values()) {
        if (item.address.desktopId === desktopId && (!targetId || item.address.targetId === targetId)) delete item.buttons
      }
    },
    take(tap: AlertTap) {
      const item = shown.get(addressKey(tap.address))
      if (!item || !tap.revision || item.revision !== tap.revision || !item.buttons) return
      const result = { ...item }
      delete item.buttons
      return result
    },
    reset() {
      shown.clear()
      running.clear()
      pending.clear()
      terminals.clear()
      instances.clear()
      latest.clear()
      send({ method: 'notifications.cancel', params: { all: true } })
      publish()
    },
  }
}
