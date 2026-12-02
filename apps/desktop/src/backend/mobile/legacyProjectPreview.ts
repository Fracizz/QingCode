import {
  BINARY_SAMPLE_BYTES, isProjectCredentialFile, MAX_BASE64_READ_BYTES, MAX_UTF8_READ_BYTES, readFilePreview,
  type FsReadResult,
} from '@qn/protocol'
import { RouterError } from '../router'
import { isRecord, type JsonRecord } from './gatewayPolicy'

const LEGACY_CHUNK_BYTES = 256 * 1024

export async function legacyProjectPreview(
  request: (method: string, params: JsonRecord) => Promise<unknown>,
  scope: { root: string; path: string },
  requested: string,
  params: JsonRecord,
  windows: boolean,
): Promise<FsReadResult> {
  const { offset = 0, encoding } = params
  const limit = encoding === 'base64' ? MAX_BASE64_READ_BYTES : MAX_UTF8_READ_BYTES
  const { length = limit } = params
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
      typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0 ||
      (encoding !== undefined && encoding !== 'utf8' && encoding !== 'base64')) {
    throw new RouterError('invalid_params', '文件预览参数无效')
  }
  const separator = scope.path.lastIndexOf('/')
  const name = scope.path.slice(separator + 1)
  if (isProjectCredentialFile(windows ? name.replace(/[. ]+$/, '') : name)) {
    throw new RouterError('permission', '无法访问此路径')
  }

  const call = async (method: string, fields: JsonRecord) => {
    try {
      return await request(method, fields)
    } catch (error) {
      if (error instanceof RouterError && error.code === 'method') {
        throw new RouterError('preview_unsupported', '项目主机的服务版本不支持文件预览，请更新项目主机的服务后重试')
      }
      throw error
    }
  }

  if (windows) {
    // 旧服务缺少通用的 auth.json 检查。确认文件名与目录项一致，防止 Windows 别名绕过检查。
    const list = await call('fs.project.list', { ...scope, path: scope.path.slice(0, Math.max(0, separator)), hidden: true })
    if (!isRecord(list) || !Array.isArray(list.entries) || !list.entries.some((entry: unknown) =>
      isRecord(entry) && entry.kind === 'file' && typeof entry.name === 'string' && entry.name.toLowerCase() === name.toLowerCase())) {
      throw new RouterError('permission', '无法访问此路径')
    }
  }

  const readChunk = async (start: number, count: number, expected?: { size: number; version: string }) => {
    const chunk = await call('fs.project.read', { ...scope, offset: start, length: count, version: expected?.version })
    if (!isRecord(chunk) || typeof chunk.version !== 'string' || !chunk.version ||
        typeof chunk.size !== 'number' || !Number.isSafeInteger(chunk.size) || chunk.size < 0 ||
        typeof chunk.content !== 'string') {
      throw new RouterError('invalid_response', '电脑返回的文件内容格式不正确')
    }
    const { size, version, content } = chunk
    if (expected && (size !== expected.size || version !== expected.version)) {
      throw new RouterError('conflict', '文件已变化，请重新读取')
    }
    const wanted = Math.min(count, size - start)
    if (wanted < 0 || chunk.length !== wanted || content.length !== 4 * Math.ceil(wanted / 3)) {
      throw new RouterError('invalid_response', '电脑返回的文件内容格式不正确')
    }
    const bytes = Buffer.from(content, 'base64')
    if (bytes.length !== wanted) {
      throw new RouterError('invalid_response', '电脑返回的文件内容格式不正确')
    }
    return { size, version, bytes }
  }

  const requestedBytes = Math.min(length, limit)
  const leadingBytes = encoding === 'base64' ? 1 : BINARY_SAMPLE_BYTES
  const first = await readChunk(0, offset === 0
    ? Math.max(leadingBytes, Math.min(requestedBytes, LEGACY_CHUNK_BYTES))
    : leadingBytes)
  const preview = await readFilePreview(async (start, count) => {
    const wanted = Math.max(0, Math.min(count, first.size - start))
    if (wanted === 0) return Buffer.alloc(0)
    const prefix = first.bytes.subarray(start, start + wanted)
    const chunks = [prefix]
    let read = prefix.length
    while (read < wanted) {
      const { bytes } = await readChunk(start + read, Math.min(LEGACY_CHUNK_BYTES, wanted - read), first)
      chunks.push(bytes)
      read += bytes.length
    }
    return chunks.length === 1 ? prefix : Buffer.concat(chunks, wanted)
  }, first.size, { offset, length: requestedBytes, encoding })
  // 旧版分块只返回版本标识，手机预览无需修改时间。
  return { path: requested, mtimeMs: 0, ...preview }
}
