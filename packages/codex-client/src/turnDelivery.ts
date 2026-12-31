import { t } from '../../protocol/src/i18n'
import type { AgentKind } from '../../protocol/src/messages'
import { OUTGOING_TRANSLATION_METHOD, OUTGOING_TRANSLATION_TIMEOUT_MS } from '../../protocol/src/translation'
import type { TurnStartResponse } from './codex-types'
import { asRecord, positive } from './conversationPayload'
import type { ThreadView } from './conversationState'
import { CodexRpcError, isMessageDeliveryUnconfirmed, type CodexRpc } from './rpc'

export type SlowSend = { clientId: string; stop: () => void }

export type DeliveryOptions = {
  agent: AgentKind
  threadId: string
  clientId: string
  rpc: Pick<CodexRpc, 'onNotification'>
  view: () => ThreadView | undefined
  slow?: (stop: (() => void) | undefined) => void
  late?: (message: string) => void
  disconnected?: () => boolean
  recoverUnsent?: () => Promise<boolean>
  steer?: boolean
}

const NOTICE_MS = 4000
const RECONNECT_MS = 15_000
const RECONCILE_MS = 60_000

/** 正式事件已由会话 reducer 处理，不用伪造一条 turn/started 覆盖刚结束的轮次。 */
type Receipt = { turnId: string; turn?: TurnStartResponse['turn'] }

/** 手机网关也用同一套证据确认代发。调用方先按目标和 Agent 分流，不向请求方转发通知原文。 */
export function turnReceiptObserver({ agent, clientId, threadId, steer }: Pick<DeliveryOptions, 'agent' | 'clientId' | 'threadId' | 'steer'>) {
  let started: string | undefined
  const matches = (value: unknown) => {
    const item = asRecord(value)
    return item?.type === 'userMessage' && (item.clientId === clientId ||
      (agent === 'claude' && !item.clientId && item.id === clientId))
  }
  return (event: unknown) => {
    const note = asRecord(event)
    const params = asRecord(note?.params)
    if (!clientId || !params || params.threadId !== threadId) return
    if (note?.method === 'item/completed' || note?.method === 'item/started') {
      if (typeof params.turnId === 'string' && params.turnId && matches(params.item)) {
        return { id: params.turnId, status: 'inProgress' }
      }
      return
    }
    if (note?.method !== 'turn/started' && note?.method !== 'turn/completed') return
    const turn = asRecord(params.turn)
    if (!turn || typeof turn.id !== 'string' || !turn.id) return
    const matched = Array.isArray(turn.items) && turn.items.some(matches)
    if (note.method === 'turn/started') {
      if (!matched) return
      started = turn.id
      // pi 桥在原生 prompt 受理前就发出开始通知，不能据此清草稿。
      if (agent !== 'pi' && !steer && turn.status === 'inProgress') return { id: turn.id, status: turn.status }
    } else if (turn.status === 'completed' && (matched || started === turn.id)) {
      return { id: turn.id, status: turn.status }
    }
  }
}

/** 只接受可定位到同一轮的正式历史。旧版按文本合并的占位、运行中的预览都不能证明投递。 */
function historyReceipt(options: DeliveryOptions): string | undefined {
  const view = options.view()
  if (!view || view.id !== options.threadId) return
  const item = view.items.find(item => item.kind === 'user' && !item.pending && item.id === options.clientId &&
    (item.clientId === options.clientId || (options.agent === 'claude' && !item.clientId)))
  return item && view.turns?.find(turn => turn.outcome === 'completed' && turn.itemIds.includes(item.id))?.id
}

/**
 * 先订阅再发送，RPC 和正式事件任一确认即可。停止等待只释放前台，绝不重发、打断或模拟回车。
 * 断线后的回放仍经原订阅到达；换连接后只看客户端已经恢复的历史，不额外轮询远程主机。
 */
