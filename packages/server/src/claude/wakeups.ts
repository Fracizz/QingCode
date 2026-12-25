// 只跟踪当前 CLI 进程的主会话。历史消息和工具的展示文字都不能证明定时器仍然存在。
import { asRecord, finite, type Json } from '../agentV2'

const MINUTE = 60_000
const GRACE = 10 * MINUTE
const MAX_RECURRING = 7 * 24 * 60 * MINUTE
const LOOP = Symbol('dynamic loop')
type Wakeup = { at: number; expires: number; cron: string; repeat: boolean; offset: number }
type Tool = { name: string; cron?: string; id?: string; delay?: number; stop?: boolean; recurring?: boolean }

// 仅用于估算下一次时间，实际调度与时区都由目标机 Claude 决定。
function field(value: string, min: number, max: number): Set<number> | undefined {
  const values = new Set<number>()
  for (const part of value.split(',')) {
    const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part)
    if (!match) return
    const start = match[1] === '*' ? min : Number(match[1])
    const end = match[2] ? Number(match[2]) : match[1] === '*' || match[3] ? max : start
    const step = Number(match[3] ?? 1)
    if (start < min || start > end || end > max || step < 1) return
    for (let n = start; n <= end; n += step) values.add(n)
  }
  return values
}

export function nextCronTime(expression: string, now: number): number | undefined {
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== 5 || expression.length > 256) return
  const minutes = field(parts[0]!, 0, 59)
  const hours = field(parts[1]!, 0, 23)
  const days = field(parts[2]!, 1, 31)
  const months = field(parts[3]!, 1, 12)
  const weekdays = field(parts[4]!, 0, 7)
  if (!minutes || !hours || !days || !months || !weekdays) return
  const day = new Date(now)
  day.setHours(0, 0, 0, 0)
  for (let i = 0; i < 1462; i++, day.setDate(day.getDate() + 1)) {
    if (!months.has(day.getMonth() + 1)) continue
    const dom = days.has(day.getDate())
    const dow = weekdays.has(day.getDay()) || (day.getDay() === 0 && weekdays.has(7))
    if (!(parts[2] === '*' || parts[4] === '*' ? dom && dow : dom || dow)) continue
    for (let h = 0; h < 24; h++) {
      if (!hours.has(h)) continue
      for (let m = 0; m < 60; m++) {
        if (!minutes.has(m)) continue
        const date = new Date(day)
        date.setHours(h, m)
        if (date.getHours() === h && date.getTime() > now) return date.getTime()
      }
    }
  }
}

function nextFire(job: Wakeup, now: number): number {
  const match = nextCronTime(job.cron, now - job.offset)
  return match ? match + job.offset : job.expires
}

export class ClaudeWakeups {
  private readonly pending = new Map<string, Tool>()
  private readonly jobs = new Map<string | symbol, Wakeup>()

  get size(): number { return this.jobs.size }
  get nextAt(): number {
    let at = Infinity
    for (const job of this.jobs.values()) at = Math.min(at, job.at)
    return at
  }
  get checkAt(): number {
    let at = Infinity
    for (const job of this.jobs.values()) at = Math.min(at, job.expires, job.repeat ? job.at + GRACE : Infinity)
    return at
  }

  clear(): void {
    this.pending.clear()
    this.jobs.clear()
  }

  advance(now: number): void {
    for (const [id, job] of this.jobs) {
      if (job.expires <= now) this.jobs.delete(id)
      else if (job.repeat && job.at + GRACE <= now) job.at = nextFire(job, now)
    }
  }

  /** 只有 CLI 标明来源的提交才算触发。普通提问、子任务完成等不会误删计划。 */
  fired(source: string | undefined, now: number): boolean {
    if (source === 'loop_wakeup') return this.jobs.delete(LOOP)
    if (source !== 'schedule_wakeup') return false
    // Hook 没有任务 ID，按最早应触发的任务匹配。Stop 的清单再校准相邻的任务。
    let first: string | undefined
    for (const [id, job] of this.jobs) {
      if (typeof id === 'string' && job.at <= now + MINUTE && (!first || job.at < this.jobs.get(first)!.at)) first = id
    }
    if (!first) return false
    const job = this.jobs.get(first)!
    if (job.repeat) job.at = nextFire(job, Math.max(now, job.at))
    else this.jobs.delete(first)
    return true
  }

