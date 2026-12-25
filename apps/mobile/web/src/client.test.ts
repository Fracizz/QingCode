import { describe, expect, it, vi } from 'vitest'
import { createGateway, deviceConnectionParams, GatewayClient, setGateway, unwrapRpcResult } from './client'
import { copyWithFeedback } from './clipboard'
import { NativeRequestError } from './native'
import { clearToasts, useToasts } from './toast'
import type { Connection } from './types'

type FakeNative = ConstructorParameters<typeof GatewayClient>[0]
const asNative = (fake: { call: unknown; onStream: unknown }): FakeNative => fake as FakeNative

const CONN: Connection = {
  id: 'c1',
  name: '电脑',
  host: 'frp.example.com',
  port: 7001,
  fp: 'ef'.repeat(32),
  token: 'tok',
  desktopName: 'PC',
  createdAt: 0,
}

const LAN_CONN = { ...CONN, lan: '192.168.1.23:38500' }
const LAN = { host: '192.168.1.23', port: 38500 }

describe('unwrapRpcResult', () => {
  it('裸结果原样返回，{ok,result} 信封再解一层，错误信封抛错', () => {
    expect(unwrapRpcResult({ path: '/root', entries: [] })).toEqual({ path: '/root', entries: [] })
    expect(unwrapRpcResult({ ok: true, result: [1, 2] })).toEqual([1, 2])
    expect(unwrapRpcResult(null)).toBeNull()
    expect(unwrapRpcResult({ t: 'res', ok: true, result: 1 })).toEqual({ t: 'res', ok: true, result: 1 })
    expect(() => unwrapRpcResult({ ok: false, error: { code: 'not_connected', message: '未连接' } })).toThrow(
      NativeRequestError,
    )
    try {
      unwrapRpcResult({ ok: false, error: { code: 'not_connected', message: '未连接' } })
    } catch (err) {
      expect(err).toMatchObject({ code: 'not_connected', message: '未连接' })
    }
  })
})

