import { promises as fsp, type Stats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { mapNodeError } from './logic'

export interface ByteRange {
  data: Buffer
  size: number
  mtimeMs: number
}

/** 只读取需要的字节区间，避免大文件整体进内存（单帧上限 16 MiB）。 */
export async function withReadFile<T>(filePath: string, read: (handle: FileHandle, stat: Stats) => Promise<T>): Promise<T> {
  const handle = await fsp.open(filePath, 'r')
  try {
    return await read(handle, await handle.stat())
  } finally {
    await handle.close()
  }
}

export function readByteRange(filePath: string, offset: number, maxBytes: number): Promise<ByteRange> {
  return withReadFile(filePath, async (handle, { size, mtimeMs }) => ({
    data: await readHandleRange(handle, size, offset, maxBytes), size, mtimeMs,
  }))
}

export async function readHandleRange(handle: FileHandle, size: number, offset: number, maxBytes: number): Promise<Buffer> {
  const want = Math.max(0, Math.min(maxBytes, size - offset))
  const buffer = Buffer.allocUnsafe(want)
  let read = 0
  while (read < want) {
    const { bytesRead } = await handle.read(buffer, read, want - read, offset + read)
    if (bytesRead === 0) break
    read += bytesRead
  }
  return buffer.subarray(0, read)
}

/** 所有 fs IO 异常统一映射成协议错误码，WorkspaceError 原样透传。 */
export async function runFs<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    throw mapNodeError(err)
  }
}
