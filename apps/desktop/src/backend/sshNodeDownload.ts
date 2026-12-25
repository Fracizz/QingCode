import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream } from 'node:stream/web'

const maxDownloadBytes = 128 * 1024 * 1024

export async function request(url: string, signal: AbortSignal): Promise<Response> {
  try {
    const response = await fetch(url, { signal, redirect: 'error' })
    if (response.ok) return response
    await response.body?.cancel()
  } catch {
    signal.throwIfAborted()
  }
  throw new Error('无法从 Node.js 官网下载，请检查电脑的网络连接')
}

export async function downloadFile(
  url: string, file: string, expectedHash: string, signal: AbortSignal, progress?: (bytes: number) => void,
): Promise<void> {
  const response = await request(url, signal)
  if (!response.body) throw new Error('Node.js 下载内容为空')
  const hash = createHash('sha256')
  let bytes = 0
  const verify = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length
      if (bytes > maxDownloadBytes) {
        done(new Error('Node.js 下载文件超过大小限制'))
        return
      }
      hash.update(chunk)
      progress?.(bytes)
      done(null, chunk)
    },
  })
  await pipeline(Readable.fromWeb(response.body as ReadableStream<Uint8Array>), verify, createWriteStream(file, { mode: 0o600 }), { signal })
  if (hash.digest('hex') !== expectedHash) throw new Error('Node.js 下载文件校验失败')
}
