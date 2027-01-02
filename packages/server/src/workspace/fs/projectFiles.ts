import { constants, promises as fs, type Dirent, type Stats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { BINARY_CHUNK_BYTES, BinaryFileChunk, PROJECT_CHUNK_BYTES, isProjectCredentialFile, type FsReadResult, type ProjectFileChunk, type ProjectFileEntry, type ProjectFileList } from '@qn/protocol'
import { nativeAgentCwd } from '../paths'
import { WorkspaceError, type WorkspaceContext } from '../registry'
import { isSkippedDir } from './ignore'
import { readHandleRange, runFs } from './io'
import { parseReadParams, requireAbsolutePath } from './logic'
import { previewOpenFile } from './ops'

const MAX_DIRECTORY_ENTRIES = 2000
const MAX_SEARCH_ENTRIES = 10_000
const MAX_CANCELLED_SEARCHES = 256

type ProjectSearches = { active: Map<string, AbortController>; cancelled: Set<string> }
const searches = new WeakMap<WorkspaceContext, ProjectSearches>()

const cancelled = () => new WorkspaceError('cancelled', '请求已取消')

function searchesFor(ctx: WorkspaceContext): ProjectSearches {
  const previous = searches.get(ctx)
  if (previous) return previous
  const state: ProjectSearches = { active: new Map(), cancelled: new Set() }
  searches.set(ctx, state)
  ctx.onClose(() => {
    for (const search of state.active.values()) search.abort(cancelled())
    state.active.clear()
    state.cancelled.clear()
  })
  return state
}

function searchId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    throw new WorkspaceError('params', 'searchId 无效')
  }
  return value
}

// 旧版 SSH 项目保存的是 SFTP 路径 `/D:/code/repo`，Windows 上直接 realpath 会变成 `C:\D:\...`。
function projectRoot(value: unknown): Promise<string> {
  return fs.realpath(nativeAgentCwd(requireAbsolutePath(value, 'root')))
}

function pathParts(value: unknown): string[] {
  if (value === '' || value === undefined) return []
  if (typeof value !== 'string' || value.length > 4096) throw new WorkspaceError('params', '项目文件路径无效')
  const parts = value.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..' || /[:\\\u0000-\u001f]/.test(part))) {
    throw new WorkspaceError('params', '请使用项目内的相对路径')
  }
  return parts
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
}

async function projectPath(root: string, parts: string[], signal?: AbortSignal): Promise<string> {
  let candidate = root
  for (const part of parts) {
    signal?.throwIfAborted()
    candidate = path.join(candidate, part)
    const stat = await fs.lstat(candidate)
    if (stat.isSymbolicLink()) throw new WorkspaceError('permission', '无法打开项目中的链接')
  }
  signal?.throwIfAborted()
  const actual = await fs.realpath(candidate)
  if (!inside(root, actual) || isProjectCredentialFile(path.basename(actual))) throw new WorkspaceError('permission', '无法访问此路径')
  return actual
}

/** 项目内文件的绝对路径，文件可以不存在。 */
export async function projectFilePath(params: Record<string, unknown>): Promise<string> {
  return path.join(await projectRoot(params.root), ...pathParts(params.path))
}

function entryFrom(parts: string[], name: string, stat: Stats): ProjectFileEntry | null {
  if (!stat.isDirectory() && !stat.isFile()) return null
  return {
    path: [...parts, name].join('/'),
    name,
    kind: stat.isDirectory() ? 'dir' : 'file',
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  }
}

async function readDirectory(actual: string, hidden: boolean, limit: number, signal?: AbortSignal) {
  const entries: Dirent[] = []
  let visited = 0
  let truncated = false
  const directory = await fs.opendir(actual)
  for await (const entry of directory) {
    signal?.throwIfAborted()
    if (++visited > limit) {
      truncated = true
      break
    }
    const { name } = entry
    if ((!hidden && name.startsWith('.')) || entry.isSymbolicLink() || (entry.isDirectory() && isSkippedDir(name))) continue
    if (/[:\\\u0000-\u001f]/.test(name)) continue
    if (isProjectCredentialFile(name)) continue
    entries.push(entry)
  }
  return { entries, truncated, visited }
}

