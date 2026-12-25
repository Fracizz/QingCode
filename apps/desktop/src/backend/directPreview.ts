import type { Socket } from 'node:net'
import { PREVIEW_CHUNK_LIMIT, PreviewChunk, type PreviewEndpoint } from '@qn/protocol'
import { previewListener } from './previewListener'
import type { SshPreviewEndpoint, TargetLink } from './types'

/** 复用已经固定证书并鉴权的连接。每个浏览器连接各有一个通道，两个方向独立背压。 */
async function bridge(socket: Socket, link: TargetLink, endpoint: PreviewEndpoint): Promise<void> {
  const { channel } = await link.request('preview.open', endpoint) as { channel: number }
  if (!Number.isInteger(channel) || channel < 1 || channel > 0xffffffff) throw new Error('Invalid preview channel')
  const close = () => { void link.request('preview.close', { channel }).catch(() => {}) }
  if (socket.destroyed) return close()
  socket.once('close', close)
  const upload = async () => {
    for await (const data of socket.iterator({ destroyOnReturn: false })) {
      const bytes = data as Buffer
      for (let i = 0; i < bytes.length; i += PREVIEW_CHUNK_LIMIT) {
        await link.request('preview.write', new PreviewChunk(bytes.subarray(i, i + PREVIEW_CHUNK_LIMIT), channel))
      }
    }
    if (!socket.destroyed) await link.request('preview.end', { channel })
  }
  const download = async () => {
    while (!socket.destroyed) {
      const chunk = await link.request('preview.read', { channel })
      if (socket.destroyed) return
      if (chunk === null) {
        socket.end()
        return
      }
      if (!(chunk instanceof PreviewChunk)) throw new Error('Invalid preview response')
      if (chunk.bytes.length) {
        await new Promise<void>((resolve, reject) => {
          socket.write(chunk.bytes, (error) => error ? reject(error) : resolve())
        })
      }
    }
  }
  await Promise.all([upload(), download()])
}

export async function openDirectPreview(link: TargetLink, { host, port, localPort = 0 }: SshPreviewEndpoint,
  signal: AbortSignal, onDisconnect: () => void): Promise<number> {
  const supported = await link.request('preview.check', {}, 10_000) as { version?: number } | null
  if (supported?.version !== 1) throw new Error('Unsupported preview protocol')
  return previewListener(localPort, signal, onDisconnect, (socket) => {
    void bridge(socket, link, { host, port }).catch(() => socket.destroy())
  })
}
