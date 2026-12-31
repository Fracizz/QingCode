import { afterEach, expect, it, vi } from 'vitest'
import { BrowserGateway, browserDeviceModel } from './browserGateway'

const SESSION = { id: 'web-device', desktopName: 'PC', version: '1', fingerprint: 'ab'.repeat(32), createdAt: 1 }
const origin = new URL('https://qingcode.example.test:8443')

afterEach(() => vi.unstubAllGlobals())

it('keeps the selected Hub computer separate from the browser device ID', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(SESSION, {
    headers: { 'X-QingCode-Hub-Device': 'office' },
  })))
  const connection = await new BrowserGateway(origin).browser.readSession()
  expect(connection).toMatchObject({ id: SESSION.id, hubDeviceId: 'office' })
})

it('以同源 Cookie 恢复会话并向 RPC 绑定当前设备', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ ok: false, error: { code: 'unauthorized', message: '未配对' } }, { status: 401 }))
    .mockResolvedValueOnce(Response.json(SESSION))
    .mockResolvedValueOnce(Response.json(SESSION))
    .mockResolvedValueOnce(Response.json({ ok: true, result: ['local'] }))
  vi.stubGlobal('fetch', fetcher)
  const gateway = new BrowserGateway(origin)
  await expect(gateway.browser.readSession()).resolves.toBeNull()
  await gateway.browser.pair('pairing-test')
  const connection = await gateway.browser.readSession()
  expect(connection).toEqual({ id: SESSION.id, name: 'PC', host: origin.hostname, port: 8443, desktopName: 'PC', fp: SESSION.fingerprint, createdAt: 1 })
  await expect(gateway.rpc(connection!, 'targets.list')).resolves.toEqual(['local'])
  expect(fetcher).toHaveBeenNthCalledWith(2, '/web/session', expect.objectContaining({ method: 'POST', credentials: 'same-origin' }))
  expect(fetcher).toHaveBeenNthCalledWith(4, '/web/rpc', expect.objectContaining({
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-QingCode-Device': SESSION.id },
  }))
})

it('导入连接信息时先核对网关指纹，匹配后才提交配对密码', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ fingerprint: 'bc'.repeat(32) }))
    .mockResolvedValueOnce(Response.json({ fingerprint: SESSION.fingerprint }))
    .mockResolvedValueOnce(Response.json(SESSION))
  vi.stubGlobal('fetch', fetcher)
  const gateway = new BrowserGateway(origin)
  await expect(gateway.browser.pair('pairing-test', SESSION.fingerprint)).rejects.toMatchObject({ code: 'fingerprint' })
  expect(fetcher).toHaveBeenCalledTimes(1)
  await gateway.browser.pair('pairing-test', SESSION.fingerprint)
  expect(fetcher.mock.calls.map(([path, request]) => [path, request?.method])).toEqual([
    ['/web/probe', 'GET'], ['/web/probe', 'GET'], ['/web/session', 'POST'],
  ])
  expect(JSON.parse(fetcher.mock.calls[2]![1]!.body as string)).toMatchObject({
    code: 'pairing-test', fingerprint: SESSION.fingerprint,
  })
})

