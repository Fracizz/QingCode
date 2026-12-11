import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  isTerminalDelegationStatus, parseDelegationTask, parseScheduleAccess, parseScheduleModel,
  type AgentKind, type DelegationRunParams, type DelegationTask,
} from '@qn/protocol'
import { asRecord } from '../agentV2'
import { parseScheduleRuntime } from '../schedule/runtime'

export type ExecutionOptions = Pick<DelegationRunParams, 'access' | 'model' | 'effort' | 'serviceTier' | 'runtime'>
type Entry = { task: DelegationTask; options: ExecutionOptions }
const LIMIT = 200

export function executionOptions(agent: AgentKind, raw: Record<string, unknown>): ExecutionOptions {
  return {
    access: parseScheduleAccess(agent, raw.access),
    model: parseScheduleModel(raw.model),
    effort: parseScheduleModel(raw.effort),
    serviceTier: parseScheduleModel(raw.serviceTier),
    runtime: parseScheduleRuntime(agent, raw.runtime),
  }
}

export class DelegationStore {
  private readonly dir: string
  private readonly file: string
  private readonly entries = new Map<string, Entry>()

  constructor(stateDir: string, private readonly warn: () => void) {
    this.dir = join(stateDir, 'delegation')
    this.file = join(this.dir, 'tasks.json')
    let recovered = false
    try {
      const raw: unknown = JSON.parse(readFileSync(this.file, 'utf8'))
      if (!Array.isArray(raw)) return
      for (const row of raw.slice(0, LIMIT)) {
        const entry = asRecord(row)
        const task = parseDelegationTask(entry?.task)
        if (!task || this.entries.has(task.id)) continue
        let options: ExecutionOptions | undefined
        try {
          options = executionOptions(task.agent, asRecord(entry?.options) ?? {})
        } catch {
          // 无法恢复执行配置时保留结果，后续发送由电脑重新提供配置。
        }
        if (!isTerminalDelegationStatus(task.status)) {
          task.status = 'failed'
          task.error = 'daemon_restart'
          delete task.stage
          delete task.activity
          delete task.pendingApproval
          task.updatedAt = Math.max(Date.now(), task.updatedAt + 1)
          recovered = true
        }
        if (task.termId) {
          delete task.termId
          task.updatedAt = Math.max(Date.now(), task.updatedAt + 1)
          recovered = true
        }
        this.entries.set(task.id, { task, options: options ?? executionOptions(task.agent, {}) })
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.warn()
    }
    if (recovered) this.persist()
  }

  get(id: string): Entry | undefined { return this.entries.get(id) }

  findThread(agent: AgentKind, threadId: string): Entry | undefined {
    for (const entry of this.entries.values()) {
      if (entry.task.agent === agent && entry.task.threadId === threadId) return entry
    }
  }

  list(): DelegationTask[] { return this.sorted().map(({ task }) => task) }

  set(task: DelegationTask, options: ExecutionOptions, requireSaved = false, persist = true): boolean {
    this.entries.set(task.id, { task, options })
    if (!persist) return true
    const saved = this.persist()
    if (!saved && requireSaved) this.entries.delete(task.id)
    return saved
  }

  private sorted(): Entry[] {
    return [...this.entries.values()].sort((a, b) => b.task.createdAt - a.task.createdAt)
  }

  private persist(): boolean {
    // 优先保留活动任务，完成后再按创建时间淘汰。
    const entries = this.sorted()
    const evicted = new Set<string>()
    for (const { task } of entries.slice().reverse()) {
      if (entries.length - evicted.size <= LIMIT) break
      if (isTerminalDelegationStatus(task.status)) evicted.add(task.id)
    }
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      const saved = entries.filter(({ task }) => !evicted.has(task.id)).map((entry) => entry.task.agent === 'claude'
        ? { ...entry, task: { ...entry.task, pendingApproval: undefined, activity: undefined } }
        : entry)
      const tmp = this.file + '.tmp'
      writeFileSync(tmp, JSON.stringify(saved), { mode: 0o600 })
      renameSync(tmp, this.file)
      for (const id of evicted) this.entries.delete(id)
      return true
    } catch {
      this.warn()
      return false
    }
  }
}
