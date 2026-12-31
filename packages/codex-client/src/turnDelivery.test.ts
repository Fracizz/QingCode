import { afterEach, expect, it, vi } from 'vitest'
import { OUTGOING_TRANSLATION_METHOD, OUTGOING_TRANSLATION_TIMEOUT_MS } from '../../protocol/src/translation'
import type { ServerNotification } from './codex-types'
import type { ThreadView } from './conversationState'
import { CodexRpcError, isMessageDeliveryUnconfirmed } from './rpc'
import { sendWithReceipt, turnReceiptObserver } from './turnDelivery'

afterEach(() => { vi.useRealTimers() })

const user = { type: 'userMessage', id: 'message', clientId: 'client' }
const started = { method: 'turn/started', params: { threadId: 'thread', turn: { id: 'turn', status: 'inProgress', items: [user] } } }
const completed = { method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed', items: [] } } }

it.each(['claude', 'codex', 'pi'] as const)('%s 只认原会话和消息，pi 开始预览还不能证明受理', agent => {
  const observe = turnReceiptObserver({ agent, threadId: 'thread', clientId: 'client' })
  expect(observe({ ...started, params: { ...started.params, threadId: 'other' } })).toBeUndefined()
  expect(observe({ ...started, params: { ...started.params, turn: { ...started.params.turn,
    items: [{ ...user, clientId: 'other', id: 'client' }] } } })).toBeUndefined()
  expect(observe(completed)).toBeUndefined()
  expect(observe(started)?.id).toBe(agent === 'pi' ? undefined : 'turn')
  expect(observe({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'failed' } } })).toBeUndefined()
  expect(observe(completed)).toEqual({ id: 'turn', status: 'completed' })
})

function setup() {
  vi.useFakeTimers()
  let receive!: (note: ServerNotification) => void
  const dispose = vi.fn()
  const slow = vi.fn()
  const late = vi.fn()
  const view = vi.fn<() => ThreadView | undefined>()
  const options = {
    agent: 'claude' as const, clientId: 'client', threadId: 'thread', slow, late, view,
    rpc: { onNotification(callback: typeof receive) { receive = callback; return dispose } },
  }
  const emit = (event: unknown) => receive(event as ServerNotification)
  return { options, emit, slow, late, view, dispose }
}

function progress(startedAt: number | null, clientUserMessageId = 'client', threadId = 'thread') {
  return { method: OUTGOING_TRANSLATION_METHOD, params: { threadId, clientUserMessageId, startedAt } }
}

it.each(['codex', 'claude', 'pi'] as const)('%s starts the slow notice window after translation, once per message', async agent => {
  const { options, emit, slow } = setup()
  const submit = vi.fn(() => new Promise<never>(() => {}))
  const result = sendWithReceipt({ ...options, agent }, submit)
  await vi.advanceTimersByTimeAsync(2100)
  emit(progress(100))
  emit(progress(null, 'other'))
  emit(progress(null, 'client', 'other'))
  await vi.advanceTimersByTimeAsync(7500)
  emit(progress(null))
  await vi.advanceTimersByTimeAsync(2000)
  emit(progress(100))
  emit(progress(null))
  await vi.advanceTimersByTimeAsync(1999)
  expect(slow).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(slow).toHaveBeenCalledExactlyOnceWith(expect.any(Function))
  emit({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: user } })
  await expect(result).resolves.toEqual({ turnId: 'turn' })
  expect(slow).toHaveBeenLastCalledWith(undefined)
  expect(submit).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('hides an existing slow notice for delayed steer translation and bounds a missing end event', async () => {
  const { options, emit, slow, late } = setup()
  const result = sendWithReceipt({ ...options, steer: true }, () => new Promise<never>(() => {})).catch(isMessageDeliveryUnconfirmed)
  emit(progress(100, 'other'))
  await vi.advanceTimersByTimeAsync(4000)
  expect(slow).toHaveBeenCalledExactlyOnceWith(expect.any(Function))
  emit(progress(100))
  expect(slow).toHaveBeenLastCalledWith(undefined)
  await vi.advanceTimersByTimeAsync(OUTGOING_TRANSLATION_TIMEOUT_MS)
  emit(progress(100))
  expect(slow).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(4000)
  slow.mock.calls[2]![0]()
  expect(await result).toBe(true)
  emit(progress(null))
  await vi.advanceTimersByTimeAsync(5000)
  expect(slow).toHaveBeenCalledTimes(4)
  emit({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: user } })
  await vi.advanceTimersByTimeAsync(1)
  expect(late).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('waits as long as the node allows for a long translation', async () => {
  const { options, emit, slow } = setup()
  const result = sendWithReceipt(options, () => new Promise<never>(() => {}))
  const started = progress(100)
  emit({ ...started, params: { ...started.params, timeoutMs: 24_000 } })
  await vi.advanceTimersByTimeAsync(27_000)
  expect(slow).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1_000)
  expect(slow).toHaveBeenCalledOnce()
  emit({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: user } })
  await expect(result).resolves.toEqual({ turnId: 'turn' })
})

