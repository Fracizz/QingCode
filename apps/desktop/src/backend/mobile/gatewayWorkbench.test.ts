import { createServer, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchLink } from '../../renderer/src/web/workbenchLink'
import type { WirePort } from '../router'
import { sendError } from './gatewayHttp'
import { isSecureWebOrigin, WorkbenchChannels } from './gatewayWorkbench'

const OWNER = { deviceId: 'device', origin: 'https://example.test' }

let server: Server
let base: string
let channels: WorkbenchChannels
let allowed: boolean
let backends: { received: unknown[]; port: WirePort; dispose: ReturnType<typeof vi.fn> }[]
const links: WorkbenchLink[] = []
const sockets = new Set<Socket>()
let webSocketAllowed = true

const dropConnections = () => { for (const socket of sockets) socket.destroy() }

function start(options: { graceMs?: number; maxUnackedBytes?: number } = {}) {
  channels = new WorkbenchChannels({
    root: 'unused', isAllowed: () => allowed, heartbeatMs: 20, ...options,
    createSession: () => {
      const backend = { received: [] as unknown[], port: null as unknown as WirePort, dispose: vi.fn() }
      backends.push(backend)
      return {
        attach: (port) => {
          backend.port = port
          port.on('message', ({ data }) => backend.received.push(data))
        },
        dispose: backend.dispose,
      }
    },
  })
}

