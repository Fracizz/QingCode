import { describe, expect, it, vi } from 'vitest'
import { MobileQueueRelay, parseRelayPut, RELAY_TURN_FAILED, RELAY_UNCONFIRMED, type RelayItem, type RelayRequest } from './queue'

const address = { targetId: 'local', agent: 'claude' as const, threadId: 't1' }

function item(id: string): RelayItem {
  return {
    id,
    request: {
      method: 'codex.send',
      params: { targetId: 'local', agent: 'claude', msg: { method: 'turn/start', params: { threadId: 't1', input: [{ type: 'text', text: id }] } } },
    },
  }
}

const reply = (turnId: string, status = 'inProgress') => ({ id: 'x', result: { turn: { id: turnId, status } } })
const completed = (turnId: string, status = 'completed') => ({ method: 'turn/completed', params: { threadId: 't1', turn: { id: turnId, status } } })
const started = (turnId: string) => ({ method: 'turn/started', params: { threadId: 't1', turn: { id: turnId } } })
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function setup(send: (request: RelayRequest, signal: AbortSignal) => Promise<unknown>) {
  const notify = vi.fn()
  const relay = new MobileQueueRelay({ send, notify })
  return { relay, notify }
}

describe('锁屏排队代发', () => {
  it('保留新版收回回执直到确认，拒绝上一代会话迟到的提交', async () => {
    const send = vi.fn(async () => reply('sent', 'completed'))
    const { relay } = setup(send)
    const session = relay.sessionFor('phone')
    expect(relay.put('phone', address, item('first'), false, undefined, session)).toBe(true)
    await flush()
    expect(relay.put('phone', address, item('first'), false, undefined, session)).toBe(true)
    const receipt = relay.takeSession('phone', session)
    expect(relay.takeSession('phone', session)).toBe(receipt)
    expect(relay.put('phone', address, item('late'), false, undefined, session)).toBe(false)
    await expect(receipt).resolves.toEqual({ queues: [{ ...address, sentIds: ['first'] }], nextSession: relay.sessionFor('phone') })
    relay.acknowledge('phone', session)
    expect(relay.takeSession('phone', session)).toBeUndefined()
    expect(send).toHaveBeenCalledOnce()
  })

  it('目标断开时保留接管的消息，目标就绪后续发', async () => {
    const send = vi.fn(async () => reply('sent', 'completed'))
    const { relay } = setup(send)
    const session = relay.sessionFor('phone')
    relay.put('phone', address, item('first'), true, 'previous', session)
    relay.setTargetAvailable(address.targetId, false)
    relay.onNotification(address.targetId, address.agent, completed('previous'), 3)
    await flush()
    expect(send).not.toHaveBeenCalled()
    relay.setTargetAvailable(address.targetId, true)
    await flush()
    expect(send).toHaveBeenCalledOnce()
  })

  it.each(['codex', 'claude', 'pi'] as const)('%s 明确未转发时隔一秒再试一次，收回队列可取消重试', async (agent) => {
    vi.useFakeTimers()
    try {
      const chat = { ...address, agent }
      const queued = (id: string): RelayItem => {
        const { request } = item(id)
        return { id, request: { ...request, params: { ...request.params, agent } } }
      }
      const disconnected = { code: 'not_connected' }
      const send = vi.fn(async () => reply('sent', 'completed'))
        .mockRejectedValueOnce(disconnected)
        .mockRejectedValueOnce(disconnected)
      const { relay } = setup(send)
      const session = relay.sessionFor('phone')
      relay.put('phone', chat, queued('first'), false, undefined, session)
      await vi.advanceTimersByTimeAsync(999)
      expect(send).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(2000)
      expect(send).toHaveBeenCalledTimes(2)
      expect(relay.status('phone', session)).toEqual([{ ...chat, remaining: 1, sentIds: [], session }])
      relay.setTargetAvailable(chat.targetId, true)
      await vi.advanceTimersByTimeAsync(0)
      expect(send).toHaveBeenCalledTimes(3)
      expect(relay.status('phone', session)).toEqual([{ ...chat, remaining: 0, sentIds: ['first'], session }])

      send.mockRejectedValueOnce(disconnected)
      relay.put('phone', chat, queued('cancelled'), false, undefined, session)
      await vi.advanceTimersByTimeAsync(0)
      expect(send).toHaveBeenCalledTimes(4)
      await expect(relay.takeSession('phone', session)).resolves.toMatchObject({ queues: [{ ...chat, sentIds: ['first'] }] })
      await vi.advanceTimersByTimeAsync(1000)
      expect(send).toHaveBeenCalledTimes(4)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['completed', 'failed', 'interrupted'])('交接前已收到同一轮的 %s 事件时沿用该结果', async (status) => {
    const send = vi.fn(async () => reply('next'))
    const { relay } = setup(send)
    relay.onNotification('local', 'claude', completed('previous', status), 4)
    relay.put('phone', address, item('a'), true, 'previous')
    await flush()
    const expected = status === 'completed' ? { sentIds: ['a'] } : { sentIds: [], error: RELAY_TURN_FAILED }
    await expect(relay.take('phone')).resolves.toEqual([{ ...address, ...expected }])
  })

  it('较新的活动轮次优先，回放和旧轮结束不会提前触发代发', async () => {
    const send = vi.fn(async () => reply('next'))
    const { relay } = setup(send)
    relay.onNotification('local', 'claude', completed('previous'), 4)
    relay.onNotification('local', 'claude', started('current'), 5)
    relay.onNotification('local', 'claude', completed('previous'), 4)
    relay.put('phone', address, item('a'), true, 'previous')
    relay.onNotification('local', 'claude', completed('previous'), 6)
    await flush()
    expect(send).not.toHaveBeenCalled()
    relay.onNotification('local', 'claude', completed('current'), 7)
    await flush()
    await expect(relay.take('phone')).resolves.toEqual([{ ...address, sentIds: ['a'] }])
  })

  it('旧手机没有轮次 ID 或目标连接已重启时继续等待新事件', async () => {
    const send = vi.fn(async () => reply('next'))
    const { relay } = setup(send)
    relay.onNotification('local', 'claude', completed('previous'), 10)
    relay.put('old-phone', address, item('a'), true)
    relay.clearObservedTurns('local')
    relay.put('phone', address, item('b'), true, 'previous')
    await flush()
    expect(send).not.toHaveBeenCalled()
    await expect(relay.take('old-phone')).resolves.toEqual([{ ...address, sentIds: [] }])
    relay.onNotification('local', 'claude', completed('previous'), 1)
    await flush()
    await expect(relay.take('phone')).resolves.toEqual([{ ...address, sentIds: ['b'] }])
  })

  it('当前一轮结束后才依次发送，收回时返回已发出的消息', async () => {
    const sent: string[] = []
    let turn = 0
    const { relay, notify } = setup(async (request) => {
      sent.push(String((request.params.msg as { params: { input: { text: string }[] } }).params.input[0]!.text))
      return reply(`turn-${++turn}`)
    })
    relay.put('phone', address, item('a'), true)
    relay.put('phone', address, item('b'), true)
    await flush()
    expect(sent).toEqual([])

    relay.onNotification('local', 'claude', completed('earlier'))
    await flush()
    expect(sent).toEqual(['a'])
    // 第一条发出后这一轮在运行，第二条要等它结束。
    await flush()
    expect(sent).toEqual(['a'])
    relay.onNotification('local', 'claude', completed('turn-1'))
    await flush()
    expect(sent).toEqual(['a', 'b'])
    expect(notify).toHaveBeenLastCalledWith('phone', expect.objectContaining({ sentIds: ['a', 'b'], remaining: 0 }))

    await expect(relay.take('phone')).resolves.toEqual([{ ...address, sentIds: ['a', 'b'] }])
    expect(relay.size).toBe(0)
  })

  it('强制重启只暂停所选 Agent 的队列，晚到的同轮交接也保留为暂停', async () => {
    const send = vi.fn(async () => reply('next'))
    const { relay } = setup(send)
    const other = { ...address, agent: 'codex' as const }
    relay.onNotification('local', 'claude', started('stopping'), 10)
    relay.put('phone', address, item('a'), true, 'stopping')
    relay.put('phone', other, item('b'), true, 'codex-turn')
    relay.interruptAgent('local', 'claude')
    relay.put('late-phone', address, item('c'), true, 'stopping')
    relay.onNotification('local', 'codex', completed('codex-turn'))
    await flush()
    expect(send).toHaveBeenCalledOnce()
    await expect(relay.take('phone')).resolves.toEqual([
      { ...address, sentIds: [], error: RELAY_TURN_FAILED },
      { ...other, sentIds: ['b'] },
    ])
    await expect(relay.take('late-phone')).resolves.toEqual([{ ...address, sentIds: [], error: RELAY_TURN_FAILED }])
  })

  it('上一轮中断暂停后，之后有一轮正常完成时恢复代发', async () => {
    const send = vi.fn(async () => reply('next'))
    const { relay } = setup(send)
    relay.onNotification('local', 'claude', started('stopping'), 1)
    relay.put('phone', address, item('a'), true, 'stopping')
    relay.onNotification('local', 'claude', completed('stopping', 'interrupted'), 2)
    await flush()
    expect(send).not.toHaveBeenCalled()
    relay.onNotification('local', 'claude', started('direct'), 3)
    relay.onNotification('local', 'claude', completed('direct'), 4)
    await flush()
    expect(send).toHaveBeenCalledOnce()
  })

  it('空闲时立即发送；回包前已结束的轮次不会卡住后续消息', async () => {
    const sent: string[] = []
    const { relay } = setup(async (request) => {
      const text = String((request.params.msg as { params: { input: { text: string }[] } }).params.input[0]!.text)
      sent.push(text)
      // 极短的一轮：结束事件先于回包到达。
      relay.onNotification('local', 'claude', completed(`turn-${text}`))
      return reply(`turn-${text}`)
    })
    relay.put('phone', address, item('a'), false)
    relay.put('phone', address, item('b'), false)
    await flush()
    await flush()
    expect(sent).toEqual(['a', 'b'])
  })

  it('收回多个会话时按各会话最后一次发送确认的顺序返回', async () => {
    const { relay } = setup(async () => reply('turn-1', 'completed'))
    const another = { ...address, threadId: 't2' }
    relay.put('phone', address, item('first-lane'), true)
    relay.put('phone', another, item('first-confirmed'), false)
    await flush()
    relay.onNotification('local', 'claude', completed('earlier'))
    await flush()
    await expect(relay.take('phone')).resolves.toEqual([
      { ...another, sentIds: ['first-confirmed'] },
      { ...address, sentIds: ['first-lane'] },
    ])
  })

  it('上一轮失败或被中断时暂停，发送超时标记为未确认', async () => {
    const { relay } = setup(async () => reply('turn-1'))
    relay.put('phone', address, item('a'), true)
    relay.onNotification('local', 'claude', completed('earlier', 'interrupted'))
    await flush()
    await expect(relay.take('phone')).resolves.toEqual([{ ...address, sentIds: [], error: RELAY_TURN_FAILED }])

    const timeout = setup(async () => { throw { unconfirmed: true, message: '发送结果未确认' } })
    timeout.relay.put('phone', address, item('a'), false)
    await flush()
    await expect(timeout.relay.take('phone')).resolves.toEqual([{ ...address, sentIds: [], error: RELAY_UNCONFIRMED }])
  })

  it('收回时等待正在发送的那条，之后不再续发', async () => {
    let resolve!: (value: unknown) => void
    const send = vi.fn(() => new Promise((done) => { resolve = done }))
    const { relay } = setup(send)
    relay.put('phone', address, item('a'), false)
    relay.put('phone', address, item('b'), false)
    await flush()
    expect(send).toHaveBeenCalledTimes(1)
    const taking = relay.take('phone')
    resolve(reply('turn-1', 'completed'))
    await expect(taking).resolves.toEqual([{ ...address, sentIds: ['a'] }])
    await flush()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('不同设备与会话互不影响，重复提交同一条只保留一份', async () => {
    const send = vi.fn(async () => reply('turn-1'))
    const { relay } = setup(send)
    relay.put('phone', address, item('a'), true)
    relay.put('phone', address, item('a'), true)
    relay.put('tablet', address, item('c'), true)
    relay.onNotification('local', 'claude', { method: 'turn/completed', params: { threadId: 'other', turn: { id: 'x', status: 'completed' } } })
    await flush()
    expect(send).not.toHaveBeenCalled()
    await expect(relay.take('phone')).resolves.toEqual([{ ...address, sentIds: [] }])
    expect(relay.size).toBe(1)
  })

  it('撤销设备会丢弃等待中的消息，并取消该设备收回时仍在等待的发送', async () => {
    const send = vi.fn((_request: RelayRequest, signal: AbortSignal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve(reply('late')), { once: true })
    }))
    const { relay, notify } = setup(send)
    relay.put('phone', address, item('a'), false)
    relay.put('phone', address, item('b'), false)
    relay.put('tablet', address, item('c'), true)
    await flush()
    const taking = relay.take('phone')
    relay.revokeDevice('phone')
    expect(send.mock.calls[0]?.[1].aborted).toBe(true)
    await taking
    await expect(relay.take('phone')).resolves.toEqual([])
    await expect(relay.take('tablet')).resolves.toEqual([{ ...address, sentIds: [] }])
    expect(send).toHaveBeenCalledTimes(1)
    expect(notify).not.toHaveBeenCalled()
  })

  it('只接受发送一轮所需的参数', () => {
    const valid = { ...address, id: 'a', running: true, request: item('a').request }
    expect(parseRelayPut(valid)).toEqual({ address, item: item('a'), running: true })
    expect(parseRelayPut({ ...valid, activeTurnId: 'previous' })).toMatchObject({ activeTurnId: 'previous' })
    expect(parseRelayPut({ ...valid, request: { ...valid.request, method: 'server.req' } })).toBeNull()
    expect(parseRelayPut({ ...valid, threadId: 'other' })).toBeNull()
    expect(parseRelayPut({ ...valid, request: { method: 'codex.send', params: { ...valid.request.params, targetId: 'remote' } } })).toBeNull()
    expect(parseRelayPut({ ...valid, request: { method: 'codex.send', params: { targetId: 'local', agent: 'claude', msg: { method: 'turn/interrupt', params: { threadId: 't1' } } } } })).toBeNull()
  })
})
