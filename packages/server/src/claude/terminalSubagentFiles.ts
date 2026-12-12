import { createHash } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, open, opendir, realpath, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import type { TerminalSubagent } from '@qn/protocol'
import { agentMetadata, agentTree, applyTraceRow, emptyTrace, isAgentId, type AgentMeta, type AgentTrace, type ChildTrace } from './terminalSubagents'

const MAIN_TAIL = 2 * 1024 * 1024
const CHILD_TAIL = 256 * 1024
const MAX_AGENTS = 24
const MAX_META_BYTES = 16 * 1024

type TraceCache = {
  stat: Stats
  offset: number
  anchor: string
  trace: AgentTrace
}

// 不缓存文件正文。每个文件独立定位到最后一条完整记录，断线、替换文件或淘汰时从尾部重建。
const cache = new Map<string, TraceCache>()
const metaCache = new Map<string, { stat: Stats; value: AgentMeta }>()

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeMs === right.birthtimeMs
}

function unchanged(left: Stats, right: Stats): boolean {
  return sameFile(left, right) && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
}

function remember<T>(entries: Map<string, T>, key: string, value: T) {
  entries.delete(key)
  entries.set(key, value)
  if (entries.size > 128) entries.delete(entries.keys().next().value!)
}

async function readBytes(handle: FileHandle, start: number, end: number): Promise<Buffer> {
  const data = Buffer.allocUnsafe(end - start)
  let offset = 0
  while (offset < data.length) {
    const { bytesRead } = await handle.read(data, offset, data.length - offset, start + offset)
    if (!bytesRead) throw new Error('子代理记录已变化')
    offset += bytesRead
  }
  return data
}

async function anchor(handle: FileHandle, offset: number): Promise<string> {
  const data = await readBytes(handle, Math.max(0, offset - 1024), offset)
  return createHash('sha256').update(data).digest('base64url')
}

async function readTrace(
  handle: FileHandle, file: string, stat: Stats, sessionId: string, id: string | undefined, visible: (text: string) => string,
): Promise<AgentTrace> {
  const old = cache.get(file)
  const limit = id ? CHILD_TAIL : MAIN_TAIL
  if (old && unchanged(old.stat, stat)) return old.trace
  const previous = old && sameFile(old.stat, stat) && old.stat.size < stat.size && stat.size - old.offset <= limit &&
    await anchor(handle, old.offset) === old.anchor ? old : undefined

  const start = previous?.offset ?? Math.max(0, stat.size - limit)
  const data = await readBytes(handle, start, stat.size)
  const trace = previous ? structuredClone(previous.trace) : emptyTrace()
  // 尾部起点可能落在一行的中间；末行没有换行时等 CLI 完成写入。
  let offset = !previous && start > 0 ? data.indexOf(10) + 1 : 0
  for (let end = data.indexOf(10, offset); end !== -1; end = data.indexOf(10, offset)) {
    const text = data.toString('utf8', offset, end)
    offset = end + 1
    if (!id && !text.includes('tool_use')) continue
    let row: unknown
    try { row = JSON.parse(text) } catch { continue }
    applyTraceRow(trace, row, sessionId, id, visible)
  }
  offset += start
  const entry = { offset, trace, stat, anchor: await anchor(handle, offset) }
  remember(cache, file, entry)
  return trace
}

async function checkedDirectory(config: string, mainFile: string, sessionId: string): Promise<string | undefined> {
  const session = path.join(path.dirname(mainFile), sessionId)
  const dir = path.join(session, 'subagents')
  const [parent, children, configReal, dirReal] = await Promise.all([
    lstat(session), lstat(dir), realpath(config), realpath(dir),
  ])
  if (parent.isDirectory() && children.isDirectory() && path.relative(configReal, dirReal) === path.relative(config, dir)) return dir
}

async function checkedRead<T>(
  file: string, expected: Stats, realDir: string, read: (handle: FileHandle) => Promise<T>,
): Promise<T | undefined> {
  if (!expected.isFile() || expected.nlink !== 1 || !Number.isSafeInteger(expected.size)) return
  const exact = path.join(realDir, path.basename(file))
  if (await realpath(file) !== exact) return
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const current = await handle.stat()
    if (!current.isFile() || current.nlink !== 1 || !sameFile(expected, current)) return
    const result = await read(handle)
    const last = await lstat(file)
    if (last.isFile() && last.nlink === 1 && sameFile(expected, last) && last.size >= expected.size &&
        (last.size !== expected.size || last.mtimeMs === expected.mtimeMs) && await realpath(file) === exact) return result
  } finally {
    await handle.close()
  }
}

async function discover(dir: string) {
  const candidates = []
  let scanned = 0
  for await (const entry of await opendir(dir)) {
    if (++scanned > 512) break
    const id = /^agent-([\w-]+)\.jsonl$/u.exec(entry.name)?.[1]
    if (!entry.isFile() || !isAgentId(id)) continue
    const file = path.join(dir, entry.name)
    const stat = await lstat(file).catch(() => undefined)
    if (stat?.isFile() && stat.nlink === 1) candidates.push({ id, file, stat })
  }
  return candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.id.localeCompare(b.id))
    .slice(0, MAX_AGENTS).sort((a, b) => a.id.localeCompare(b.id))
}

/** 目录完全从已校验的主会话推导。子任务读失败不应影响主聊天的提交回执。 */
export async function readSubagents(
  config: string, mainFile: string, handle: FileHandle, stat: Stats, sessionId: string, visible: (text: string) => string,
): Promise<{ directory?: string; agents: TerminalSubagent[] }> {
  const directory = await checkedDirectory(config, mainFile, sessionId)
  if (!directory) return { agents: [] }
  const realDir = path.join(await realpath(config), path.relative(config, directory))
  const candidates = await discover(directory)
  if (!candidates.length) return { directory, agents: [] }
  const root = await readTrace(handle, mainFile, stat, sessionId, undefined, visible)
  const children: ChildTrace[] = []
  for (const { id, file, stat } of candidates) {
    try {
      const metaFile = path.join(directory, `agent-${id}.meta.json`)
      const info = await lstat(metaFile).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return undefined
      })
      if (info && (!info.isFile() || info.nlink !== 1 || info.size > MAX_META_BYTES)) continue
      // 监听主记录时也会触发此路径。未变化的兄弟任务只检查文件属性，不重复打开转录和元数据。
      const cachedMeta = metaCache.get(metaFile)
      const meta = info && (cachedMeta && unchanged(cachedMeta.stat, info) ? cachedMeta.value
        : await checkedRead(metaFile, info, realDir, async (fd) =>
          agentMetadata(JSON.parse((await readBytes(fd, 0, info.size)).toString('utf8')), id)))
      if (info && !meta) continue
      if (info && meta) remember(metaCache, metaFile, { stat: info, value: meta })
      const cached = cache.get(file)
      const trace = cached && unchanged(cached.stat, stat) ? cached.trace
        : await checkedRead(file, stat, realDir, (fd) => readTrace(fd, file, stat, sessionId, id, visible))
      if (trace) children.push({ id, meta, trace })
    } catch { /* 文件刚创建、写入中或被替换时，下一次再尝试。 */ }
  }
  if (await checkedDirectory(config, mainFile, sessionId) !== directory) return { agents: [] }
  return { directory, agents: agentTree(root, children) }
}
