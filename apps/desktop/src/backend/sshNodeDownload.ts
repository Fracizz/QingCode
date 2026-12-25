import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream } from 'node:stream/web'
import { isUpdateDownloadHost } from '../../../../packages/protocol/src/appUpdates'

const maxDownloadBytes = 128 * 1024 * 1024

export async function request(url: string, signal: AbortSignal): Promise<Response> {
  try {
    // 官方直链不跳转。GitHub Release 需要跳转到附件域名，逐跳核对来源。
    const github = url.startsWith('https://github.com/')
    for (let hop = 0; hop <= 5; hop++) {
      if (github) {
        const endpoint = new URL(url)
        if (endpoint.protocol !== 'https:' || endpoint.port || endpoint.username || endpoint.password ||
            !isUpdateDownloadHost(endpoint.hostname, 'GitHub')) break
      }
      const response = await fetch(url, { signal, redirect: github ? 'manual' : 'error' })
      if (response.ok) return response
      await response.body?.cancel()
      const location = response.headers.get('location')
      if (!github || response.status < 300 || response.status >= 400 || !location) break
      url = new URL(location, url).href
    }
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
