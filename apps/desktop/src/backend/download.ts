import { mkdtemp, open, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ProjectFileChunk } from '@qn/protocol'
import type { FileDownloadProgress } from '../shared/backendApi'

const chunkSize = 256 * 1024
const chunksPerBatch = 8

function chunkBytes(chunk: ProjectFileChunk, offset: number, size: number, version: string): Buffer {
  if (!chunk || chunk.version !== version || chunk.size !== size) throw new Error('远程文件已变化，请重新下载')
  const length = Math.min(chunkSize, size - offset)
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
) => Promise<ProjectFileChunk>, onProgress?: (progress: FileDownloadProgress) => void): Promise<void> {
  const dir = await mkdtemp(join(dirname(destination), '.qn-download-'))
  const temporary = join(dir, 'content')
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try {
      const first = await read(0, chunkSize)
      if (typeof first?.version !== 'string' || !first.version) throw new Error('远程文件已变化，请重新下载')
      const { size, version } = first
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('下载数据不完整')
      const firstBytes = chunkBytes(first, 0, size, version)
      await handle.writeFile(firstBytes)
      let offset = firstBytes.length
      onProgress?.({ written: offset, total: size })
      // 先锁定文件版本，再并行发出一批读取。按偏移写入，只缓存当前批次。
      while (offset < size) {
        const reads: Promise<Buffer>[] = []
        for (let start = offset; start < size && reads.length < chunksPerBatch; start += chunkSize) {
          reads.push(read(start, chunkSize, version).then((chunk) => chunkBytes(chunk, start, size, version)))
        }
        for (const bytes of await Promise.all(reads)) {
          await handle.writeFile(bytes)
          offset += bytes.length
        }
        onProgress?.({ written: offset, total: size })
      }
    } finally {
      await handle.close()
    }
    await rename(temporary, destination)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
