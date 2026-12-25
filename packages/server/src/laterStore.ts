import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { AgentKind, ThreadTools } from '@qn/protocol'
import { parseUnreadKey, parseUnreadRecord, unreadKey, type UnreadRecord } from './unreadStore'
import { WorkspaceError } from './workspace/registry'

/** 定时器只在最近到期时工作，不参与 daemon 的忙闲判断。 */
export class LaterStore {
  private records: UnreadRecord = {}
  private readonly file: string
  private timer?: NodeJS.Timeout
  private revision = 0
  private readonly instance = randomUUID()

  constructor(directory: string, private readonly emit: (value: ThreadTools) => void,
    private readonly unread: (agent: AgentKind, threadId: string) => void, private readonly warn: () => void) {
    this.file = path.join(directory, 'later.json')
    try {
      this.records = parseUnreadRecord(JSON.parse(fs.readFileSync(this.file, 'utf8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn()
    }
    this.expire()
  }

  snapshot(): ThreadTools {
    return { instance: this.instance, revision: this.revision, search: true, landed: true,
      later: Object.entries(this.records).map(([key, at]) => ({ ...parseUnreadKey(key)!, at })) }
  }

  set(agent: AgentKind, threadId: string, at: number | null) {
    const key = unreadKey(agent, threadId)
    if ((this.records[key] ?? null) === at) return
    if (at !== null && (!Number.isSafeInteger(at) || at <= Date.now() || at > 8640000000000000)) {
      throw new WorkspaceError('params', '请选择未来的时间')
    }
    if (at !== null && !this.records[key] && Object.keys(this.records).length >= 1000) {
      throw new WorkspaceError('params', '稍后处理的对话已达上限')
    }
    const next = { ...this.records }
    if (at === null) delete next[key]
    else next[key] = at
    this.save(next, at !== null)
    this.schedule()
  }

  close() { clearTimeout(this.timer) }

  private schedule() {
    this.close()
    const first = Math.min(...Object.values(this.records))
    if (Number.isFinite(first)) {
      this.timer = setTimeout(() => this.expire(), Math.min(2147483647, Math.max(1, first - Date.now())))
      this.timer.unref()
    }
  }

  private expire() {
    const next = { ...this.records }
    let changed = false
    for (const [key, at] of Object.entries(next)) {
      if (at > Date.now()) continue
      const { agent, threadId } = parseUnreadKey(key)!
      this.unread(agent, threadId)
      delete next[key]
      changed = true
    }
    if (changed) this.save(next, false)
    this.schedule()
  }

  private save(next: UnreadRecord, requireWrite: boolean) {
    const tmp = this.file + '.' + process.pid + '.tmp'
    try {
      fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 })
      fs.renameSync(tmp, this.file)
    } catch {
      this.warn()
      if (requireWrite) throw new WorkspaceError('params', '无法保存稍后处理时间')
    }
    this.records = next
    this.revision++
    this.emit(this.snapshot())
  }
}
