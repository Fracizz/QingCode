import { once } from 'node:events'
import { createConnection, type Socket } from 'node:net'
import { PREVIEW_CHUNK_LIMIT, PreviewChunk, previewEndpoint } from '@qn/protocol'

type Channel = { socket: Socket; reading?: boolean; writing?: boolean; lease?: NodeJS.Timeout }

/** 由已鉴权的直连会话持有，断开或撤销授权时一起销毁。 */
export class PreviewChannels {
  private readonly channels = new Map<number, Channel>()
  private next = 1

  close(): void {
    for (const { socket, lease } of this.channels.values()) {
      clearTimeout(lease)
      socket.destroy()
    }
    this.channels.clear()
  }

  async request(method: string, params: Record<string, unknown> | null): Promise<unknown> {
    if (method === 'preview.check') return { version: 1 }
    if (method === 'preview.open') {
      const endpoint = previewEndpoint(params)
      if (!endpoint || this.channels.size >= 32) throw new Error('Invalid preview endpoint or channel limit reached')
      const channel = this.next++
      const addresses = endpoint.host === 'localhost' ? ['127.0.0.1', '::1'] : [endpoint.host!]
      for (const host of addresses) {
        const socket = createConnection({ host, port: endpoint.port, allowHalfOpen: true })
        const state: Channel = { socket }
        this.channels.set(channel, state)
        socket.on('error', () => socket.destroy())
        try {
          await once(socket, 'connect', { signal: AbortSignal.timeout(5000) })
          socket.setNoDelay()
          // 页面消失或打开响应丢失时也能回收，正常长轮询每 15 秒续期。
          state.lease = setTimeout(() => {
            socket.destroy()
            this.channels.delete(channel)
          }, 90_000).unref()
          socket.on('close', () => {
            if (socket.readableLength) return
            clearTimeout(state.lease)
            this.channels.delete(channel)
          })
          return { channel }
        } catch {
          socket.destroy()
          if (!this.channels.delete(channel)) break
        }
      }
      throw new Error('Preview service unavailable')
    }
    const channel = params?.channel
    if (typeof channel !== 'number') throw new Error('Invalid preview channel')
    const state = this.channels.get(channel)
    if (method === 'preview.close') {
      clearTimeout(state?.lease)
      state?.socket.destroy()
      this.channels.delete(channel)
      return null
    }
    if (!state) throw new Error('Preview channel closed')
    state.lease?.refresh()
    const { socket } = state
    if (method === 'preview.read' && !state.reading) {
      state.reading = true
      try {
        // 只按需读一块，浏览器消费不及时就让 TCP 自动背压。空块用于长连接保活。
        if (!socket.readableLength && !socket.readableEnded && !socket.destroyed) {
          await new Promise<void>((resolve) => {
            const finish = () => {
              clearTimeout(timer)
              socket.off('readable', finish).off('close', finish).off('end', finish)
              resolve()
            }
            const timer = setTimeout(finish, 15_000)
            socket.once('readable', finish).once('close', finish).once('end', finish)
          })
        }
        const bytes = socket.read(Math.min(socket.readableLength, PREVIEW_CHUNK_LIMIT)) as Buffer | null
        if (bytes) return new PreviewChunk(bytes)
        if (socket.destroyed || socket.readableEnded) return null
        return new PreviewChunk(new Uint8Array())
      } finally {
        state.reading = false
      }
    }
    if (method === 'preview.end') {
      socket.end()
      return null
    }
    if (method !== 'preview.write' || !(params instanceof PreviewChunk) || state.writing ||
        !socket.writable || params.bytes.length > PREVIEW_CHUNK_LIMIT) throw new Error('Invalid preview write')
    state.writing = true
    try {
      await new Promise<void>((resolve, reject) => socket.write(params.bytes, (error) => error ? reject(error) : resolve()))
    } finally {
      state.writing = false
    }
    return null
  }
}
