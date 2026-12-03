import { AGENT_CAPABILITIES } from '../../protocol/src/agents'
import { t } from '../../protocol/src/i18n'
import type { AgentKind } from '../../protocol/src/messages'
import type { ThreadView, TurnRetry } from './conversationState'

const QUIET_TURN_MS = 60_000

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
