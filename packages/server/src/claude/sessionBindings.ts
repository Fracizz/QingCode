import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { SessionMeta } from '../agentV2'
import { isClaudeSessionId } from './transcriptPath'

/** 首轮之前没有可供 SDK 恢复的消息。只在这种情况下把原对话指向新会话。 */
type Binding = {
  threadId: string
  nativeId: string | null
  retired: string[]
  cwd: string
  createdAt?: number
  name?: string
}

export class ClaudeSessionBindings {
  private readonly file?: string
  private readonly records = new Map<string, Binding>()
  private readonly owners = new Map<string, string>()

  constructor(stateDir?: string, directory?: string) {
    if (!stateDir) return
    const key = createHash('sha256').update(JSON.stringify([directory])).digest('hex')
    this.file = path.join(stateDir, 'claude-bindings', key + '.json')
    let records: Binding[]
    try {
      records = JSON.parse(fs.readFileSync(this.file, 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    // 损坏的映射不能静默回落到旧上下文。
    if (!Array.isArray(records)) throw new Error('Invalid Claude session bindings')
    for (const row of records) {
      if (!row || typeof row.cwd !== 'string' || !row.cwd ||
          (row.name !== undefined && typeof row.name !== 'string') ||
          (row.createdAt !== undefined && !Number.isFinite(row.createdAt)) ||
          !Array.isArray(row.retired) || !row.retired.length || row.retired[0] !== row.threadId) {
        throw new Error('Invalid Claude session binding')
      }
      const ids = row.nativeId === null ? row.retired : [...row.retired, row.nativeId]
      if (new Set(ids).size !== ids.length || ids.some((id) =>
        typeof id !== 'string' || !isClaudeSessionId(id) || this.owners.has(id))) {
        throw new Error('Invalid Claude session binding')
      }
      this.index(row)
    }
  }

  private index(row: Binding) {
    this.records.set(row.threadId, row)
    for (const id of row.retired) this.owners.set(id, row.threadId)
    if (row.nativeId) this.owners.set(row.nativeId, row.threadId)
  }

  private save(row: Binding) {
    if (this.file) {
      const next = new Map(this.records).set(row.threadId, row)
      const temporary = this.file + '.' + randomUUID() + '.tmp'
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
      try {
        fs.writeFileSync(temporary, JSON.stringify([...next.values()]), { mode: 0o600, flag: 'wx' })
        fs.renameSync(temporary, this.file)
      } finally {
        fs.rmSync(temporary, { force: true })
      }
    }
    this.index(row)
  }

  get(id: string): Binding | undefined {
    return this.records.get(id)
  }

  /** SDK 列表只保留当前分支，同一对话可能已经重发过多次。 */
  listedId(nativeId: string): string | undefined {
    const owner = this.owners.get(nativeId)
    if (!owner) return nativeId
    return this.records.get(owner)?.nativeId === nativeId ? owner : undefined
  }

  /** 终端传来的当前原生 ID 也应命中同一份映射。 */
  threadId(id: string): string | undefined {
    if (this.records.has(id)) return this.records.get(id)?.nativeId ? id : undefined
    return this.listedId(id)
  }

  restart(meta: SessionMeta): void {
    if (!isClaudeSessionId(meta.id) || !meta.cwd) throw new Error('Invalid Claude session binding')
    const old = this.records.get(meta.id)
    const nativeId = randomUUID()
    this.save({
      threadId: meta.id, nativeId, cwd: meta.cwd, createdAt: meta.createdAt, name: meta.name,
      retired: [...(old?.retired ?? []), old?.nativeId ?? meta.id],
    })
  }

  remove(id: string) {
    const row = this.records.get(id)
    // 用户删除的是当前原生会话。保留历史 ID 的隐藏标记，避免旧会话在刷新时重新出现。
    if (row?.nativeId) this.save({ ...row, retired: [...row.retired, row.nativeId], nativeId: null })
  }
}
