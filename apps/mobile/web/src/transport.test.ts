import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StreamMessageHandler } from './client'
import type { Connection } from './types'
import {
  advanceSeq,
  attachResult,
  EventStreamController,
  filterRecv,
  isHeartbeat,
  maxSeq,
  MobileCodexTransport,
  openSeq,
  reconnectDelay,
  seqOf,
} from './transport'

const CONN: Connection = {
  id: 'c1',
  name: '电脑',
  host: '192.168.1.2',
  port: 38500,
  fp: 'ab'.repeat(32),
  token: 'tok',
  desktopName: 'PC',
  createdAt: 0,
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe('seq 与回放解析', () => {
  it('seqOf 过滤非数字', () => {
    expect(seqOf(7)).toBe(7)
    expect(seqOf(null)).toBeNull()
    expect(seqOf('7')).toBeNull()
    expect(seqOf(Number.NaN)).toBeNull()
  })

  it('filterRecv 按 targetId / agent 过滤，响应帧 seq 为 null', () => {
    expect(filterRecv({ targetId: 'local', seq: 3, msg: { method: 'x' } }, 'local')).toEqual({
      targetId: 'local',
      seq: 3,
      msg: { method: 'x' },
    })
    expect(filterRecv({ targetId: 'local', seq: null, msg: { id: 1 }, agent: 'codex' }, 'local', 'codex')).toMatchObject({
      seq: null,
      agent: 'codex',
    })
    expect(filterRecv({ targetId: 'local', seq: 1, msg: {}, agent: 'claude' }, 'local', 'codex')).toBeNull()
    expect(filterRecv({ targetId: 'other', seq: 1, msg: {} }, 'local')).toBeNull()
    expect(filterRecv({ targetId: 'local', seq: 1 }, 'local')).toBeNull()
    expect(filterRecv(null, 'local')).toBeNull()
  })

  it('advanceSeq / maxSeq / openSeq / attachResult', () => {
    expect(advanceSeq(3, null)).toBe(3)
    expect(advanceSeq(3, 2)).toBe(3)
    expect(advanceSeq(3, 9)).toBe(9)
    expect(advanceSeq(null, 4)).toBe(4)
    expect(maxSeq(2, 8)).toBe(8)
    expect(openSeq({ lastSeq: 12 })).toBe(12)
    expect(openSeq({})).toBeNull()
    expect(attachResult({ lastSeq: 5, truncated: true })).toEqual({ lastSeq: 5, truncated: true })
    expect(attachResult(null)).toEqual({ lastSeq: null, truncated: false })
    expect(isHeartbeat({ name: 'ping' })).toBe(true)
    expect(isHeartbeat({ name: 'target.state' })).toBe(false)
  })

  it('退避 1s→30s 封顶', () => {
    expect(reconnectDelay(0)).toBe(1000)
    expect(reconnectDelay(1)).toBe(2000)
    expect(reconnectDelay(5)).toBe(30_000)
    expect(reconnectDelay(99)).toBe(30_000)
  })
})

describe('MobileCodexTransport', () => {
  it('记录回放进度与结束事件游标，换代时清空', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000)
      const transport = new MobileCodexTransport('local', vi.fn(async () => undefined))
      expect(transport.replayActivity()).toBe(0)
      void transport.beginReplay()
      transport.handleRecv({ targetId: 'local', seq: 1, msg: { method: 'item/agentMessage/delta' }, replay: true })
      expect(transport.replayActivity()).toBe(1_000)
      vi.setSystemTime(2_000)
      // 实时帧不算回放进度。
      transport.handleRecv({ targetId: 'local', seq: 2, msg: { method: 'item/agentMessage/delta' } })
      expect(transport.replayActivity()).toBe(1_000)
      transport.completeReplay(5)
      expect(transport.replayCompletedThrough()).toBe(5)
      transport.completeReplay()
      expect(transport.replayCompletedThrough()).toBeNull()
      transport.completeReplay(7)
      transport.resetSequence()
      expect(transport.replayCompletedThrough()).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('重连时先应用定向回放，再应用重叠的实时事件；保留旧序号的未决审批', () => {
    const transport = new MobileCodexTransport('local', async () => null)
    const seen: Array<number | null> = []
    transport.onMessage((_msg, seq) => seen.push(seq))
    const receive = (seq: number, replay = false) =>
      transport.handleRecv({ targetId: 'local', seq, replay, msg: { method: 'event' } })
    transport.setLastSeq(10)
    transport.beginReplay(true)
    receive(12)
    receive(13)
    expect(transport.getLastSeq()).toBe(10)
    receive(11, true)
    receive(12, true)
    receive(5, true)
    transport.completeReplay()
    expect(seen).toEqual([11, 12, 5, 13])
    expect(transport.getLastSeq()).toBe(13)
  })

  it('任务快照覆盖暂存的旧通知，随后到达的新通知仍生效', () => {
    const transport = new MobileCodexTransport('local', vi.fn(async () => null), 'claude')
    const seen: Array<number | null> = []
    transport.onMessage((_msg, seq) => seen.push(seq))
    const update = { method: 'qingcode/backgroundTasks/updated', params: { threadId: 't', tasks: [] } }
    const base = { targetId: 'local', agent: 'claude' }
    void transport.beginReplay(true)
    transport.handleRecv({ ...base, seq: 2, msg: update })
    transport.handleRecv({ ...base, seq: 4, msg: update })
    transport.handleRecv({ ...base, seq: null, backgroundTaskSeq: 3,
      msg: { method: 'qingcode/backgroundTasks/snapshot', params: { threads: [] } } })
    transport.completeReplay(3)
    expect(seen).toEqual([null, 4])
    expect(transport.getLastSeq()).toBe(4)
  })

  it('send 转发消息、handleRecv 只投递本目标并推进 lastSeq', () => {
    const send = vi.fn(async (_msg: unknown) => null)
    const transport = new MobileCodexTransport('local', send)
    const seen: Array<{ msg: unknown; seq: number | null }> = []
    transport.onMessage((msg, seq) => seen.push({ msg, seq }))

    transport.send({ id: 'c1', method: 'thread/list' })
    const sent = send.mock.calls[0]?.[0] as { id: string }
    expect(sent).toMatchObject({ id: expect.stringMatching(/^mobile-.+:c1$/), method: 'thread/list' })

    transport.handleRecv({ targetId: 'local', seq: 7, msg: { method: 'turn/started' } })
    transport.handleRecv({ targetId: 'other', seq: 8, msg: { method: 'ignored' } })
    transport.handleRecv({ targetId: 'local', seq: null, msg: { id: 'c1', result: { unrelated: true } } })
    transport.handleRecv({ targetId: 'local', seq: null, msg: { id: sent.id, result: {} } })
    expect(seen).toEqual([
      { msg: { method: 'turn/started' }, seq: 7 },
      { msg: { id: 'c1', result: {} }, seq: null },
    ])
    expect(transport.getLastSeq()).toBe(7)
    transport.setLastSeq(3)
    expect(transport.getLastSeq()).toBe(7)
    transport.setLastSeq(10)
    expect(transport.getLastSeq()).toBe(10)
    transport.dispose()
    transport.send({ id: 'c2' })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('同一电脑的两台手机分别接收自己的回包，审批编号保持原样', async () => {
    const send = vi.fn(async (_msg: unknown) => null)
    const first = new MobileCodexTransport('local', send)
    const second = new MobileCodexTransport('local', send)
    const firstListener = vi.fn()
    const secondListener = vi.fn()
    first.onMessage(firstListener)
    second.onMessage(secondListener)
    first.send({ id: 'c1', method: 'thread/list' })
    second.send({ id: 'c1', method: 'thread/resume' })
    const firstId = (send.mock.calls[0]?.[0] as { id: string }).id
    const secondId = (send.mock.calls[1]?.[0] as { id: string }).id
    expect(firstId).not.toBe(secondId)
    for (const transport of [first, second]) {
      transport.handleRecv({ targetId: 'local', seq: null, msg: { id: secondId, result: 'second' } })
      transport.handleRecv({ targetId: 'local', seq: null, msg: { id: firstId, result: 'first' } })
    }
    expect(firstListener).toHaveBeenCalledExactlyOnceWith({ id: 'c1', result: 'first' }, null)
    expect(secondListener).toHaveBeenCalledExactlyOnceWith({ id: 'c1', result: 'second' }, null)
    await first.respond('approval-id', { decision: 'decline' })
    expect(send).toHaveBeenLastCalledWith({ id: 'approval-id', result: { decision: 'decline' } })
  })

  it('发送被网关拒绝时补本地错误响应，避免 RPC 挂起', async () => {
    const send = vi.fn(async () => Promise.reject(new Error('网关拒绝')))
    const transport = new MobileCodexTransport('local', send)
    const seen: unknown[] = []
    transport.onMessage((msg) => seen.push(msg))
    transport.send({ id: 'c9', method: 'thread/list' })
    await flush()
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ id: 'c9', error: { code: -32000, message: '网关拒绝' } })
  })

  it('事件流断开时可通过 HTTPS 回包确认一轮提交', async () => {
    const transport = new MobileCodexTransport('local', async (msg) => ({
      reply: { id: (msg as { id: string }).id, result: { turn: { id: 'turn-1' } } },
    }), 'codex')
    const receive = vi.fn()
    transport.onMessage(receive)
    transport.send({ id: 'c1', method: 'turn/start' })
    await flush()
    expect(receive).toHaveBeenCalledExactlyOnceWith({ id: 'c1', result: { turn: { id: 'turn-1' } } }, null)
  })

  it('重复回放只投递一次，旧序号未决审批仍可补收，daemon 换代可从零开始', () => {
    const transport = new MobileCodexTransport('local', async () => null)
    const received = vi.fn()
    transport.onMessage(received)
    const recv = (seq: number) => transport.handleRecv({ targetId: 'local', seq, msg: { id: seq } })
    recv(4)
    recv(4)
    recv(2)
    expect(received.mock.calls.map((call) => call[1])).toEqual([4, 2])
    expect(transport.getLastSeq()).toBe(4)
    transport.resetSequence()
    recv(2)
    expect(received).toHaveBeenCalledTimes(3)
    expect(transport.getLastSeq()).toBe(2)
  })
})

type StreamCb = StreamMessageHandler

function fakeStreamGateway() {
  const listeners = new Set<StreamCb>()
  const gateway = {
    openEvents: vi.fn(async (_conn: Connection, _signal?: AbortSignal) => 's1'),
    closeEvents: vi.fn(async (_stream: string) => undefined),
    onStream: vi.fn((cb: StreamCb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    }),
  }
  const emit = (msg: Parameters<StreamCb>[0]): void => {
    for (const cb of [...listeners]) cb(msg)
  }
  return { gateway, emit }
}

describe('EventStreamController', () => {
  it('记录对端关闭和重连的实际线路，不保留底层错误文字', async () => {
    vi.useFakeTimers()
    const { gateway, emit } = fakeStreamGateway()
    const onLink = vi.fn()
    const controller = new EventStreamController({ ...gateway, eventStreamRoute: (_conn, id) => id === 's1' ? 'lan' : 'hub' },
      () => CONN, { onLink, onEvent: vi.fn(), onOpen: vi.fn(), onClose: vi.fn() })
    try {
      gateway.openEvents.mockResolvedValueOnce('s1').mockResolvedValueOnce('s2')
      controller.start()
      await vi.advanceTimersByTimeAsync(50)
      emit({ stream: 's1', closed: true, error: 'url and token', reason: 'peer_closed' })
      await vi.advanceTimersByTimeAsync(2_000)
      expect(onLink.mock.calls.map(([, entry]) => entry)).toEqual([
        expect.objectContaining({ phase: 'connecting' }),
        expect.objectContaining({ phase: 'connected', route: 'lan' }),
        expect.objectContaining({ phase: 'disconnected', route: 'lan', elapsedMs: 50, reason: 'peer_closed' }),
        expect.objectContaining({ phase: 'reconnecting' }),
        expect.objectContaining({ phase: 'reconnected', route: 'hub' }),
      ])
      expect(JSON.stringify(onLink.mock.calls.map(([, entry]) => entry))).not.toContain('url and token')
    } finally {
      controller.stop()
      vi.useRealTimers()
    }
  })

  it('回到前台时有新近心跳就沿用原流，超过一次心跳间隔无帧才重连', async () => {
    vi.useFakeTimers()
    const { gateway, emit } = fakeStreamGateway()
    const handlers = { onEvent: vi.fn(), onOpen: vi.fn(), onClose: vi.fn() }
    const controller = new EventStreamController(gateway, () => CONN, handlers)
    try {
      controller.start()
      await vi.advanceTimersByTimeAsync(0)
      controller.setForeground(false)
      await vi.advanceTimersByTimeAsync(20_000)
      emit({ stream: 's1', event: { name: 'ping' } })
      await vi.advanceTimersByTimeAsync(4_000)
      expect(controller.setForeground(true)).toBe(false)
      expect(gateway.openEvents).toHaveBeenCalledTimes(1)
      expect(handlers.onClose).not.toHaveBeenCalled()

      controller.setForeground(false)
      await vi.advanceTimersByTimeAsync(25_001)
      gateway.openEvents.mockResolvedValueOnce('s2')
      expect(controller.setForeground(true)).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(gateway.openEvents).toHaveBeenCalledTimes(2)
      expect(handlers.onClose).toHaveBeenCalledTimes(1)
      expect(handlers.onOpen).toHaveBeenLastCalledWith(true)
    } finally {
      controller.stop()
      vi.useRealTimers()
    }
  })

  describe('切换设备', () => {
    const OTHER = { ...CONN, id: `${CONN.id}-other` }
    async function setup() {
      vi.useFakeTimers()
      const { gateway: base, emit } = fakeStreamGateway()
      let next = 0
      base.openEvents.mockImplementation(async () => `s${++next}`)
      const gateway = { ...base, resumeEvents: vi.fn(async (_stream: string) => undefined) }
      const handlers = { onEvent: vi.fn(), onOpen: vi.fn(), onClose: vi.fn() }
      let active: Connection = CONN
      const controller = new EventStreamController(gateway, () => active, handlers)
      const switchTo = async (conn: Connection, replays?: string[]) => {
        controller.park(replays)
        active = conn
        controller.start()
        await vi.advanceTimersByTimeAsync(0)
      }
      controller.start()
      await vi.advanceTimersByTimeAsync(0)
      return { gateway, emit, handlers, controller, switchTo }
    }
    afterEach(() => { vi.useRealTimers() })

    it('短时间内切回时立即沿用原流，期间的事件不混入当前设备', async () => {
      const { gateway, emit, handlers, controller, switchTo } = await setup()
      await switchTo(OTHER)
      expect(gateway.closeEvents).not.toHaveBeenCalled()
      emit({ stream: 's1', event: { name: 'settings.access' } })
      expect(handlers.onEvent).not.toHaveBeenCalled()
      handlers.onOpen.mockClear()

      controller.park()
      expect(controller.canResume(CONN)).toBe(true)
      await switchTo(CONN)
      expect(handlers.onOpen).toHaveBeenCalledTimes(1)
      expect(gateway.resumeEvents).toHaveBeenCalledWith('s1')
      expect(gateway.openEvents).toHaveBeenCalledTimes(2)
      emit({ stream: 's1', event: { name: 'settings.access' } })
      expect(handlers.onEvent).toHaveBeenCalledTimes(1)
      controller.stop()
      controller.releaseParked()
      expect(gateway.closeEvents.mock.calls.flat().sort()).toEqual(['s1', 's2'])
    })

    it('超过一分钟、进入后台、换网或连接信息变化后关闭原流并重新连接', async () => {
      for (const expire of ['timeout', 'background', 'network', 'edited'] as const) {
        const { gateway, emit, controller, switchTo } = await setup()
        await switchTo(OTHER)
        if (expire === 'timeout') {
          for (let i = 0; i < 3; i += 1) {
            await vi.advanceTimersByTimeAsync(20_000)
            emit({ stream: 's1', event: { name: 'ping' } })
          }
        } else if (expire === 'background') {
          controller.setForeground(false)
          controller.setForeground(true)
        } else if (expire === 'network') controller.networkLost()
        if (expire !== 'edited') expect(gateway.closeEvents).toHaveBeenCalledWith('s1')
        controller.networkAvailable()
        await switchTo(expire === 'edited' ? { ...CONN, port: CONN.port + 1 } : CONN)
        expect(gateway.closeEvents).toHaveBeenCalledWith('s1')
        expect(gateway.resumeEvents).not.toHaveBeenCalled()
        controller.stop()
        controller.releaseParked()
        vi.useRealTimers()
      }
    })

    it('原流断开、长时间无心跳或回放未结束时重新连接', async () => {
      const replay = JSON.stringify(['local', 'claude'])
      for (const broken of ['closed', 'silent', 'replaying'] as const) {
        const { gateway, emit, controller, switchTo } = await setup()
        await switchTo(OTHER, broken === 'replaying' ? [replay] : [])
        if (broken === 'closed') emit({ stream: 's1', closed: true, error: null })
        if (broken === 'silent') await vi.advanceTimersByTimeAsync(25_001)
        const opened = gateway.openEvents.mock.calls.length
        await switchTo(CONN)
        expect(gateway.resumeEvents).not.toHaveBeenCalled()
        expect(gateway.openEvents).toHaveBeenCalledTimes(opened + 1)
        controller.stop()
        controller.releaseParked()
        vi.useRealTimers()
      }
      const { gateway, emit, controller, switchTo } = await setup()
      await switchTo(OTHER, [replay])
      emit({ stream: 's1', event: { name: 'mobile.replay.complete', payload: { targetId: 'local', agent: 'claude' } } })
      await switchTo(CONN)
      expect(gateway.resumeEvents).toHaveBeenCalledWith('s1')
      controller.stop()
      controller.releaseParked()
    })
  })

  it('打开流后分发事件；断开按退避重连并对已打开目标重新 attach', async () => {
    const { gateway, emit } = fakeStreamGateway()
    const scheduled: Array<{ fn: () => void; ms: number }> = []
    const handlers = {
      onEvent: vi.fn(),
      onOpen: vi.fn(),
      onClose: vi.fn(),
      onUnavailable: vi.fn(),
    }
    const controller = new EventStreamController(
      gateway,
      () => CONN,
      handlers,
      (fn, ms) => {
        scheduled.push({ fn, ms })
        return scheduled.length as unknown as ReturnType<typeof setTimeout>
      },
      vi.fn(),
    )

    controller.start()
    await flush()
    expect(gateway.openEvents).toHaveBeenCalledWith(CONN, expect.any(AbortSignal))
    expect(handlers.onOpen).toHaveBeenCalledWith(false)

    emit({ stream: 's1', event: { name: 'target.state', payload: { id: 'local', state: 'ready' } } })
    emit({ stream: 'other', event: { name: 'ping' } })
    expect(handlers.onEvent).toHaveBeenCalledTimes(1)

    emit({ stream: 's1', closed: true, error: '事件流已断开' })
    expect(handlers.onClose).toHaveBeenCalledExactlyOnceWith()
    expect(handlers.onUnavailable).not.toHaveBeenCalled()
    // 15 秒的是前台心跳看门狗，这里只看重连退避。
    const retries = () => scheduled.filter((item) => item.ms !== 15_000)
    expect(retries()).toHaveLength(1)
    expect(retries()[0]?.ms).toBe(1000)

    retries()[0]?.fn()
    await flush()
    expect(gateway.openEvents).toHaveBeenCalledTimes(2)
    expect(handlers.onOpen).toHaveBeenLastCalledWith(true)
    expect(handlers.onUnavailable).not.toHaveBeenCalled()

    controller.stop()
    expect(gateway.closeEvents).toHaveBeenCalledWith('s1')
    emit({ stream: 's1', closed: true, error: null })
    expect(retries()).toHaveLength(1)
  })

  it('没有活动连接时不发起请求；打开失败会安排重试', async () => {
    const { gateway } = fakeStreamGateway()
    gateway.openEvents.mockRejectedValueOnce(new Error('电脑离线'))
    const scheduled: Array<{ fn: () => void; ms: number }> = []
    const handlers = { onEvent: vi.fn(), onOpen: vi.fn(), onClose: vi.fn(), onUnavailable: vi.fn() }
    const schedule = (fn: () => void, ms: number) => {
      scheduled.push({ fn, ms })
      return scheduled.length as unknown as ReturnType<typeof setTimeout>
    }
    const controller = new EventStreamController(gateway, () => null, handlers, schedule, vi.fn())
    controller.start()
    await flush()
    expect(gateway.openEvents).not.toHaveBeenCalled()
    expect(scheduled).toHaveLength(0)

    const withConn = new EventStreamController(gateway, () => CONN, handlers, schedule, vi.fn())
    withConn.start()
    await flush()
    expect(handlers.onUnavailable).not.toHaveBeenCalled()
    expect(scheduled).toHaveLength(1)
  })

  it('锁屏期间静默重试，恢复前台重新确认，持续失败只提示一次', async () => {
    vi.useFakeTimers()
    const { gateway, emit } = fakeStreamGateway()
    const handlers = { onEvent: vi.fn(), onOpen: vi.fn(), onClose: vi.fn(), onUnavailable: vi.fn() }
    const controller = new EventStreamController(gateway, () => CONN, handlers)
    try {
      controller.start()
      await vi.advanceTimersByTimeAsync(0)
      gateway.openEvents.mockRejectedValue(new Error('电脑当前不可达'))
      // 前台的一次失败发生在锁屏前，不能和解锁后的尝试合并计算。
      emit({ stream: 's1', closed: true, error: null })
      await vi.advanceTimersByTimeAsync(1_000)
      controller.setForeground(false)
      await vi.advanceTimersByTimeAsync(90_000)
      expect(gateway.openEvents.mock.calls.length).toBeGreaterThan(2)
      expect(handlers.onUnavailable).not.toHaveBeenCalled()

      controller.setForeground(true)
      await vi.advanceTimersByTimeAsync(14_999)
      expect(handlers.onUnavailable).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(handlers.onUnavailable).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(handlers.onUnavailable).toHaveBeenCalledTimes(1)

      gateway.openEvents.mockResolvedValue('s2')
      controller.wake()
      await vi.advanceTimersByTimeAsync(0)
      expect(handlers.onOpen).toHaveBeenLastCalledWith(true)
      emit({ stream: 's2', closed: true, error: null })
      gateway.openEvents.mockRejectedValueOnce(new Error('暂时不可达')).mockResolvedValue('s3')
      await vi.advanceTimersByTimeAsync(3_000)
      expect(handlers.onOpen).toHaveBeenCalledTimes(3)
      expect(handlers.onUnavailable).toHaveBeenCalledTimes(1)
    } finally {
      controller.stop()
      vi.useRealTimers()
    }
  })

  it('证书变更立即提示重新配对', async () => {
    const { gateway } = fakeStreamGateway()
    gateway.openEvents.mockRejectedValueOnce(Object.assign(new Error('证书指纹不匹配'), { code: 'fingerprint' }))
    const handlers = { onEvent: vi.fn(), onOpen: vi.fn(), onClose: vi.fn(), onUnavailable: vi.fn(), onRepair: vi.fn() }
    const schedule = vi.fn()
    const controller = new EventStreamController(gateway, () => CONN, handlers, schedule)
    controller.start()
    await flush()
    expect(handlers.onRepair).toHaveBeenCalledExactlyOnceWith('fingerprint', '证书指纹不匹配')
    expect(handlers.onUnavailable).not.toHaveBeenCalled()
    expect(schedule).not.toHaveBeenCalled()
  })

  it('协议不兼容立即报告并允许使用原连接重试', async () => {
    const { gateway } = fakeStreamGateway()
    gateway.openEvents.mockRejectedValueOnce(Object.assign(new Error('连接协议不兼容'), { code: 'incompatible_protocol' }))
    const handlers = {
      onEvent: vi.fn(), onOpen: vi.fn(), onClose: vi.fn(),
      onRepair: vi.fn(), onUnavailable: vi.fn(), onIncompatibleProtocol: vi.fn(),
    }
    const controller = new EventStreamController(gateway, () => CONN, handlers)
    try {
      controller.start()
      await flush()
      expect(handlers.onIncompatibleProtocol).toHaveBeenCalledExactlyOnceWith('连接协议不兼容')
      expect(handlers.onRepair).not.toHaveBeenCalled()
      expect(handlers.onUnavailable).not.toHaveBeenCalled()
      await controller.retry(true)
      expect(handlers.onOpen).toHaveBeenCalledExactlyOnceWith(true)
      expect(gateway.openEvents).toHaveBeenLastCalledWith(CONN, expect.any(AbortSignal))
    } finally {
      controller.stop()
    }
  })

  it('换网立即替换旧拨号，忽略迟到错误并合并重复唤醒', async () => {
    vi.useFakeTimers()
    const { gateway } = fakeStreamGateway()
    let fail: (error: Error) => void = () => undefined
    gateway.openEvents.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
    const handlers = { onEvent: vi.fn(), onOpen: vi.fn(), onClose: vi.fn(), onRepair: vi.fn() }
    const controller = new EventStreamController(gateway, () => CONN, handlers)
    try {
      controller.start()
      const oldSignal = gateway.openEvents.mock.calls[0]?.[1]
      controller.networkAvailable(true)
      controller.networkAvailable()
      expect(oldSignal?.aborted).toBe(true)
      expect(gateway.openEvents).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(0)
      expect(handlers.onOpen).toHaveBeenCalledExactlyOnceWith(true)
      fail(Object.assign(new Error('旧网络拨号失败'), { code: 'fingerprint' }))
      await vi.advanceTimersByTimeAsync(0)
      expect(handlers.onRepair).not.toHaveBeenCalled()
    } finally {
      controller.stop()
      vi.useRealTimers()
    }
  })

  it('解锁强制重连时丢弃后台已发起的事件流，即使它随后连上', async () => {
    vi.useFakeTimers()
    const { gateway } = fakeStreamGateway()
    let connected!: (stream: string) => void
    gateway.openEvents.mockImplementationOnce(() => new Promise((resolve) => { connected = resolve }))
    const handlers = { onEvent: vi.fn(), onOpen: vi.fn(), onClose: vi.fn() }
    const controller = new EventStreamController(gateway, () => CONN, handlers)
    try {
      controller.setForeground(false)
      controller.start()
      controller.setForeground(true, true)
      expect(gateway.openEvents).toHaveBeenCalledTimes(2)
      connected('background-stream')
      await vi.advanceTimersByTimeAsync(0)
      expect(gateway.closeEvents).toHaveBeenCalledWith('background-stream')
      expect(gateway.openEvents).toHaveBeenCalledTimes(2)
      expect(handlers.onOpen).toHaveBeenCalledExactlyOnceWith(true)
    } finally {
      controller.stop()
      vi.useRealTimers()
    }
  })

  it('弱网拨号长时间无响应时手动重试可替换旧拨号，重复点击共用新拨号', async () => {
    vi.useFakeTimers()
    const { gateway } = fakeStreamGateway()
    let oldConnected!: (stream: string) => void
    gateway.openEvents.mockImplementationOnce(() => new Promise((resolve) => { oldConnected = resolve }))
    const handlers = { onEvent: vi.fn(), onOpen: vi.fn(), onClose: vi.fn() }
    const controller = new EventStreamController(gateway, () => CONN, handlers)
    try {
      controller.start()
      const oldSignal = gateway.openEvents.mock.calls[0]?.[1]
      const waiting = controller.retry(false)
      await vi.advanceTimersByTimeAsync(12_000)
      const retry = controller.retry(true)
      const duplicate = controller.retry(true)
      expect(oldSignal?.aborted).toBe(true)
      expect(gateway.openEvents).toHaveBeenCalledTimes(2)
      await Promise.all([waiting, retry, duplicate])
      oldConnected('stalled-stream')
      await vi.advanceTimersByTimeAsync(0)
      expect(gateway.closeEvents).toHaveBeenCalledExactlyOnceWith('stalled-stream')
      expect(handlers.onOpen).toHaveBeenCalledExactlyOnceWith(true)
    } finally {
      controller.stop()
      vi.useRealTimers()
    }
  })

  it('系统无路由时取消当前拨号，锁屏返回与经过定时器均不重新拨号', async () => {
    vi.useFakeTimers()
    const { gateway } = fakeStreamGateway()
    let connected!: (stream: string) => void
    gateway.openEvents.mockImplementationOnce(() => new Promise((resolve) => { connected = resolve }))
    const handlers = { onEvent: vi.fn(), onOpen: vi.fn(), onClose: vi.fn() }
    const controller = new EventStreamController(gateway, () => CONN, handlers)
    try {
      controller.start()
      controller.networkLost()
      controller.setForeground(false)
      controller.setForeground(true)
      controller.wake()
      connected('offline-stream')
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(gateway.openEvents).toHaveBeenCalledTimes(1)
      expect(gateway.closeEvents).toHaveBeenCalledExactlyOnceWith('offline-stream')
      expect(handlers.onOpen).not.toHaveBeenCalled()

      controller.networkAvailable()
      await vi.advanceTimersByTimeAsync(0)
      expect(gateway.openEvents).toHaveBeenCalledTimes(2)
      expect(handlers.onOpen).toHaveBeenCalledExactlyOnceWith(true)
    } finally {
      controller.stop()
      vi.useRealTimers()
    }
  })

  it('恢复前台可立即检查流，收到设备撤销就停止重试', async () => {
    const { gateway, emit } = fakeStreamGateway()
    const schedule = vi.fn(() => 1 as unknown as ReturnType<typeof setTimeout>)
    const handlers = { onEvent: vi.fn(), onOpen: vi.fn(), onClose: vi.fn(), onRepair: vi.fn() }
    const controller = new EventStreamController(gateway, () => CONN, handlers, schedule, vi.fn())
    controller.start()
    await flush()
    controller.wake(true)
    await flush()
    expect(gateway.openEvents).toHaveBeenCalledTimes(2)
    emit({ stream: 's1', event: { name: 'unauthorized' } })
    expect(handlers.onRepair).toHaveBeenCalledExactlyOnceWith('unauthorized', '设备已被撤销，请重新配对')
    controller.wake(true)
    expect(gateway.openEvents).toHaveBeenCalledTimes(2)
    // 只允许前台看门狗定时，不能安排重连。
    expect((schedule.mock.calls as unknown as Array<[unknown, number]>).filter(([, ms]) => ms !== 15_000)).toHaveLength(0)
  })

  it('前台流半开时看门狗按心跳超时重连，有心跳则保持', async () => {
    vi.useFakeTimers()
    const { gateway, emit } = fakeStreamGateway()
    const handlers = { onEvent: vi.fn(), onOpen: vi.fn(), onClose: vi.fn(), onUnavailable: vi.fn() }
    const controller = new EventStreamController(gateway, () => CONN, handlers)
    try {
      controller.start()
      await vi.advanceTimersByTimeAsync(0)
      // 网关每 20 秒心跳一次，连接正常时不应重连。
      for (let index = 0; index < 4; index++) {
        await vi.advanceTimersByTimeAsync(20_000)
        emit({ stream: 's1', event: { name: 'ping' } })
      }
      expect(gateway.openEvents).toHaveBeenCalledTimes(1)
      // 之后再也收不到帧（半开连接，原生层不报断开）。
      await vi.advanceTimersByTimeAsync(60_000)
      expect(gateway.openEvents).toHaveBeenCalledTimes(2)
      expect(handlers.onClose).toHaveBeenCalledTimes(1)
      expect(handlers.onOpen).toHaveBeenLastCalledWith(true)
      // 锁屏后不做检查，交给恢复前台时的 wake。
      controller.setForeground(false)
      const calls = gateway.openEvents.mock.calls.length
      await vi.advanceTimersByTimeAsync(120_000)
      expect(gateway.openEvents).toHaveBeenCalledTimes(calls)
    } finally {
      controller.stop()
      vi.useRealTimers()
    }
  })
})
