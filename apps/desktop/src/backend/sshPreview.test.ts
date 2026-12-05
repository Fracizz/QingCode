import { EventEmitter, once } from 'node:events'
import { createConnection } from 'node:net'
import { PassThrough } from 'node:stream'
import type { Client, ClientChannel } from 'ssh2'
import { expect, it, vi } from 'vitest'
import { sshPreviewListener } from './sshPreview'

it('经回环端口双向传输，并在 SSH 断开后关闭已有连接和监听', async () => {
  const ssh = new EventEmitter()
  const pipe = new PassThrough()
  const channel = Object.assign(pipe, { close: vi.fn(() => pipe.destroy()) }) as unknown as ClientChannel
  const forwardOut = vi.fn<Client['forwardOut']>((_ip, _sourcePort, host, _port, callback) => {
    if (host === '127.0.0.1') callback?.(new Error('Connection refused'), channel)
    else callback?.(undefined, channel)
    return client
  })
  const client = Object.assign(ssh, { forwardOut }) as unknown as Client
  const controller = new AbortController()
  const disconnected = vi.fn(() => controller.abort())
  const port = await sshPreviewListener(client)({ host: 'localhost', port: 3000 }, controller.signal, disconnected)
  const socket = createConnection({ host: '127.0.0.1', port })
  try {
    const response = once(socket, 'data')
    socket.write('preview')
    expect(await response).toEqual([Buffer.from('preview')])
    expect(forwardOut.mock.calls.map((args) => args.slice(2, 4))).toEqual([['127.0.0.1', 3000], ['::1', 3000]])

    const closed = once(socket, 'close')
    ssh.emit('close')
    await closed
    expect(disconnected).toHaveBeenCalledOnce()
    // 服务端 socket 的 close 与客户端的 close 先后不定（Windows 上客户端常先收到），等通道关闭再断言。
    await vi.waitFor(() => expect(channel.close).toHaveBeenCalledOnce())
    const retry = createConnection({ host: '127.0.0.1', port })
    await expect(once(retry, 'connect')).rejects.toMatchObject({ code: 'ECONNREFUSED' })
  } finally {
    controller.abort()
    socket.destroy()
  }
})
