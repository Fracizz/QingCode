import { mkdtemp, open, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { BINARY_CHUNK_BYTES, PROJECT_CHUNK_BYTES, type BinaryFileChunk, type ProjectFileChunk } from '@qn/protocol'
import type { FileDownloadProgress } from '../shared/backendApi'

type DownloadChunk = ProjectFileChunk | BinaryFileChunk

function chunkBytes(chunk: DownloadChunk, length: number, size: number, version: string): Uint8Array {
  if (!chunk || chunk.version !== version || chunk.size !== size) throw new Error('远程文件已变化，请重新下载')
  if (chunk.content instanceof Uint8Array) {
    if (chunk.length !== length || chunk.content.byteLength !== length) throw new Error('下载数据不完整')
    return chunk.content
  }
  if (typeof chunk.content !== 'string' || chunk.length !== length || chunk.content.length !== 4 * Math.ceil(length / 3)) {
    throw new Error('下载数据不完整')
  }
  const bytes = Buffer.from(chunk.content, 'base64')
  if (bytes.length !== length) throw new Error('下载数据不完整')
  return bytes
}

/** 临时文件与目标同卷，只有所有分块属于同一版本才替换用户所选文件。 */
export async function downloadFile(destination: string, read: (
  offset: number, length: number, version?: string
) => Promise<DownloadChunk>, onProgress?: (progress: FileDownloadProgress) => void): Promise<void> {
  const dir = await mkdtemp(join(dirname(destination), '.qn-download-'))
  const temporary = join(dir, 'content')
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try {
      const first = await read(0, PROJECT_CHUNK_BYTES)
      if (typeof first?.version !== 'string' || !first.version) throw new Error('远程文件已变化，请重新下载')
      const { size, version } = first
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('下载数据不完整')
      // 首块兼容旧服务的 256 KiB 上限，按实际返回的格式决定后续窗口。
      const binary = first.content instanceof Uint8Array
      const chunkSize = binary ? BINARY_CHUNK_BYTES : PROJECT_CHUNK_BYTES
      const windowSize = binary ? 4 : 8
      const firstBytes = chunkBytes(first, Math.min(PROJECT_CHUNK_BYTES, size), size, version)
      let next = firstBytes.length
      let written = 0
      // 预读可能乱序失败，立即接住异常，按偏移消费时再抛出，避免落盘失败后遗留未处理的拒绝。
      const prefetch = async (offset: number) => {
        try {
          const chunk = await read(offset, chunkSize, version)
          return { bytes: chunkBytes(chunk, Math.min(chunkSize, size - offset), size, version) }
        } catch (error) {
          return { error }
        }
      }
      const pending: ReturnType<typeof prefetch>[] = []
      let bytes = firstBytes
      for (;;) {
        while (next < size && pending.length < windowSize) {
          pending.push(prefetch(next))
          next += chunkSize
        }
        await handle.writeFile(bytes)
        written += bytes.length
        onProgress?.({ written, total: size })
        const result = await pending.shift()
        if (!result) break
        if ('error' in result) throw result.error
        bytes = result.bytes
      }
    } finally {
      await handle.close()
    }
    await rename(temporary, destination)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
