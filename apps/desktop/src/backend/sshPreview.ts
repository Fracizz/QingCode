import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import type { Client, ClientChannel } from 'ssh2'
import { dialTarget } from './sshTransport'
import type { OpenSshPreview, SshPreviewEndpoint, SshTestContext } from './types'

type PreviewConnection = Pick<Client, 'forwardOut' | 'once' | 'removeListener'>

export function sshPreviewListener(client: PreviewConnection, releaseClient?: () => void): OpenSshPreview {
  return async ({ host, port, localPort = 0 }, signal, onDisconnect) => {
    const sockets = new Set<Socket>()
    const addresses = host && host !== 'localhost' ? [host] : ['127.0.0.1', '::1']
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      if (signal.aborted) {
        socket.destroy()
        return
      }
      sockets.add(socket)
      socket.on('error', () => socket.destroy())
      socket.once('close', () => sockets.delete(socket))

      const forward = (index: number): void => {
        const address = addresses[index]
        if (socket.destroyed || signal.aborted) return
        if (!address) {
          socket.destroy()
          return
        }
        const opened = (err: Error | undefined, channel: ClientChannel) => {
          if (err) {
            forward(index + 1)
            return
          }
          channel.on('error', () => socket.destroy())
          if (socket.destroyed || signal.aborted) {
            channel.close()
            return
          }
          socket.once('close', () => channel.close())
          channel.once('close', () => socket.destroy())
          socket.pipe(channel).pipe(socket)
        }
        try {
          // 仅连接目标机回环地址；传输原始 TCP，HTTP Upgrade 也使用同一通道。
          client.forwardOut('127.0.0.1', socket.remotePort ?? 0, address, port, opened)
        } catch {
          socket.destroy()
        }
      }
      forward(0)
    })

    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      signal.removeEventListener('abort', close)
      client.removeListener('close', onDisconnect)
      client.removeListener('error', onDisconnect)
      server.removeListener('error', onDisconnect)
      for (const socket of sockets) socket.destroy()
      server.close()
      releaseClient?.()
    }
    try {
      signal.throwIfAborted()
      client.once('close', onDisconnect)
      client.once('error', onDisconnect)
      signal.addEventListener('abort', close, { once: true })
      const listen = async (listenPort: number) => {
        signal.throwIfAborted()
        const listening = once(server, 'listening', { signal })
        server.listen({ host: '127.0.0.1', port: listenPort, signal })
        await listening
      }
      try {
        await listen(localPort)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (!localPort || (code !== 'EADDRINUSE' && code !== 'EACCES')) throw error
        await listen(0)
      }
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('无法获取本机预览端口')
      server.on('error', onDisconnect)
      return address.port
    } catch (error) {
      close()
      throw error
    }
  }
}

/** SSH 目标用 TLS 加速对话时，按需单独建立预览连接，沿用同一指纹验证。 */
export async function connectSshPreview(
  context: SshTestContext, endpoint: SshPreviewEndpoint, signal: AbortSignal, onDisconnect: () => void,
): Promise<number> {
  const { client, stopVerifying } = await dialTarget(context, signal)
  return sshPreviewListener(client, () => {
    stopVerifying()
    client.destroy()
  })(endpoint, signal, onDisconnect)
}
