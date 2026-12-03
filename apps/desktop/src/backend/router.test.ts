import { describe, expect, it, vi } from 'vitest'
import { logId } from '../../../../packages/server/src/log'
import { BackendDiagnostics } from './diagnostics'
import { BackendRouter, RouterError, toWireError, type WirePort } from './router'

class FakePort implements WirePort {
  readonly messages: unknown[] = []
  started = false
  closed = false
  private listener: ((e: { data: unknown }) => void) | null = null
  private closeListener?: () => void

  postMessage(message: unknown): void {
    this.messages.push(message)
  }

  on(_event: 'message', listener: (e: { data: unknown }) => void): void {
    this.listener = listener
  }

  onClose(listener: () => void): void {
    this.closeListener = listener
  }

  start(): void {
    this.started = true
  }

  close(): void {
    this.closed = true
    this.closeListener?.()
  }

  send(data: unknown): void {
    this.listener?.({ data })
  }
}

const req = (id: number, method: string, params?: unknown) => ({ t: 'req', id, method, params })

describe('BackendRouter', () => {
  it('替换或关闭渲染端口时释放该窗口的资源', async () => {
    const router = new BackendRouter()
    const detached = vi.fn()
    const list = vi.fn(() => [])
    router.onPortDetach(detached)
    router.register('targets.list', list)
    const first = new FakePort()
    const second = new FakePort()
    router.attachPort(first)
    router.attachPort(second)
    expect(detached).toHaveBeenCalledTimes(1)
    first.send(req(1, 'targets.list'))
    second.close()
    second.send(req(2, 'targets.list'))
    expect(detached).toHaveBeenCalledTimes(2)
    expect(list).not.toHaveBeenCalled()
  })

  it('调用已注册方法并回 ok:true', async () => {
    const port = new FakePort()
    const router = new BackendRouter()
    router.register('targets.list', () => [
      { id: 'local' as const, kind: 'local' as const, name: '本机' },
    ])
    router.attachPort(port)
    expect(port.started).toBe(true)

    port.send(req(1, 'targets.list'))
    await new Promise((resolve) => setImmediate(resolve))
    expect(port.messages).toEqual([
      { t: 'res', id: 1, ok: true, result: [{ id: 'local', kind: 'local', name: '本机' }] },
    ])
  })

  it('未知方法与未实现方法都转 ok:false', async () => {
    const port = new FakePort()
    const router = new BackendRouter()
    router.registerNotImplemented(['projects.list'])
    router.attachPort(port)

    port.send(req(7, 'nope'))
    port.send(req(8, 'projects.list', {}))
    await new Promise((resolve) => setImmediate(resolve))
    expect(port.messages).toEqual([
      { t: 'res', id: 7, ok: false, error: { code: 'unknown_method', message: '未知方法：nope' } },
      { t: 'res', id: 8, ok: false, error: { code: 'not_implemented', message: 'projects.list 尚未实现' } },
    ])
  })

  it('异步 handler 抛错也能转成结构化错误', async () => {
    const port = new FakePort()
    const router = new BackendRouter()
    router.register('targets.save', async () => {
      throw new RouterError('invalid_params', '主机不能为空')
    })
    router.attachPort(port)

    port.send(req(2, 'targets.save', {}))
    await new Promise((resolve) => setImmediate(resolve))
    expect(port.messages).toEqual([
      { t: 'res', id: 2, ok: false, error: { code: 'invalid_params', message: '主机不能为空' } },
    ])
  })

  it('忽略非法线消息并支持事件推送', () => {
    const port = new FakePort()
    const router = new BackendRouter()
    router.attachPort(port)
    port.send({ t: 'res', id: 1, ok: true, result: 1 })
    port.send(null)
    expect(port.messages).toHaveLength(0)

    router.emit('target.state', { id: 'local', state: 'ready' })
    expect(port.messages).toEqual([
      { t: 'evt', name: 'target.state', payload: { id: 'local', state: 'ready' } },
    ])
  })

  it('占位注册不会覆盖先注册的真实实现', async () => {
    const port = new FakePort()
    const router = new BackendRouter()
    router.register('projects.list', () => [{ id: 'p1', targetId: 'local', name: 'p', path: 'C:\\p', lastOpenedAt: 1, trusted: true }])
    router.registerNotImplemented(['projects.list'])
    router.attachPort(port)

    port.send(req(9, 'projects.list', { targetId: 'local' }))
    await new Promise((resolve) => setImmediate(resolve))
    expect(port.messages[0]).toMatchObject({ t: 'res', id: 9, ok: true })
  })

  it('重建通道时关闭旧 port 且旧通道请求不再回包', async () => {
    const oldPort = new FakePort()
    const newPort = new FakePort()
    const router = new BackendRouter()
    router.register('targets.list', () => [])
    router.attachPort(oldPort)
    router.attachPort(newPort)

    expect(oldPort.closed).toBe(true)
    oldPort.send(req(3, 'targets.list'))
    await new Promise((resolve) => setImmediate(resolve))
    expect(newPort.messages).toHaveLength(0)

    newPort.send(req(4, 'targets.list'))
    await new Promise((resolve) => setImmediate(resolve))
    expect(newPort.messages).toEqual([{ t: 'res', id: 4, ok: true, result: [] }])
  })

  it('只投递匹配目标与 Agent 的回复，逾时或断开后的回复不会进入共享事件总线', async () => {
    vi.useFakeTimers()
    try {
      const router = new BackendRouter()
      const port = new FakePort()
      router.attachPort(port)
      const observer = vi.fn()
      router.onEmit(observer)
      const received = vi.fn()
      let wireMessage: unknown
      router.register('codex.send', ({ msg }) => { wireMessage = msg })
      const request = async (signal?: AbortSignal) => {
        await router.invoke('codex.send', { targetId: 'local', agent: 'claude', msg: { id: 7, method: 'thread/read' } }, {
          ...(signal ? { signal } : {}), receive: received,
        })
        return (wireMessage as { id: string }).id
      }
      const emit = (id: string) => router.emit('codex.recv', { targetId: 'local', agent: 'claude', seq: null, msg: { id, result: {} } })

      const liveId = await request()
      router.emit('codex.recv', { targetId: 'local', agent: 'codex', seq: null, msg: { id: liveId, result: {} } })
      router.emit('codex.recv', { targetId: 'other', agent: 'claude', seq: null, msg: { id: liveId, result: {} } })
      expect(received).not.toHaveBeenCalled()
      emit(liveId)
      emit(liveId)
      expect(received).toHaveBeenCalledExactlyOnceWith({ targetId: 'local', agent: 'claude', seq: null, msg: { id: 7, result: {} } })

      const device = new AbortController()
      const canceledId = await request(device.signal)
      device.abort()
      emit(canceledId)
      const expiredId = await request()
      await vi.advanceTimersByTimeAsync(30_000)
      emit(expiredId)

      expect(received).toHaveBeenCalledTimes(1)
      expect(observer).not.toHaveBeenCalled()
      expect(port.messages).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('toWireError', () => {
  it('区分 RouterError 与普通 Error', () => {
    expect(toWireError(new RouterError('auth', '拒绝'))).toEqual({ code: 'auth', message: '拒绝' })
    expect(toWireError(new Error('boom'))).toEqual({ code: 'internal', message: 'boom' })
    expect(toWireError('boom')).toEqual({ code: 'internal', message: 'boom' })
  })
})

it('记录桌面与手机发送的确认或超时，并用转发请求 ID 关联且省略正文', async () => {
  vi.useFakeTimers()
  try {
    const logger = { info: vi.fn(), warn: vi.fn() }
    const router = new BackendRouter(new BackendDiagnostics(logger))
    const send = vi.fn()
    router.register('codex.send', send)
    const targetId = 'target'
    const msg = { id: 'c1', method: 'turn/start', params: { input: ['private prompt'] } }
    await router.invoke('codex.send', { targetId, agent: 'claude', msg })
    router.emit('codex.recv', { targetId, agent: 'claude', seq: null, msg: { id: msg.id, result: {} } })
    expect(logger.info.mock.calls.flat()).toEqual(expect.arrayContaining([
      expect.stringContaining(`agent=claude method=turn/start request=${logId(msg.id)} outcome=acknowledged`),
    ]))

    const mobile = new AbortController()
    await router.invoke('codex.send', { targetId, agent: 'pi', msg }, {
      signal: mobile.signal,
      receive: vi.fn(),
    })
    const forwardedId = send.mock.lastCall?.[0].msg.id
    expect(forwardedId).not.toBe(msg.id)
    mobile.abort(new DOMException('private timeout text', 'TimeoutError'))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`agent=pi method=turn/start request=${logId(forwardedId)} outcome=timeout`),
    )
    const logged = [...logger.info.mock.calls, ...logger.warn.mock.calls].flat().join(' ')
    expect(logged).not.toContain('private')
  } finally {
    vi.useRealTimers()
  }
})

it('等待桌面发送回包超过 30 秒时记录超时', async () => {
  vi.useFakeTimers()
  try {
    const logger = { info: vi.fn(), warn: vi.fn() }
    const router = new BackendRouter(new BackendDiagnostics(logger))
    router.register('codex.send', vi.fn())
    await router.invoke('codex.send', { targetId: 'local', msg: { id: 'c1', method: 'turn/steer' } })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(logger.warn).toHaveBeenCalledOnce()
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('source=desktop target='),
    )
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`agent=codex method=turn/steer request=${logId('c1')} outcome=timeout`),
    )
  } finally {
    vi.useRealTimers()
  }
})