  reconcile(crons: readonly { id: string }[], now: number): boolean {
    const ids = new Set(crons.map((cron) => cron.id))
    let changed = false
    // CLI 2.1.358 的 UserPromptSubmit 可能不带 source，Stop 仍有当前会话的完整清单。
    for (const [id, job] of this.jobs) {
      if (typeof id !== 'string') continue
      if (!ids.delete(id)) {
        this.jobs.delete(id)
        changed = true
      } else if (job.repeat && job.at <= now) {
        job.at = nextFire(job, now)
        changed = true
      }
    }
    // ScheduleWakeup 回执没有 id。扣掉所有已知的 Cron 后才判断动态循环是否仍在等待。
    if (!ids.size && this.jobs.delete(LOOP)) changed = true
    return changed
  }

  observe(record: Json, now: number): boolean {
    if (record.parent_tool_use_id || record.agent_id || record.isReplay) return false
    if (record.type === 'result') this.pending.clear()
    if (record.type !== 'assistant' && record.type !== 'user') return false
    const content = asRecord(record.message)?.content
    if (!Array.isArray(content)) return false
    let changed = false
    for (const value of content) {
      const block = asRecord(value)
      if (record.type === 'assistant' && block?.type === 'tool_use' && typeof block.id === 'string') {
        const { name } = block
        if (name !== 'ScheduleWakeup' && name !== 'CronCreate' && name !== 'CronDelete') continue
        const input = asRecord(block.input)
        // 不保留 prompt、reason 或其他工具输入。
        this.pending.set(block.id, { name, cron: typeof input?.cron === 'string' ? input.cron : undefined,
          id: typeof input?.id === 'string' ? input.id : undefined, delay: finite(input?.delaySeconds) ?? undefined,
          stop: input?.stop === true, recurring: input?.recurring !== false })
      } else if (record.type === 'user' && block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        const tool = this.pending.get(block.tool_use_id)
        this.pending.delete(block.tool_use_id)
        if (!tool || block.is_error || record.is_error) continue
        const result = content.length === 1 ? asRecord(record.tool_use_result) : null
        changed = this.success(tool, result, now) || changed
      }
    }
    return changed
  }

  private success(tool: Tool, result: Json | null, now: number): boolean {
    if (tool.name === 'ScheduleWakeup') {
      if (tool.stop || result?.stopped) return this.jobs.delete(LOOP)
      const at = finite(result?.scheduledFor) ?? (tool.delay ? now + Math.max(60, Math.min(3600, tool.delay)) * 1000 : 0)
      if (at <= 0 || at > now + 3600_000 + GRACE) return false
      this.jobs.set(LOOP, { at, expires: at + GRACE, cron: '', repeat: false, offset: 0 })
      return true
    }
    const id = typeof result?.id === 'string' ? result.id : tool.id
    if (tool.name === 'CronDelete') {
      const removed = id && this.jobs.delete(id)
      if (result?.endedLoopWakeup) return this.jobs.delete(LOOP) || !!removed
      return !!removed
    }
    if (!id || !tool.cron || result?.durable === true) return false
    const nominal = nextCronTime(tool.cron, now)
    const at = finite(result?.nextFireAt) ?? nominal
    if (!at || at <= 0 || at > 8.64e15) return false
    // CLI 为每个任务加入偏移，以实际首次时间为准，后续仅估算。
    const offset = nominal === undefined ? 0 : at - nominal
    const repeat = Boolean(result?.recurring ?? tool.recurring)
    const maxAge = finite(result?.maxAgeMs)
    const expires = repeat ? now + (maxAge && maxAge > 0 ? Math.min(MAX_RECURRING, maxAge) : MAX_RECURRING) : at + GRACE
    this.jobs.set(id, { at, expires, repeat, cron: tool.cron, offset })
    return true
  }
}
