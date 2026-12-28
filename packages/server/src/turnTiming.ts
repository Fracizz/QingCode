import { TOKEN_SPEED_METHOD, type TokenSpeed } from '@qn/protocol'
import { TokenMeter } from './tokenSpeed'

const MAX_COMPLETED_TURNS = 4_096

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function durationFromTimestamps(turn: Record<string, unknown>): number | undefined {
  const { startedAt, completedAt } = turn
  if (typeof startedAt !== 'number' || startedAt <= 0 || typeof completedAt !== 'number') return
  const duration = (completedAt - startedAt) * 1000
  return validDuration(duration) ? duration : undefined
}

// Claude、pi 重读历史时轮次 ID 可能不同，只接受同一会话里启动消息的稳定 ID。
function openingKey(threadId: string, turn: Record<string, unknown>): string | undefined {
  const first = Array.isArray(turn.items) ? turn.items[0] : undefined
  if (isRecord(first) && first.type === 'userMessage' && typeof first.id === 'string' && first.id) {
    return JSON.stringify([threadId, first.id])
  }
}

export class TurnTiming {
  private readonly started = new Map<string, { at: number; startedAt: unknown; meter?: TokenMeter; opening?: string }>()
  private readonly completed = new Map<string, { durationMs: number; tokenSpeed?: TokenSpeed; opening?: string }>()
  private readonly byOpening = new Map<string, string>()

  constructor(private readonly agent = 'codex', private readonly emit?: (message: Record<string, unknown>) => void) {}

  meter({ threadId, turnId }: Record<string, unknown>) {
    if (typeof threadId === 'string' && typeof turnId === 'string') {
      return this.started.get(JSON.stringify([threadId, turnId]))?.meter
    }
  }

  notification(message: Record<string, unknown>): Record<string, unknown> {
    const { method, params } = message
    if (method !== 'turn/started' && method !== 'turn/completed') {
      if (!isRecord(params)) return message
      if (this.agent === 'codex' && (method === 'item/agentMessage/delta' || method === 'item/reasoning/textDelta' ||
          method === 'item/reasoning/summaryTextDelta' || method === 'item/completed' || method === 'thread/tokenUsage/updated')) {
        this.meter(params)?.codex(method, params, performance.now())
      }
      if (method === 'item/started' && isRecord(params.item) &&
          ['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall', 'webSearch'].includes(String(params.item.type))) {
        this.meter(params)?.pause()
      }
      return message
    }
    if (!isRecord(params) || typeof params.threadId !== 'string' || !isRecord(params.turn) || typeof params.turn.id !== 'string') return message
    const turn = params.turn
    const key = JSON.stringify([params.threadId, turn.id])
    if (method === 'turn/started') {
      if (!this.started.has(key) && !this.completed.has(key)) {
        const at = performance.now()
        const { threadId } = params
        const turnId = turn.id
        const meter = this.emit && new TokenMeter(at, (tokenSpeed) => {
          this.emit?.({ method: TOKEN_SPEED_METHOD, params: { threadId, turnId, tokenSpeed } })
        })
        const opening = this.agent === 'codex' ? undefined : openingKey(threadId, turn)
        this.started.set(key, { at, startedAt: turn.startedAt, meter, opening })
      }
      return message
    }

    const active = this.started.get(key)
    const start = active?.at
    const previous = this.completed.get(key)
    const tokenSpeed = active?.meter?.snapshot() ?? previous?.tokenSpeed
    if (tokenSpeed) delete tokenSpeed.liveRate
    this.started.delete(key)
    // 中继计时使用目标机的单调时钟，避免各客户端的时钟、网络和回放速度影响用时。
    const duration = validDuration(turn.durationMs) ? turn.durationMs
      : previous?.durationMs ?? durationFromTimestamps(turn) ?? (start === undefined ? undefined : Math.round(performance.now() - start))
    if (duration === undefined) return message
    const opening = active?.opening ?? previous?.opening
    this.completed.set(key, { durationMs: duration, tokenSpeed, opening })
    if (opening && tokenSpeed) this.byOpening.set(opening, key)
    if (this.completed.size > MAX_COMPLETED_TURNS) {
      const oldest = this.completed.keys().next().value!
      const id = this.completed.get(oldest)?.opening
      if (id && this.byOpening.get(id) === oldest) this.byOpening.delete(id)
      this.completed.delete(oldest)
    }
    return duration === turn.durationMs && !tokenSpeed ? message
      : { ...message, params: { ...params, turn: { ...turn, durationMs: duration, ...(tokenSpeed && { tokenSpeed }) } } }
  }

  history(result: unknown, pageThreadId?: string): unknown {
    if ((!this.completed.size && !this.started.size) || !isRecord(result)) return result
    const fill = (turns: unknown[], threadId: string) => turns.map((turn: unknown) => {
      if (!isRecord(turn) || typeof turn.id !== 'string') return turn
      const key = JSON.stringify([threadId, turn.id])
      if (turn.status === 'inProgress') {
        // Claude、pi 的运行中快照是读取时现拼的，开始时间要用轮次真正开始时记下的。
        const active = this.started.get(key)
        if (!active) return turn
        const tokenSpeed = active.meter?.snapshot()
        return { ...turn, ...(typeof active.startedAt === 'number' && { startedAt: active.startedAt }), ...(tokenSpeed && { tokenSpeed }) }
      }
      const saved = this.completed.get(key)
      if (!saved) {
        const opening = this.byOpening.size && openingKey(threadId, turn)
        const original = opening && this.byOpening.get(opening)
        const tokenSpeed = original && this.completed.get(original)?.tokenSpeed
        return tokenSpeed && turn.status === 'completed' ? { ...turn, tokenSpeed } : turn
      }
      return { ...turn, ...(!validDuration(turn.durationMs) && { durationMs: saved.durationMs }),
        ...(saved.tokenSpeed && { tokenSpeed: saved.tokenSpeed }) }
    })
    if (pageThreadId && Array.isArray(result.data)) return { ...result, data: fill(result.data, pageThreadId) }
    const thread = result.thread
    if (!isRecord(thread) || typeof thread.id !== 'string' || !Array.isArray(thread.turns) || !thread.turns.length) return result
    return { ...result, thread: { ...thread, turns: fill(thread.turns, thread.id) } }
  }

  clearRunning(): void {
    this.started.clear()
  }

  clear(): void {
    this.clearRunning()
    this.completed.clear()
    this.byOpening.clear()
  }
}