async function readEntry(actual: string, parts: string[], name: string): Promise<ProjectFileEntry | null> {
  try {
    return entryFrom(parts, name, await fs.lstat(path.join(actual, name)))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return null
  }
}

export function listProjectFiles(params: Record<string, unknown>): Promise<ProjectFileList> {
  return runFs(async () => {
    const root = await projectRoot(params.root)
    const parts = pathParts(params.path)
    const actual = await projectPath(root, parts)
    const { entries, truncated } = await readDirectory(actual, params.hidden === true, MAX_DIRECTORY_ENTRIES)
    const listing: ProjectFileEntry[] = []
    for (const { name } of entries) {
      const entry = await readEntry(actual, parts, name)
      if (entry) listing.push(entry)
    }
    listing.sort((a, b) => Number(b.kind === 'dir') - Number(a.kind === 'dir') || a.name.localeCompare(b.name))
    return { entries: listing, truncated }
  })
}

async function scanProjectFiles(params: Record<string, unknown>, signal?: AbortSignal): Promise<ProjectFileList> {
  const root = await projectRoot(params.root)
  const parts = pathParts(params.path)
  if (typeof params.query !== 'string' || params.query.length > 256) throw new WorkspaceError('params', '搜索词无效')
  const query = params.query.toLocaleLowerCase()
  const max = Number.isInteger(params.limit) ? Math.min(200, Math.max(1, Number(params.limit))) : 200
  const stack = [parts]
  const entries: ProjectFileEntry[] = []
  let budget = MAX_SEARCH_ENTRIES
  let truncated = false
  while (stack.length > 0 && budget > 0 && entries.length < max) {
    const next = stack.pop()!
    try {
      const actual = await projectPath(root, next, signal)
      const scan = await readDirectory(actual, params.hidden === true, Math.min(budget, MAX_DIRECTORY_ENTRIES), signal)
      // 搜索每经过一个目录也消耗预算，保证空目录树的扫描有界。
      budget -= scan.visited + 1
      truncated ||= scan.truncated
      const prefix = next.length ? `${next.join('/')}/` : ''
      // 先筛选匹配的相对路径，再排序和读取元数据，保持原有目录遍历顺序。
      const candidates = scan.entries.filter((entry) => entry.isDirectory() ||
        (entry.isFile() && `${prefix}${entry.name}`.toLocaleLowerCase().includes(query)))
      candidates.sort((a, b) => a.name.localeCompare(b.name))
      for (const dirent of candidates) {
        signal?.throwIfAborted()
        if (dirent.isDirectory()) {
          stack.push([...next, dirent.name])
        } else {
          const entry = await readEntry(actual, next, dirent.name)
          if (entry?.kind !== 'file') continue
          if (entries.length === max) { truncated = true; break }
          entries.push(entry)
        }
      }
    } catch (error) {
      if (next === parts || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  signal?.throwIfAborted()
  return { entries, truncated: truncated || stack.length > 0 }
}

export function searchProjectFiles(params: Record<string, unknown>, ctx?: WorkspaceContext): Promise<ProjectFileList> {
  return runFs(async () => {
    if (!ctx || params.searchId === undefined) return scanProjectFiles(params)
    const id = searchId(params.searchId)
    const state = searchesFor(ctx)
    if (state.cancelled.has(id)) throw cancelled()
    if (state.active.has(id)) throw new WorkspaceError('params', 'searchId 无效')
    const controller = new AbortController()
    state.active.set(id, controller)
    try {
      return await scanProjectFiles(params, controller.signal)
    } finally {
      state.active.delete(id)
    }
  })
}

export async function cancelProjectSearch(params: Record<string, unknown>, ctx: WorkspaceContext): Promise<Record<string, never>> {
  const id = searchId(params.searchId)
  const state = searchesFor(ctx)
  state.active.get(id)?.abort(cancelled())
  // 手机的搜索与取消走独立请求，取消可能先到。保留少量标记处理这种顺序。
  state.cancelled.add(id)
  if (state.cancelled.size > MAX_CANCELLED_SEARCHES) state.cancelled.delete(state.cancelled.values().next().value!)
  return {}
}

function versionOf(stat: Stats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
}

export function readProjectFile(
  params: Record<string, unknown>, ctx?: Pick<WorkspaceContext, 'protocol'>,
): Promise<ProjectFileChunk | BinaryFileChunk> {
  return runFs(async () => {
    const offset = params.offset ?? 0
    const binary = params.binary === true && (ctx?.protocol ?? 1) >= 2
    const maxChunk = binary ? BINARY_CHUNK_BYTES : PROJECT_CHUNK_BYTES
    const length = params.length ?? maxChunk
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
      typeof length !== 'number' || !Number.isInteger(length) || length < 1 || length > maxChunk ||
      (params.version !== undefined && (typeof params.version !== 'string' || params.version.length > 160))) {
      throw new WorkspaceError('params', '下载分块参数无效')
    }
    return withProjectFile(params, async (handle, stat, version) => {
      if ((params.version !== undefined && params.version !== version) || offset > stat.size) throw fileChanged()
      const buffer = await readHandleRange(handle, stat.size, offset, length)
      if (buffer.length !== Math.min(length, stat.size - offset)) throw fileChanged()
      if (binary) return new BinaryFileChunk(buffer, stat.size, version)
      return { content: buffer.toString('base64'), length: buffer.length, size: stat.size, version }
    })
  })
}

export function previewProjectFile(params: Record<string, unknown>): Promise<FsReadResult> {
  return runFs(() => withProjectFile(params, (handle, stat, _version, actual) =>
    previewOpenFile(handle, stat, parseReadParams({ ...params, path: actual }))))
}

// Android 的响应最多 8 MiB，需为 base64 编码留出空间。
const MAX_TEMP_IMAGE_BYTES = 5 * 1024 * 1024

export async function previewTempImage(params: Record<string, unknown>): Promise<FsReadResult> {
  const requested = nativeAgentCwd(requireAbsolutePath(params.path))
  const extension = path.extname(requested).toLowerCase()
  if (!/^\.(?:png|jpe?g|gif|webp)$/.test(extension)) {
    throw new WorkspaceError('permission', '仅支持预览目标机临时目录中的图片')
  }
  return withTempFile(requested, '仅支持预览目标机临时目录中的图片', async (handle, stat) => {
    if (stat.size > MAX_TEMP_IMAGE_BYTES) throw new WorkspaceError('too_large', '图片超过手机预览上限')
    const header = await readHandleRange(handle, stat.size, 0, 12)
    if (!matchesRasterHeader(extension, header)) throw new WorkspaceError('permission', '文件内容与图片格式不匹配')
    return previewOpenFile(handle, stat, parseReadParams({ path: requested, encoding: 'base64', length: MAX_TEMP_IMAGE_BYTES }))
  })
}

export async function previewTempHtml(params: Record<string, unknown>): Promise<FsReadResult> {
  const requested = nativeAgentCwd(requireAbsolutePath(params.path))
  const denied = '仅支持预览目标机临时目录中的 HTML 文件'
  const htmlExtension = /^\.html?$/i
  if (!htmlExtension.test(path.extname(requested))) throw new WorkspaceError('permission', denied)
  const read = parseReadParams({ path: requested, encoding: 'utf8', offset: params.offset, length: params.length })
  return withTempFile(requested, denied, (handle, stat, actual) => {
    if (!htmlExtension.test(path.extname(actual))) throw new WorkspaceError('permission', denied)
    return previewOpenFile(handle, stat, read)
  })
}

/** 与 previewTempHtml 的读取范围一致。 */
export function isTempFile(file: string): Promise<boolean> {
  return withTempFile(file, '', async () => true).catch(() => false)
}

export async function previewTempStyle(params: Record<string, unknown>): Promise<FsReadResult> {
  const requested = nativeAgentCwd(requireAbsolutePath(params.path))
  const html = nativeAgentCwd(requireAbsolutePath(params.htmlPath, 'htmlPath'))
  const denied = '无法访问此路径'
  if (!/\.html?$/i.test(html) || !/\.css$/i.test(requested) || !inside(path.dirname(html), requested)) {
    throw new WorkspaceError('permission', denied)
  }
  // 两个文件都走临时文件的归属和链接检查，不能由调用方指定一个任意目录作为根。
  return withTempFile(html, denied, async (_handle, _stat, document) =>
    withTempFile(requested, denied, (handle, stat, actual) => {
      if (!/\.html?$/i.test(document) || !/\.css$/i.test(actual) || !inside(path.dirname(document), actual)) {
        throw new WorkspaceError('permission', denied)
      }
      return previewOpenFile(handle, stat, parseReadParams({ path: requested, encoding: 'utf8', length: 512 * 1024 }))
    }))
}

function withTempFile<T>(
  requested: string, denied: string, read: (handle: FileHandle, stat: Stats, actual: string) => Promise<T>,
): Promise<T> {
  if (!path.isAbsolute(requested)) throw new WorkspaceError('permission', denied)
  // POSIX 上 Agent 工具可能使用 /tmp，即使目标服务配置了不同的 TMPDIR。
  const roots = process.platform === 'win32' ? [tmpdir()] : [tmpdir(), '/tmp']
  for (const root of roots) {
    if (!path.isAbsolute(root) || path.dirname(path.resolve(root)) === path.resolve(root) || !inside(root, requested)) continue
    const relative = path.relative(root, requested).split(path.sep).join('/')
    if (!relative) continue
    return runFs(() => withProjectFile({ root, path: relative }, async (handle, stat, _version, actual) => {
      const uid = process.getuid?.()
      if ((uid !== undefined && stat.uid !== uid) || stat.nlink !== 1) {
        throw new WorkspaceError('permission', '无法访问此路径')
      }
      return read(handle, stat, actual)
    }))
  }
  throw new WorkspaceError('permission', denied)
}

function matchesRasterHeader(extension: string, bytes: Buffer): boolean {
  switch (extension) {
    case '.png': return bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    case '.jpg':
    case '.jpeg': return bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
    case '.gif': return /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))
    case '.webp': return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
    default: return false
  }
}

function fileChanged(): WorkspaceError {
  return new WorkspaceError('conflict', '文件已变化，请重新读取')
}

async function withProjectFile<T>(
  params: Record<string, unknown>,
  read: (handle: FileHandle, stat: Stats, version: string, actual: string) => Promise<T>,
): Promise<T> {
  const root = await projectRoot(params.root)
  const parts = pathParts(params.path)
  if (!parts.length) throw new WorkspaceError('params', '请选择普通文件')
  const actual = await projectPath(root, parts)
  // 预先排除设备文件和命名管道，再核对打开的文件仍在项目内。
  if (!(await fs.lstat(actual)).isFile()) throw new WorkspaceError('params', '请选择普通文件')
  const flags = process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const handle = await fs.open(actual, flags)
  try {
    const stat = await handle.stat()
    const version = versionOf(stat)
    if (!stat.isFile() || versionOf(await fs.stat(await projectPath(root, parts))) !== version) throw fileChanged()
    const result = await read(handle, stat, version, actual)
    if (versionOf(await handle.stat()) !== version || versionOf(await fs.stat(await projectPath(root, parts))) !== version) {
      throw fileChanged()
    }
    return result
  } finally {
    await handle.close()
  }
}
