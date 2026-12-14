import { AGENT_CAPABILITIES } from '../../protocol/src/agents'
import { t } from '../../protocol/src/i18n'
import type { AgentKind } from '../../protocol/src/messages'
import type { ThreadView, TurnRetry } from './conversationState'
import { formatDuration } from './turnGroups'

const QUIET_TURN_MS = 60_000
const ELAPSED_TICK_MS = 1_000

export function quietTurnDeadline(agent: AgentKind, thread: ThreadView | undefined, ready: boolean): number | undefined {
  if (!ready || !AGENT_CAPABILITIES[agent].silentFirstRetry || thread?.status !== 'running' ||
      !thread.activeTurnId || thread.error || thread.retry || thread.pendingApprovals.length ||
      thread.activity === 'pending' || thread.activity === 'input' || thread.plan?.turnId === thread.activeTurnId) return
  const turn = thread.turns?.findLast((entry) => entry.id === thread.activeTurnId)
  if (turn?.observedStartAtMs === undefined || turn.outcome) return
  const active = new Set(turn.itemIds)
  if (thread.items.some((item) => {
    if (!active.has(item.id)) return false
    if (item.kind === 'reasoning') return Boolean(item.summary.trim())
    if (item.kind === 'agent') return Boolean(item.text.trim())
    return item.kind !== 'user' && item.kind !== 'notice' && item.kind !== 'backgroundTask'
  })) return
  return turn.observedStartAtMs + QUIET_TURN_MS
}

export function subscribeToQuietTurn(deadline: number | undefined, callback: () => void): () => void {
  if (deadline === undefined) return () => {}
  const remaining = deadline - Date.now()
  if (remaining <= 0) return () => {}
  const timeout = setTimeout(callback, remaining)
  return () => clearTimeout(timeout)
}

export function quietTurnLabel(deadline: number | undefined): string | null {
  return deadline !== undefined && Date.now() >= deadline ? t('已等待 1 分钟，尚未收到 Codex 输出') : null
}

export function turnRetryLabel(retry?: TurnRetry): string {
  const attempt = retry?.attempt
  const maximum = retry?.maxAttempts
  const status = attempt && maximum && maximum >= attempt
    ? t('正在自动重试（第 {attempt}/{total} 次）', { attempt, total: maximum })
    : attempt ? t('正在自动重试（第 {attempt} 次）', { attempt }) : t('正在自动重试')
  return retry?.delayMs ? `${status} · ${t('重试间隔 {seconds} 秒', { seconds: Math.ceil(retry.delayMs / 1000) })}` : status
}

/**
 * 运行中轮次的计时起点：客户端首次确认该轮开始的时刻。
 * 不取目标机回报的 startedAt——SSH 目标与本机的时钟可能相差很多，拿它减本地 Date.now() 会得到离谱的用时。
 * 代价是断线重连后按本客户端重新计时，与「已等待 1 分钟」提示的口径一致。
 */
export function runningTurnStartedAtMs(thread: ThreadView | undefined): number | undefined {
  if (thread?.status !== 'running') return
  const turn = thread.turns?.findLast((entry) => entry.id === thread.activeTurnId && !entry.outcome)
    ?? thread.turns?.findLast((entry) => !entry.outcome)
  return turn?.observedStartAtMs
}

const elapsedSubscribers = new Set<() => void>()
let elapsedTimer: ReturnType<typeof setInterval> | undefined

/** 所有计时行共用一个每秒心跳，长会话里不会每行各开一个定时器。 */
export function subscribeToElapsedTick(callback: () => void): () => void {
  elapsedSubscribers.add(callback)
  if (elapsedTimer === undefined) {
    elapsedTimer = setInterval(() => {
      for (const subscriber of [...elapsedSubscribers]) subscriber()
    }, ELAPSED_TICK_MS)
  }
  return () => {
    elapsedSubscribers.delete(callback)
    if (elapsedSubscribers.size > 0) return
    clearInterval(elapsedTimer)
    elapsedTimer = undefined
  }
}

/** 本轮已用时，如「1m 47s」。没有起点或时钟回拨时返回 null，调用方据此不显示。 */
export function turnElapsedDuration(startedAtMs: number | undefined, now = Date.now()): string | null {
  if (startedAtMs === undefined || !Number.isFinite(startedAtMs)) return null
  const elapsed = now - startedAtMs
  return elapsed >= 0 ? formatDuration(elapsed) : null
}

/** 与轮次结束后的折叠头同一口径和同一份译文：「工作了 1m 47s」。 */
export function turnElapsedLabel(startedAtMs: number | undefined, now = Date.now()): string | null {
  const duration = turnElapsedDuration(startedAtMs, now)
  return duration === null ? null : t('工作了 {duration}', { duration })
}