export function sendWithReceipt(options: DeliveryOptions, submit: () => Promise<TurnStartResponse | { turnId: string }>): Promise<Receipt> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    let finished = false
    let background: string | undefined
    let slow = false
    let retrying = false
    let retried = false
    const observe = turnReceiptObserver(options)
    let check: ReturnType<typeof setInterval> | undefined
    let expiry: ReturnType<typeof setTimeout> | undefined
    let translation: 'unknown' | 'active' | 'done' = 'unknown'
    let notice: ReturnType<typeof setTimeout>
    function scheduleNotice(delay = NOTICE_MS) {
      hide()
      notice = setTimeout(() => {
        slow = true
        options.slow?.(stop)
        observeHistory()
      }, delay)
    }
    function hide() {
      clearTimeout(notice)
      if (slow) options.slow?.(undefined)
      slow = false
    }
    function close() {
      finished = true
      hide()
      unsubscribe()
      clearInterval(check)
      clearTimeout(expiry)
    }
    function accept(receipt: Receipt) {
      if (finished) return
      close()
      const message = background
      // 同一事件循环中停止和确认可能先后发生，先让发送方恢复原草稿与队列。
      if (message) setTimeout(() => options.late?.(message), 0)
      else resolve(receipt)
    }
    function observeHistory() {
      if (check || finished) return
      check = setInterval(() => {
        const turnId = historyReceipt(options)
        if (turnId) accept({ turnId })
      }, 1000)
    }
    function uncertain(message: string) {
      if (finished || background) return
      hide()
      clearTimeout(expiry)
      background = message
      reject(new CodexRpcError(message, -32000, { code: 'delivery_unconfirmed' }))
      if (!options.late) return close()
      observeHistory()
      expiry = setTimeout(close, RECONCILE_MS)
    }
    function stop() {
      if (finished || background) return
      if (retrying) {
        close()
        reject(new Error(t('已停止等待，消息尚未发出，草稿已保留。')))
        return
      }
      uncertain(t('已停止等待，消息可能已送达，请勿重复发送。'))
    }
    function fail(error: unknown) {
      if (finished) return
      // 仅桌面 backend 在转发前明确拒绝时可重试一次。超时和 Agent 返回的错误都没有此标记。
      if (!retried && !background && options.recoverUnsent && error instanceof CodexRpcError &&
        asRecord(error.data)?.notForwarded === true && asRecord(error.data)?.code === 'not_connected') {
        retried = retrying = true
        expiry = setTimeout(() => fail(error), RECONNECT_MS)
        void options.recoverUnsent().then(ready => {
          if (finished) return
          clearTimeout(expiry)
          retrying = false
          if (ready) request()
          else fail(error)
        }, fail)
        return
      }
      if (isMessageDeliveryUnconfirmed(error) || (error instanceof Error && error.message === 'CodexRpc disposed')) {
        const turnId = historyReceipt(options)
        if (turnId) return accept({ turnId })
        const unconfirmed = () => uncertain(t('消息送达未确认，请核对对话，避免重复发送。'))
        // 已断开的请求可能已送达。给正常重连留出时间，等待事件回放，不重复写入。
        const remaining = RECONNECT_MS - (Date.now() - startedAt)
        if (!background && remaining > 0 && options.disconnected?.()) {
          observeHistory()
          expiry = setTimeout(unconfirmed, remaining)
        } else unconfirmed()
      } else {
        close()
        reject(error)
      }
    }
    const unsubscribe = options.rpc.onNotification(note => {
      if (finished) return
      if (asRecord(note)?.method === OUTGOING_TRANSLATION_METHOD) {
        const params = asRecord(note.params)
        if (background || translation === 'done' || !params || params.threadId !== options.threadId ||
          params.clientUserMessageId !== options.clientId) return
        // Progress is not a receipt. Bound the wait even if reconnect loses the end event.
        if (params.startedAt === null) {
          translation = 'done'
          scheduleNotice()
        } else if (translation === 'unknown' && positive(params.startedAt) !== null) {
          translation = 'active'
          scheduleNotice((positive(params.timeoutMs) ?? OUTGOING_TRANSLATION_TIMEOUT_MS) + NOTICE_MS)
        }
        return
      }
      const receipt = observe(note)
      if (receipt) accept({ turnId: receipt.id })
    })
    function request() {
      try {
        void submit().then(result => {
          // 停止等待后，引导的 RPC 只说明入队；仍需正式回显确认没有被撤回。
          if (finished || (background && options.steer)) return
          if (result && 'turn' in result && typeof result.turn?.id === 'string' && result.turn.id) {
            accept({ turnId: result.turn.id, turn: result.turn })
          } else if (result && !('turn' in result) && (options.steer || result.turnId)) {
            accept(result)
          } else uncertain(t('消息送达未确认，请核对对话，避免重复发送。'))
        }).catch(fail)
      } catch (error) {
        fail(error)
      }
    }
    scheduleNotice()
    request()
  })
}