it('配对时使用浏览器能提供的机型，取不到时回退为 Web', async () => {
  const android = (device: string) => `Mozilla/5.0 (Linux; Android 14; ${device}) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36`
  const hints = (model: string) => ({ getHighEntropyValues: async () => ({ model }) })
  await expect(browserDeviceModel({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' })).resolves.toBe('iPhone')
  await expect(browserDeviceModel({ userAgent: android('K'), userAgentData: hints('Pixel 8') })).resolves.toBe('Pixel 8')
  await expect(browserDeviceModel({ userAgent: android('zh-cn; 23127PN0CC Build/UKQ1.230804.001') })).resolves.toBe('23127PN0CC')
  await expect(browserDeviceModel({ userAgent: android('SM-S9180') })).resolves.toBe('SM-S9180')
  await expect(browserDeviceModel({ userAgent: android('K'), userAgentData: hints('') })).resolves.toBe('Web')
  await expect(browserDeviceModel({
    userAgent: android('K'), userAgentData: { getHighEntropyValues: () => Promise.reject(new Error('denied')) },
  })).resolves.toBe('Web')
  await expect(browserDeviceModel({ userAgent: 'Mozilla/5.0 (Android 14; Mobile; rv:130.0) Gecko/130.0 Firefox/130.0' })).resolves.toBe('Web')
})

it('网页登录限流时读取网关返回的剩余等待时间', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValueOnce(
    Response.json({ ok: false, error: { code: 'pair_locked', message: '尝试次数过多，请稍后再试' } },
      { status: 429, headers: { 'Retry-After': '237' } }),
  ))
  await expect(new BrowserGateway(origin).browser.pair('pairing-test')).rejects.toMatchObject({
    code: 'pair_locked', retryAfterSeconds: 237,
  })
})

it('订阅后按 NDJSON 逐行接收事件，保留跨分块的中文和撤销提示', async () => {
  const bytes = new TextEncoder().encode('invalid\n{"name":"target.state","payload":"中文"}\n{"name":"unauthorized"}\n')
  const split = bytes.indexOf(0xe4) + 1
  const body = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(bytes.subarray(0, split))
    controller.enqueue(bytes.subarray(split))
    controller.close()
  } })
  vi.stubGlobal('fetch', vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(SESSION))
    .mockResolvedValueOnce(new Response(body, { headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-QingCode-Link-Route': 'hub',
    } })))
  const gateway = new BrowserGateway(origin)
  const connection = await gateway.browser.readSession()
  const stream = await gateway.openEvents(connection!)
  expect(gateway.eventStreamRoute(connection!, stream)).toBe('hub')
  const onStream = vi.fn()
  const unsubscribe = gateway.onStream(onStream)
  try {
    await vi.waitFor(() => expect(onStream.mock.calls).toEqual([
      [{ stream, event: { name: 'target.state', payload: '中文' } }],
      [{ stream, event: { name: 'unauthorized' } }],
      [{ stream, closed: true, error: null, reason: 'peer_closed' }],
    ]))
  } finally {
    unsubscribe()
    await gateway.closeEvents(stream)
  }
})

it('只为小体积的桌面代发交接启用页面退出后的请求续传', async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(SESSION))
  vi.stubGlobal('fetch', fetcher)
  const gateway = new BrowserGateway(origin)
  const connection = await gateway.browser.readSession()
  await gateway.rpc(connection!, 'mobile.queue.put', { text: '队列消息' })
  await gateway.rpc(connection!, 'mobile.queue.put', { text: '汉'.repeat(8_000) })
  await gateway.rpc(connection!, 'targets.list')
  expect(fetcher.mock.calls.map(([, request]) => request?.keepalive)).toEqual([undefined, true, undefined, undefined])
})

it('换网取消正在等响应头的浏览器请求', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(SESSION))
    .mockImplementationOnce((_, options) => new Promise((_, reject) => {
      options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
    }))
  vi.stubGlobal('fetch', fetcher)
  const gateway = new BrowserGateway(origin)
  const connection = await gateway.browser.readSession()
  const attempt = new AbortController()
  const dialing = gateway.openEvents(connection!, attempt.signal)
  attempt.abort()
  await expect(dialing).rejects.toMatchObject({ name: 'AbortError' })
  expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
})

it('重连使用新的回放订阅标识，旧流不会接收到新请求的回放', async () => {
  const events = () => new Response(new ReadableStream(), { headers: { 'Content-Type': 'application/x-ndjson' } })
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(SESSION))
    .mockResolvedValueOnce(events())
    .mockResolvedValueOnce(events())
    .mockResolvedValueOnce(Response.json({ lastSeq: 0 }))
  vi.stubGlobal('fetch', fetcher)
  const gateway = new BrowserGateway(origin)
  const connection = (await gateway.browser.readSession())!
  const old = await gateway.openEvents(connection)
  const current = await gateway.openEvents(connection)
  await gateway.closeEvents(old)
  await gateway.rpc(connection, 'server.req', { targetId: 'local', method: 'codex.attach', params: { sinceSeq: 0 } })
  const clientIds = fetcher.mock.calls.slice(1).map(([, options]) =>
    new Headers(options?.headers).get('X-QingCode-Event-Client'))
  expect(clientIds[0]).not.toBe(clientIds[1])
  expect(clientIds[1]).toBe(clientIds[2])
  await gateway.closeEvents(current)
})
