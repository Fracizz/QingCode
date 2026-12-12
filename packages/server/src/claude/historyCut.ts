import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { asRecord, scalarText } from '../agentV2'

export type ClaudeHistoryCut = { beforeId: string; keepThroughId: string }

/** SDK 在下一轮输入写入后才持久化回退。期间在 QingCode 状态目录保留恢复边界。 */
export class ClaudeHistoryCutStore {
  constructor(private readonly stateDir?: string) {}

  read(threadId: string, scope?: string): ClaudeHistoryCut | undefined {
    const file = this.file(threadId, scope)
    if (!file) return undefined
    try {
      const data = asRecord(JSON.parse(fs.readFileSync(file, 'utf8')))
      const beforeId = scalarText(data?.beforeId)
      const keepThroughId = scalarText(data?.keepThroughId)
      if (beforeId && keepThroughId) return { beforeId, keepThroughId }
      throw new Error('Claude 对话回退记录无效')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return undefined
    }
  }

  write(threadId: string, scope: string | undefined, cut: ClaudeHistoryCut): void {
    const file = this.file(threadId, scope)
    if (!file) return
    const temporary = `${file}.${randomUUID()}.tmp`
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    try {
      fs.writeFileSync(temporary, JSON.stringify(cut), { mode: 0o600, flag: 'wx' })
      fs.renameSync(temporary, file)
    } finally {
      fs.rmSync(temporary, { force: true })
    }
  }

  clear(threadId: string, scope?: string): void {
    const file = this.file(threadId, scope)
    if (file) fs.rmSync(file, { force: true })
  }

  private file(threadId: string, scope?: string): string | undefined {
    if (!this.stateDir) return undefined
    const key = createHash('sha256').update(JSON.stringify([scope, threadId])).digest('hex')
    return path.join(this.stateDir, 'claude-revisions', `${key}.json`)
  }
}