describe('GatewayClient', () => {
  it('浏览器模拟按目标维护网关支持的会话未读状态', async () => {
    const gateway = createGateway()
    const list = (targetId: string) => gateway.rpc(CONN, 'server.req', { targetId, method: 'thread.unread.list' })
    const mark = (unread: boolean) => gateway.rpc(CONN, 'server.req', {
      targetId: 'local', method: 'thread.unread.set', params: { threadId: 't-demo', agent: 'claude', unread },
    })

    await expect(list('local')).resolves.toEqual({ threads: [] })
    await expect(mark(true)).resolves.toEqual({ changed: true })
    await expect(mark(true)).resolves.toEqual({ changed: false })
    await expect(list('local')).resolves.toEqual({ threads: [{ threadId: 't-demo', agent: 'claude', at: expect.any(Number) }] })
    await expect(list('ssh-93')).resolves.toEqual({ threads: [] })
    await expect(mark(false)).resolves.toEqual({ changed: true })
    await expect(list('local')).resolves.toEqual({ threads: [] })
  })

  it('rpc 带上 host/port/fp/token 与 method/params，并兼容 agent', async () => {
    const call = vi.fn(async (_method: string, _params?: unknown) => ({ ok: true, result: { done: true } }))
    const onStream = vi.fn(() => () => undefined)
    const gateway = new GatewayClient(asNative({ call, onStream }))

    await expect(gateway.rpc(CONN, 'server.req', { targetId: 'local', method: 'ping' })).resolves.toEqual({
      done: true,
    })
    expect(call).toHaveBeenCalledWith('rpc', {
      host: 'frp.example.com',
      port: 7001,
      fp: CONN.fp,
      token: 'tok',
      method: 'server.req',
      params: { targetId: 'local', method: 'ping' },
    })

    await gateway.rpc(CONN, 'codex.send', { msg: { id: 1 } }, 'claude')
    expect(call).toHaveBeenLastCalledWith('rpc', expect.objectContaining({ agent: 'claude' }))
  })

  it('probe / pair / events / storage / clipboard 参数形状符合原生桥约定', async () => {
    const call = vi.fn(async (method: string) => (method === 'events.open' ? 's7' : { ok: true }))
    const gateway = new GatewayClient(asNative({ call, onStream: () => () => undefined }))

    await gateway.probe('192.168.1.2', 38500)
    expect(call).toHaveBeenCalledWith('probe', { host: '192.168.1.2', port: 38500 }, undefined)

    await gateway.pair(
      { host: 'h', port: 38500, fp: CONN.fp, name: 'PC', code: 'secret' },
      '我的手机',
    )
    expect(call).toHaveBeenCalledWith('pair', {
      host: 'h',
      port: 38500,
      fp: CONN.fp,
      code: 'secret',
      deviceName: '我的手机',
    })

    await expect(gateway.openEvents(CONN)).resolves.toBe('s7')
    expect(call).toHaveBeenCalledWith('events.open', {
      host: CONN.host,
      port: CONN.port,
      fp: CONN.fp,
      token: CONN.token,
      linkRoute: true,
    })
    await gateway.closeEvents('s7')
    expect(call).toHaveBeenCalledWith('events.close', { stream: 's7' })
    await gateway.storageSet('connections', null)
    expect(call).toHaveBeenCalledWith('storage.set', { key: 'connections', value: null })
    await gateway.readClipboard()
    expect(call).toHaveBeenCalledWith('clipboard.read', {})
  })

  it('events.open 返回非字符串时报错', async () => {
    const call = vi.fn(async () => ({ stream: 1 }))
    const gateway = new GatewayClient(asNative({ call, onStream: () => () => undefined }))
    await expect(gateway.openEvents(CONN)).rejects.toBeInstanceOf(NativeRequestError)
  })

  it.each([1, undefined])('版本号不同时允许协议 %s 的电脑配对和使用', async (protocol) => {
    const draft = { host: CONN.host, port: CONN.port, fp: CONN.fp, name: CONN.name, code: 'pair-code' }
    let fingerprint = 'ab'.repeat(32)
    const call = vi.fn(async (method: string) => {
      if (method === 'probe') return { fingerprint, version: '0.0.5-beta.76', protocol }
      if (method === 'updates.status') return { versionName: '0.0.5-beta.75' }
      if (method === 'pair') return { token: CONN.token }
      if (method === 'events.open') return 's7'
      if (method === 'rpc') return { lastSeq: 1 }
      throw new Error(`Unexpected request: ${method}`)
    })
    const gateway = new GatewayClient(asNative({ call, onStream: () => () => undefined }), true)

    await expect(gateway.pair(draft, 'Android')).rejects.toMatchObject({ code: 'fingerprint' })
    expect(call.mock.calls.map(([method]) => method)).toEqual(['probe'])
    fingerprint = CONN.fp
    await expect(gateway.probe(CONN.host, CONN.port, CONN.fp)).resolves.toMatchObject({ version: '0.0.5-beta.76' })
    await expect(gateway.pair(draft, 'Android')).resolves.toMatchObject({ token: CONN.token })
    await expect(gateway.openEvents(CONN)).resolves.toBe('s7')
    await expect(gateway.rpc(CONN, 'server.req', { targetId: 'local', method: 'codex.attach', params: { sinceSeq: 0 } })).resolves.toEqual({ lastSeq: 1 })
    expect(call.mock.calls.map(([method]) => method)).toEqual(['probe', 'probe', 'probe', 'pair', 'probe', 'probe', 'events.open', 'rpc'])
  })

  it('协议不受支持时拦截配对和重连，恢复后沿用原来令牌', async () => {
    let protocol: number | null = 1
    const call = vi.fn(async (method: string, _params?: unknown) => {
      if (method === 'probe') {
        if (protocol === null) throw new NativeRequestError('探测超时', 'timeout')
        return { fingerprint: CONN.fp, version: '0.0.5-beta.49', protocol }
      }
      if (method === 'updates.status') return { versionName: '0.0.5' }
      if (method === 'events.open') return 's7'
      if (method === 'rpc') return []
      throw new Error(`Unexpected request: ${method}`)
    })
    const gateway = new GatewayClient(asNative({ call, onStream: () => () => undefined }), true)

    await expect(Promise.all([gateway.openEvents(CONN), gateway.rpc(CONN, 'targets.list')])).resolves.toEqual(['s7', []])
    // 一条留给事件流，一条留给紧接着的 RPC；并行的 RPC 不再另行探测。
    expect(call.mock.calls.filter(([method]) => method === 'probe')).toHaveLength(2)
    protocol = 2
    const mismatched = await Promise.allSettled([gateway.openEvents(CONN), gateway.rpc(CONN, 'targets.list')])
    expect(mismatched).toMatchObject([
      { status: 'rejected', reason: { code: 'incompatible_protocol', message: expect.stringMatching(/0\.0\.5.*0\.0\.5-beta\.49/) } },
      { status: 'rejected', reason: { code: 'incompatible_protocol' } },
    ])
    await expect(gateway.pair({ ...CONN, code: 'pair-code' }, 'Android')).rejects.toMatchObject({ code: 'incompatible_protocol' })
    protocol = null
    await expect(gateway.openEvents(CONN)).rejects.toMatchObject({ code: 'incompatible_protocol' })
    await expect(gateway.rpc(CONN, 'targets.list')).rejects.toMatchObject({ code: 'incompatible_protocol' })
    expect(call.mock.calls.some(([method]) => method === 'pair')).toBe(false)
    expect(call.mock.calls.filter(([method]) => method === 'events.open' || method === 'rpc')).toHaveLength(2)
    protocol = 1
    await expect(gateway.openEvents(CONN)).resolves.toBe('s7')
    expect(call).toHaveBeenLastCalledWith('events.open', expect.objectContaining({ token: CONN.token }))
    expect(call.mock.calls.filter(([method]) => method === 'updates.status')).toHaveLength(1)
    protocol = 2
    await expect(gateway.probe(CONN.host, CONN.port, CONN.fp)).rejects.toMatchObject({ code: 'incompatible_protocol' })
    protocol = null
    await expect(gateway.openEvents({ ...CONN })).rejects.toMatchObject({ code: 'incompatible_protocol' })
  })

  it('版本探测不可用时尝试按配对指纹连接', async () => {
    const call = vi.fn(async (method: string) => {
      if (method === 'probe') throw new NativeRequestError('网关不支持探测', 'gateway')
      if (method === 'events.open') return 's7'
      throw new Error(`Unexpected request: ${method}`)
    })
    const gateway = new GatewayClient(asNative({ call, onStream: () => () => undefined }), true)
    await expect(gateway.openEvents(CONN)).resolves.toBe('s7')
    expect(call).toHaveBeenLastCalledWith('events.open', expect.objectContaining({ fp: CONN.fp, token: CONN.token }))
  })

  it('已接入的旧版网关可继续读取模型，重连时再检查协议', async () => {
    vi.useFakeTimers()
    const call = vi.fn(async (method: string) => {
      if (method === 'probe') return { fingerprint: CONN.fp, version: '0.0.5-beta.49' }
      if (method === 'events.open') return 'legacy-stream'
      if (method === 'rpc') return null
      throw new Error(`Unexpected request: ${method}`)
    })
    const gateway = new GatewayClient(asNative({ call, onStream: () => () => undefined }), true)
    try {
      await gateway.openEvents(CONN)
      await vi.advanceTimersByTimeAsync(31_000)
      await gateway.rpc(CONN, 'codex.send', { targetId: 'local', msg: { id: 'model', method: 'model/list' } })
      expect(call.mock.calls.map(([method]) => method)).toEqual(['probe', 'probe', 'events.open', 'rpc'])
      await gateway.openEvents(CONN)
      expect(call.mock.calls.map(([method]) => method)).toEqual(['probe', 'probe', 'events.open', 'rpc', 'probe', 'probe', 'events.open'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('配对用公网地址，重连选中局域网后 RPC 和下载跟随，写入失败不重发', async () => {
    const call = vi.fn(async (method: string, _params: unknown, _timeoutMs?: number) => {
      if (method === 'probe') return { fingerprint: CONN.fp }
      if (method === 'pair') return { token: CONN.token }
      if (method === 'events.open') return 'lan-stream'
      if (method === 'rpc') throw new NativeRequestError('连接中断', 'network')
      throw new Error(`Unexpected request: ${method}`)
    })
    const gateway = new GatewayClient(asNative({ call, onStream: () => () => undefined }), true)

    await gateway.pair({ ...LAN_CONN, code: 'pair-code' }, 'Android')
    expect(call.mock.calls.map(([, params]) => params)).toEqual([
      { host: CONN.host, port: CONN.port, fp: CONN.fp },
      expect.objectContaining({ host: CONN.host, code: 'pair-code' }),
    ])
    call.mockClear()
    const stream = gateway.openEvents(LAN_CONN)
    const send = gateway.rpc(LAN_CONN, 'codex.send', { msg: { id: 1 } })
    await expect(stream).resolves.toBe('lan-stream')
    await expect(send).rejects.toMatchObject({ code: 'network' })
    setGateway(gateway)
    try {
      await expect(deviceConnectionParams(LAN_CONN)).resolves.toEqual({ ...LAN, fp: CONN.fp, token: CONN.token })
    } finally {
      setGateway(null)
    }
    expect(call.mock.calls).toEqual([
      ['probe', { ...LAN, fp: CONN.fp }, 800],
      ['events.open', { ...LAN, fp: CONN.fp, token: CONN.token, linkRoute: true }],
      ['rpc', { ...LAN, fp: CONN.fp, token: CONN.token, method: 'codex.send', params: { msg: { id: 1 } } }],
    ])
    expect(LAN_CONN).toMatchObject({ host: CONN.host, port: CONN.port })
  })

  it('切到另一台电脑后，原电脑保留的流仍记得局域网线路，关闭后才忘记', async () => {
    let next = 0
    const call = vi.fn(async (method: string, _params: unknown) => {
      if (method === 'probe') return { fingerprint: CONN.fp }
      return method === 'events.open' ? `s${++next}` : { ok: true }
    })
    const gateway = new GatewayClient(asNative({ call, onStream: () => () => undefined }), true)
    const first = await gateway.openEvents(LAN_CONN)
    await gateway.openEvents({ ...CONN, id: 'other' })
    expect(gateway.viaLan(LAN_CONN)).toBe(true)
    await gateway.resumeEvents(first)
    expect(call).toHaveBeenLastCalledWith('events.resume', { stream: first })
    await gateway.rpc(LAN_CONN, 'targets.list')
    expect(call).toHaveBeenLastCalledWith('rpc', expect.objectContaining(LAN))
    await gateway.closeEvents(first)
    expect(gateway.viaLan(LAN_CONN)).toBe(false)
  })

  it.each(['timeout', 'network', 'fingerprint'])('局域网探测遇到 %s 时仅向公网主地址发送令牌', async (failure) => {
    const call = vi.fn(async (method: string, params: { host: string }) => {
      if (method === 'probe') {
        if (params.host !== LAN.host) return { fingerprint: CONN.fp }
        if (failure === 'fingerprint') return { fingerprint: 'aa'.repeat(32) }
        throw new NativeRequestError('局域网不可达', failure)
      }
      if (method === 'events.open') return 'public-stream'
      if (method === 'rpc') return []
      throw new Error(`Unexpected request: ${method}`)
    })
    const gateway = new GatewayClient(asNative({ call, onStream: () => () => undefined }), true)

    await expect(Promise.all([gateway.openEvents(LAN_CONN), gateway.rpc(LAN_CONN, 'targets.list')]))
      .resolves.toEqual(['public-stream', []])
    expect(call.mock.calls.map(([method, params]) => [method, params.host])).toEqual([
      ['probe', LAN.host], ['probe', CONN.host], ['probe', CONN.host], ['events.open', CONN.host], ['rpc', CONN.host],
    ])
    expect(call.mock.calls[0]?.[1]).toEqual({ ...LAN, fp: CONN.fp })
  })

  it.each(['network', 'fingerprint', 'unauthorized'])('局域网事件流拨号失败 %s 按错误类型处理', async (failure) => {
    const call = vi.fn(async (method: string, params: { host: string }) => {
      if (method === 'probe') return { fingerprint: CONN.fp }
      if (method === 'events.open') {
        if (params.host === LAN.host) throw new NativeRequestError('建立事件流失败', failure)
        return 'public-stream'
      }
      throw new Error(`Unexpected request: ${method}`)
    })
    const gateway = new GatewayClient(asNative({ call, onStream: () => () => undefined }), true)
    const opened = gateway.openEvents(LAN_CONN)
    if (failure === 'unauthorized') {
      await expect(opened).rejects.toMatchObject({ code: failure })
      expect(call.mock.calls.map(([, params]) => params.host)).toEqual([LAN.host, LAN.host])
    } else {
      await expect(opened).resolves.toBe('public-stream')
      expect(call.mock.calls.map(([, params]) => params.host)).toEqual([LAN.host, LAN.host, CONN.host, CONN.host, CONN.host])
    }
  })

  it('换网后忽略上一次探测的迟到结果', async () => {
    const call = vi.fn(async (_method: string, _params: unknown, _timeoutMs?: number) => ({ fingerprint: CONN.fp }))
    const gateway = new GatewayClient(asNative({ call, onStream: () => () => undefined }), true)
    const controller = new AbortController()
    const opened = gateway.openEvents(LAN_CONN, controller.signal)
    controller.abort()
    await expect(opened).rejects.toMatchObject({ name: 'AbortError' })
    expect(call.mock.calls).toEqual([['probe', { ...LAN, fp: CONN.fp }, 800]])
  })

  it.each([
    // [局域网应答毫秒, 主地址应答毫秒（null 为不通）, 选中的地址, 建立耗时]
    [30, 200, LAN.host, 30],
    [250, 50, LAN.host, 250],
    [null, 50, CONN.host, 300],
    [null, 400, CONN.host, 500],
    [600, null, LAN.host, 600],
  ])('局域网 %s ms、主地址 %s ms 应答时选 %s，用时 %s ms', async (lanMs, primaryMs, chosen, elapsed) => {
    vi.useFakeTimers()
    const answer = (ms: number | null) => new Promise((resolve, reject) => {
      setTimeout(() => ms === null ? reject(new NativeRequestError('超时', 'timeout')) : resolve({ fingerprint: CONN.fp }), ms ?? 800)
    })
    const call = vi.fn(async (method: string, params: { host: string }) => {
      if (method === 'probe') return answer(params.host === LAN.host ? lanMs : primaryMs)
      if (method === 'events.open') return params.host
      throw new Error(`Unexpected request: ${method}`)
    })
    const gateway = new GatewayClient(asNative({ call, onStream: () => () => undefined }), true)
    try {
      const started = Date.now()
      let openedAt = 0
      const opened = gateway.openEvents(LAN_CONN).then((host) => { openedAt = Date.now(); return host })
      await vi.advanceTimersByTimeAsync(2_000)
      await expect(opened).resolves.toBe(chosen)
      expect(openedAt - started).toBe(elapsed)
      // 在家时局域网很快应答，不再占用 Hub。
      if (elapsed < 100) expect(call.mock.calls.every(([, params]) => params.host === LAN.host)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

it('复制复用原生剪贴板，会话复制可以始终显示应用反馈', async () => {
  const call = vi.fn()
    .mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce({ ok: true, systemFeedback: true })
    .mockResolvedValueOnce({ ok: true, systemFeedback: true })
    .mockRejectedValueOnce(new NativeRequestError('系统剪贴板不可用', 'clipboard'))
  vi.stubGlobal('window', { QnNative: {} })
  setGateway(new GatewayClient(asNative({ call, onStream: () => () => undefined })))
  try {
    await copyWithFeedback('回复')
    expect(call).toHaveBeenCalledWith('clipboard.write', { text: '回复' }, undefined)
    expect(useToasts.getState().items).toMatchObject([{ message: '已复制', tone: 'ok' }])
    await copyWithFeedback('回复')
    expect(useToasts.getState().items).toHaveLength(0)
    await copyWithFeedback('# 完整对话', { showSuccessInApp: true, success: '已复制完整对话 Markdown' })
    expect(useToasts.getState().items).toMatchObject([{ message: '已复制完整对话 Markdown', tone: 'ok' }])
    await copyWithFeedback('回复')
    expect(useToasts.getState().items).toMatchObject([{ message: '系统剪贴板不可用', tone: 'error' }])
  } finally {
    setGateway(null)
    clearToasts()
    vi.unstubAllGlobals()
  }
})
