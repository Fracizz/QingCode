import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'

/** 只在本机回环监听，所有已接受的套接字跟随面板和目标连接一起释放。 */
export async function previewListener(localPort: number, signal: AbortSignal, onDisconnect: () => void,
  accept: (socket: Socket) => void, release?: () => void): Promise<number> {
  const sockets = new Set<Socket>()
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    if (signal.aborted || sockets.size >= 32) {
      socket.destroy()
      return
    }
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))

    accept(socket)
  })

  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', close)
    server.removeListener('error', onDisconnect)
    for (const socket of sockets) socket.destroy()
    server.close()
    release?.()
  }
  try {
    signal.throwIfAborted()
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
