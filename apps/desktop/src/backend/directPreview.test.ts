import { once } from 'node:events'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { expect, it, vi } from 'vitest'
import { PreviewChannels } from '../../../../packages/server/src/preview'
import { openDirectPreview } from './directPreview'

it('开发页面 WebSocket Upgrade 后仍双向透传，关闭后释放监听和远端套接字', async () => {
  const channels = new PreviewChannels()
  const controller = new AbortController()
  const request = vi.fn((method: string, params: unknown) => channels.request(method, params as Record<string, unknown>))
  const server = createServer()
  let closed = false
  server.on('upgrade', (_req, stream) => {
    stream.on('close', () => { closed = true })
    stream.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    stream.pipe(stream)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing port')
    const port = await openDirectPreview({ request, close() {}, codexSend() {} }, { port: address.port }, controller.signal, vi.fn())
    const socket = createConnection(port, '127.0.0.1')
    const ready = once(socket, 'data')
    socket.write('GET /hmr HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    expect(String((await ready)[0])).toContain('101 Switching Protocols')
    const response = once(socket, 'data')
    const data = Buffer.from([0x82, 2, 0, 0xff])
    socket.write(data)
    expect((await response)[0]).toEqual(data)
    controller.abort()
    await vi.waitFor(() => expect(closed).toBe(true))
    expect(request).toHaveBeenCalledWith('preview.close', { channel: 1 })
    await expect(once(createConnection(port, '127.0.0.1'), 'connect')).rejects.toMatchObject({ code: 'ECONNREFUSED' })
  } finally {
    controller.abort()
    channels.close()
    server.close()
  }
})

it('老版本不支持预览时不建立本地映射', async () => {
  const request = vi.fn(async () => null)
  await expect(openDirectPreview({ request, close() {}, codexSend() {} }, { port: 5173 }, new AbortController().signal, vi.fn())).rejects.toThrow()
  expect(request).toHaveBeenCalledExactlyOnceWith('preview.check', {}, 10_000)
})
