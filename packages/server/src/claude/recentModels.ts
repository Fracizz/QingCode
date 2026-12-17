import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { asRecord, scalarText } from '../agentV2'

/** 只看最近的会话文件和各自的末尾，会话很多时也不拖慢模型列表。 */
const MAX_FILES = 60
const TAIL_BYTES = 256 * 1024
const STAT_BATCH = 64

const FULL_MODEL_ID = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/

/** 完整模型 ID 的系列与显示名，如 claude-opus-5-5 → opus / Opus 5.5；其他写法返回 null。 */
export function claudeModelVersion(id: string): { family: string; displayName: string } | null {
  const [, family, major, minor] = FULL_MODEL_ID.exec(id) ?? []
  if (!family || !major) return null
  return { family, displayName: `${family[0]!.toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ''}` }
}

/**
 * 目标机会话记录里每个系列最近一次实际使用的完整模型 ID，按使用时间从新到旧。
 * 终端模式没有 SDK 会话可查询模型表，这里只读会话文件（适配规范 §2），不启动 Claude，也不读取配置和凭据。
 */
export async function recentClaudeModels(directory?: string): Promise<string[]> {
  const projects = path.resolve(directory ?? path.join(homedir(), '.claude'), 'projects')
  const latest = new Map<string, { id: string; at: number }>()
  const tails = await Promise.all((await newestTranscripts(projects)).map(readTail))
  for (const line of tails.flatMap((tail) => tail.split('\n'))) {
    // 先按文本筛掉无关行；末尾截断产生的半行解析失败后跳过。
    if (!line.includes('"model":"claude-')) continue
    let row
    try { row = asRecord(JSON.parse(line)) } catch { continue }
    if (row?.type !== 'assistant') continue
    const id = scalarText(asRecord(row.message)?.model)
    const family = claudeModelVersion(id)?.family
    const at = Date.parse(scalarText(row.timestamp))
    if (family && at > (latest.get(family)?.at ?? 0)) latest.set(family, { id, at })
  }
  return [...latest.values()].sort((a, b) => b.at - a.at).map(({ id }) => id)
}

async function newestTranscripts(projects: string): Promise<string[]> {
  const buckets = await readdir(projects, { withFileTypes: true }).catch(() => [])
  const files = (await Promise.all(buckets.filter((entry) => entry.isDirectory()).map(async ({ name }) => {
    const bucket = path.join(projects, name)
    const entries = await readdir(bucket, { withFileTypes: true }).catch(() => [])
    return entries.filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl')).map((entry) => path.join(bucket, entry.name))
  }))).flat()
  const dated: { file: string; mtime: number }[] = []
  for (let index = 0; index < files.length; index += STAT_BATCH) {
    dated.push(...await Promise.all(files.slice(index, index + STAT_BATCH).map(async (file) => ({
      file, mtime: await stat(file).then((info) => info.mtimeMs, () => 0),
    }))))
  }
  return dated.sort((a, b) => b.mtime - a.mtime).slice(0, MAX_FILES).map(({ file }) => file)
}

async function readTail(file: string): Promise<string> {
  try {
    const handle = await open(file, 'r')
    try {
      const { size } = await handle.stat()
      const length = Math.min(size, TAIL_BYTES)
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, size - length)
      return buffer.toString('utf8', 0, bytesRead)
    } finally {
      await handle.close()
    }
  } catch {
    // 会话文件可能刚被删除或正被占用，跳过即可。
    return ''
  }
}