beforeEach(async () => {
  allowed = true
  backends = []
  start()
  server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost')
    const run = async () => {
      if (!allowed) return sendError(res, 403, 'forbidden', '未授权')
      if (url.pathname.endsWith('/events')) return channels.openEvents(res, OWNER, url.searchParams)
      return url.pathname.endsWith('/send') ? channels.send(req, res, OWNER) : channels.close(req, res, OWNER)
    }
    run().catch(() => sendError(res, 500, 'internal', '失败'))
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('upgrade', (req, socket) => {
    const status = webSocketAllowed && allowed
      ? channels.openSocket(req, socket, OWNER, new URL(req.url!, 'http://localhost').searchParams) : 403
    if (status) socket.end(`HTTP/1.1 ${status} Rejected\r\nContent-Length: 0\r\n\r\n`)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  for (const link of links.splice(0)) link.close()
  channels.clear()
  dropConnections()
  await new Promise((resolve) => server.close(resolve))
})

function connect(request: typeof fetch = fetch) {
  const messages: unknown[] = []
  const events = { onSession: vi.fn(), onConnected: vi.fn(), onDenied: vi.fn() }
  const link = new WorkbenchLink({
    deviceId: 'device', onMessage: (message) => messages.push(message), ...events,
    openSocket: (path) => new WebSocket(`${base.replace('http', 'ws')}${path}`),
    fetch: (input, init) => request(`${base}${String(input)}`, init),
    wait: () => new Promise((resolve) => setTimeout(resolve, 5)),
  })
  links.push(link)
  link.start()
  return { link, messages, ...events }
}

const requests = (count: number, from = 0) => Array.from({ length: count }, (_, index) => ({ t: 'req', id: from + index, method: 'm' }))
const numbers = (count: number, from = 0) => Array.from({ length: count }, (_, index) => from + index)

describe.each(['WebSocket', 'HTTP'])('工作台通道（%s）', (transport) => {
  beforeEach(() => { webSocketAllowed = transport === 'WebSocket' })

  it('双向按顺序送达，包括换行和多字节内容', async () => {
    const { link, messages } = connect()
    await vi.waitFor(() => expect(backends).toHaveLength(1))
    for (const message of requests(200)) link.send(message)
    await vi.waitFor(() => expect(backends[0]!.received).toEqual(requests(200)))
    const large = '中文\n🙂'.repeat(100_000)
    backends[0]!.port.postMessage(large)
    for (const value of numbers(100)) backends[0]!.port.postMessage(value)
    await vi.waitFor(() => expect(messages).toEqual([large, ...numbers(100)]))
  })

  it('断线期间的消息在续接后补发，不丢不重', async () => {
    const { link, messages, onSession } = connect()
    await vi.waitFor(() => expect(backends).toHaveLength(1))
    for (let round = 0; round < 5; round++) {
      for (const value of numbers(20, round * 20)) backends[0]!.port.postMessage(value)
      for (const message of requests(20, round * 20)) link.send(message)
      dropConnections()
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
    await vi.waitFor(() => {
      expect(messages).toEqual(numbers(100))
      expect(backends[0]!.received).toEqual(requests(100))
    })
    expect(onSession).toHaveBeenCalledOnce()
    expect(backends).toHaveLength(1)
  })

  it('发送的回包丢失后重发，同一批请求只执行一次', async () => {
    let lost = false
    const { link } = connect(async (input, init) => {
      const response = await fetch(input, init)
      if (String(input).endsWith('/send') && !lost) {
        lost = true
        throw new TypeError('连接中断')
      }
      return response
    })
    await vi.waitFor(() => expect(backends).toHaveLength(1))
    link.send(requests(1)[0])
    link.send(requests(1, 1)[0])
    await vi.waitFor(() => expect(backends[0]!.received).toHaveLength(2))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(lost).toBe(true)
    expect(backends[0]!.received).toEqual(requests(2))
  })

  it('电脑端会话消失后新建会话，旧请求不会发到新会话', async () => {
    const { link, onSession } = connect()
    await vi.waitFor(() => expect(onSession).toHaveBeenCalledTimes(1))
    channels.clear()
    link.send(requests(1)[0])
    await vi.waitFor(() => expect(onSession).toHaveBeenCalledTimes(2))
    link.send(requests(1, 9)[0])
    await vi.waitFor(() => expect(backends[1]!.received).toEqual(requests(1, 9)))
    expect(backends[0]!.dispose).toHaveBeenCalledOnce()
  })

  it('收回授权后心跳断开会话并通知页面', async () => {
    const { onDenied } = connect()
    await vi.waitFor(() => expect(backends).toHaveLength(1))
    allowed = false
    await vi.waitFor(() => expect(onDenied).toHaveBeenCalledOnce())
    expect(backends[0]!.dispose).toHaveBeenCalledOnce()
  })

  it('页面关闭立即释放，异常断开在宽限期后释放，未确认数据过多时结束', async () => {
    const closed = connect()
    await vi.waitFor(() => expect(closed.onSession).toHaveBeenCalled())
    closed.link.close()
    await vi.waitFor(() => expect(backends[0]!.dispose).toHaveBeenCalledOnce())

    channels.clear()
    start({ graceMs: 20, maxUnackedBytes: 1000 })
    const controller = new AbortController()
    await fetch(`${base}/web/workbench/events`, { signal: controller.signal })
    controller.abort()
    await vi.waitFor(() => expect(backends[1]!.dispose).toHaveBeenCalledOnce())

    await fetch(`${base}/web/workbench/events`)
    backends[2]!.port.postMessage('x'.repeat(2000))
    expect(backends[2]!.dispose).toHaveBeenCalledOnce()
  })

  it('超过上限的单条请求在本地失败，不阻塞后续请求', async () => {
    const { link, messages } = connect()
    await vi.waitFor(() => expect(backends).toHaveLength(1))
    link.send({ t: 'req', id: 1, method: 'm', params: 'x'.repeat(25 * 1024 * 1024) })
    link.send(requests(1, 2)[0])
    await vi.waitFor(() => expect(backends[0]!.received).toEqual(requests(1, 2)))
    expect(messages).toEqual([expect.objectContaining({ id: 1, ok: false, error: expect.objectContaining({ code: 'too_large' }) })])
  })

  it('反向代理拒绝过大的批次时只让该请求失败，后续请求继续', async () => {
    const { link, messages } = connect(async (input, init) => String(init?.body ?? '').length > 1024 * 1024
      ? new Response(null, { status: 413 }) : fetch(input, init))
    await vi.waitFor(() => expect(backends).toHaveLength(1))
    link.send(requests(1)[0])
    link.send({ t: 'req', id: 1, method: 'm', params: 'x'.repeat(2 * 1024 * 1024) })
    link.send(requests(1, 2)[0])
    await vi.waitFor(() => expect(backends[0]!.received).toEqual([...requests(1), ...requests(1, 2)]))
    expect(messages).toEqual([expect.objectContaining({ id: 1, ok: false })])
  })

  it('WebSocket 不限页面数，只有退回 HTTP 时限制并说明原因', async () => {
    const pages = Array.from({ length: 12 }, () => connect())
    if (transport === 'WebSocket') {
      await vi.waitFor(() => expect(backends).toHaveLength(12))
      backends.forEach((backend, index) => backend.port.postMessage(index))
      await vi.waitFor(() => expect(pages.flatMap(({ messages }) => messages).sort((a, b) => Number(a) - Number(b))).toEqual(numbers(12)))
      return
    }
    const online = () => pages.filter(({ onSession }) => onSession.mock.calls.length)
    await vi.waitFor(() => {
      expect(online()).toHaveLength(4)
      for (const page of pages) if (!online().includes(page)) expect(page.onConnected).toHaveBeenCalledWith(false, true)
    })
    const [first] = online()
    first!.link.close()
    await vi.waitFor(() => expect(online()).toHaveLength(5))
  })

  it('只把 HTTPS 和本机地址视为安全来源', () => {
    expect(['https://a.test', 'http://localhost:38501', 'http://127.0.0.1:1', 'http://[::1]:1'].every(isSecureWebOrigin)).toBe(true)
    expect(['http://192.168.1.2:38501', 'http://localhost.a.test'].some(isSecureWebOrigin)).toBe(false)
  })
})
