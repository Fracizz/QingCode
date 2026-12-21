import { t } from '@qn/codex-client'
import type { ProjectFileChunk } from '@qn/protocol'
import type { FileDownloadProgress } from '../../../shared/backendApi'
import { call } from '../lib/backend'

/** 与手机网页版的单文件上限一致。 */
const MAX_FILE_BYTES = 512 * 1024 * 1024
/** 与 protocol 的 PROJECT_CHUNK_BYTES 相同，所有版本的目标服务都支持。 */
const CHUNK_BYTES = 256 * 1024
const PARALLEL = 6

export type ReadChunk = (offset: number, version?: string) => Promise<ProjectFileChunk>

function decode(chunk: ProjectFileChunk, expected: number): Uint8Array<ArrayBuffer> {
  const text = atob(chunk.content)
  if (text.length !== expected) throw new Error(t('下载数据不完整'))
  const bytes = new Uint8Array(text.length)
  for (let index = 0; index < text.length; index++) bytes[index] = text.charCodeAt(index)
  return bytes
}

/** 分块读取目标机文件。文件在下载途中变化时失败，不会拼出新旧混合的内容。 */
export async function downloadChunks(read: ReadChunk, onProgress?: (progress: FileDownloadProgress) => void): Promise<Blob> {
  const first = await read(0)
  const { size, version } = first
  if (size > MAX_FILE_BYTES) throw new Error(t('单个文件下载上限为 512 MiB'))
  const parts: BlobPart[] = [decode(first, Math.min(CHUNK_BYTES, size))]
  let written = Math.min(CHUNK_BYTES, size)
  onProgress?.({ written, total: size })
  let next = CHUNK_BYTES
  const worker = async () => {
    while (next < size) {
      const offset = next
      next += CHUNK_BYTES
      const chunk = await read(offset, version)
      if (chunk.version !== version || chunk.size !== size) throw new Error(t('远程文件已变化，请重新下载'))
      const bytes = decode(chunk, Math.min(CHUNK_BYTES, size - offset))
      parts[offset / CHUNK_BYTES] = bytes
      written += bytes.length
      onProgress?.({ written, total: size })
    }
  }
  await Promise.all(Array.from({ length: PARALLEL }, worker))
  return new Blob(parts, { type: 'application/octet-stream' })
}

export function downloadToBrowser(targetId: string, root: string, path: string,
  onProgress?: (progress: FileDownloadProgress) => void): Promise<Blob> {
  return downloadChunks((offset, version) => call('server.req', {
    targetId, method: 'fs.project.read', params: { root, path, offset, length: CHUNK_BYTES, ...(version ? { version } : {}) },
  }) as Promise<ProjectFileChunk>, onProgress)
}