it('同步事件先到，迟到的 RPC 错误不覆盖受理结果', async () => {
  const { options, emit, dispose, slow } = setup()
  const result = sendWithReceipt(options, () => {
    emit(started)
    return Promise.reject(new CodexRpcError('timeout', -32000, { code: 'timeout' }))
  })
  await expect(result).resolves.toEqual({ turnId: 'turn' })
  expect(dispose).toHaveBeenCalledOnce()
  expect(slow).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('引导只认正式回显，停止后的入队回包不能清掉草稿', async () => {
  const { options, emit, slow, late } = setup()
  let reply!: (result: { turnId: string }) => void
  const task = sendWithReceipt({ ...options, steer: true }, () => new Promise(resolve => { reply = resolve }))
    .catch(isMessageDeliveryUnconfirmed)
  emit(started)
  await vi.advanceTimersByTimeAsync(4000)
  slow.mock.calls[0]![0]()
  expect(await task).toBe(true)
  reply({ turnId: 'turn' })
  await vi.advanceTimersByTimeAsync(1)
  expect(late).not.toHaveBeenCalled()
  emit({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: user } })
  await vi.advanceTimersByTimeAsync(1)
  expect(late).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('停止等待不会重发或中断，迟到的事件只确认一次', async () => {
  const { options, emit, slow, late, dispose } = setup()
  const submit = vi.fn(() => new Promise<never>(() => {}))
  const result = sendWithReceipt(options, submit).catch(isMessageDeliveryUnconfirmed)
  await vi.advanceTimersByTimeAsync(3999)
  expect(slow).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  slow.mock.calls[0]![0]()
  expect(await result).toBe(true)
  expect(slow).toHaveBeenLastCalledWith(undefined)
  emit(started)
  emit(completed)
  await vi.advanceTimersByTimeAsync(1)
  expect(late).toHaveBeenCalledOnce()
  expect(submit).toHaveBeenCalledOnce()
  expect(dispose).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('重连重读历史只认正式消息和成功轮次，超时后停止核对', async () => {
  const { options, view, late, dispose } = setup()
  const submit = () => Promise.reject(new CodexRpcError('timeout', -32000, { code: 'network' }))
  await expect(sendWithReceipt(options, submit)).rejects.toMatchObject({ data: { code: 'delivery_unconfirmed' } })
  const thread: ThreadView = {
    id: 'thread', status: 'idle', activeTurnId: null, pendingApprovals: [],
    items: [{ id: 'client', kind: 'user', text: 'same', pending: true }],
    turns: [{ id: 't', outcome: 'completed', itemIds: ['client'], startedAtMs: null, durationMs: null }],
  }
  view.mockReturnValue(thread)
  await vi.advanceTimersByTimeAsync(1000)
  expect(late).not.toHaveBeenCalled()
  thread.items = [{ id: 'client', kind: 'user', text: 'same' }]
  await vi.advanceTimersByTimeAsync(1001)
  expect(late).toHaveBeenCalledOnce()
  view.mockReturnValue(undefined)
  await expect(sendWithReceipt(options, submit)).rejects.toBeTruthy()
  await vi.advanceTimersByTimeAsync(61_000)
  expect(dispose).toHaveBeenCalledTimes(2)
  expect(late).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('短暂断线时保留前台，恢复后按原发送事件结算且只写一次', async () => {
  const { options, emit, slow, late } = setup()
  const submit = vi.fn(() => Promise.reject(new CodexRpcError('closed', -32000, { code: 'closed' })))
  const result = sendWithReceipt({ ...options, disconnected: () => true }, submit)
  await vi.advanceTimersByTimeAsync(8000)
  expect(slow).toHaveBeenCalledWith(expect.any(Function))
  emit(started)
  expect(await result).toEqual({ turnId: 'turn' })
  expect(submit).toHaveBeenCalledOnce()
  expect(late).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it.each([false, true])('只补交明确未转发的请求，停止后不能补发（停止 %s）', async stopped => {
  const { options, slow } = setup()
  const error = new CodexRpcError('offline', -32000, { code: 'not_connected', notForwarded: true })
  const submit = vi.fn(async () => ({ turnId: 'turn' })).mockRejectedValueOnce(error)
  const recoverUnsent = () => new Promise<boolean>(resolve => setTimeout(() => resolve(true), 6000))
  const task = sendWithReceipt({ ...options, recoverUnsent }, submit).catch((e: Error) => e.message)
  await vi.advanceTimersByTimeAsync(4500)
  if (stopped) slow.mock.calls[0]![0]()
  await vi.advanceTimersByTimeAsync(2000)
  expect(await task).toEqual(stopped ? expect.stringContaining('尚未发出') : { turnId: 'turn' })
  expect(submit).toHaveBeenCalledTimes(stopped ? 1 : 2)
  expect(vi.getTimerCount()).toBe(0)
})
