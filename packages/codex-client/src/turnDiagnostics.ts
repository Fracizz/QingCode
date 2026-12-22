import { AGENT_CAPABILITIES } from '../../protocol/src/agents'
import { t } from '../../protocol/src/i18n'
import type { AgentKind } from '../../protocol/src/messages'
import type { ItemView, ThreadView, TurnRetry } from './conversationState'
import { subagentStatusTone } from './subagents'

const QUIET_TURN_MS = 60_000
const MINUTE_MS = 60_000
/** 高推理强度可能几分钟不出字，命令和工具可能长时间没有输出，分别放宽。 */
const STALL_MS = 5 * MINUTE_MS
const TOOL_STALL_MS = 15 * MINUTE_MS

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

export type TurnStall = { since: number; deadline: number }

const inProgress = (status: string | undefined) => /progress|running|started/i.test(status ?? '')

/** 最新一步正在运行的命令，供运行状态显示。压成一行，长命令由界面省略。 */
export function runningCommand(items: readonly ItemView[], activeIds: readonly string[] | undefined): string | undefined {
  if (!activeIds?.length) return undefined
  const ids = new Set(activeIds)
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!
    if (!ids.has(item.id) || item.kind === 'user' || item.kind === 'backgroundTask' || item.kind === 'notice') continue
    if (item.kind !== 'command') return undefined
    // 几条命令并行时，后发起的可能先结束，继续往前找还在运行的。
    if (inProgress(item.status)) return item.command.replace(/\s+/g, ' ').trim() || undefined
  }
}

function waitsForSubagent(item: ItemView): boolean {
  return item.kind === 'subagent' && [item.status, ...(item.agents ?? []).map(({ status }) => status)]
    .some((status) => ['active', 'warn'].includes(subagentStatusTone(status)))
}

/**
 * 运行中的轮次多久没有进展后提示可能卡住。只提示，是否中断由用户决定：
 * 客户端分不清卡死和安静的长命令。等待用户处理、自动重试、子代理运行期间不计。
 */
export function turnStall(thread: ThreadView | undefined, ready: boolean): TurnStall | undefined {
  if (!ready || thread?.status !== 'running' || !thread.activeTurnId || thread.lastProgressAtMs === undefined ||
      thread.error || thread.retry || thread.pendingApprovals.length ||
      thread.activity === 'pending' || thread.activity === 'input') return
  const active = new Set(thread.turns?.findLast((entry) => entry.id === thread.activeTurnId)?.itemIds)
  const items = thread.items.filter((item) => active.has(item.id))
  if (items.some(waitsForSubagent)) return
  const tool = items.some((item) => (item.kind === 'command' || item.kind === 'fileChange' || item.kind === 'other') && inProgress(item.status))
  return { since: thread.lastProgressAtMs, deadline: thread.lastProgressAtMs + (tool ? TOOL_STALL_MS : STALL_MS) }
}

/** 到期时通知一次，此后每分钟一次，让提示里的分钟数跟着走。 */
export function subscribeToTurnStall(deadline: number | undefined, callback: () => void): () => void {
  if (deadline === undefined) return () => {}
  let timer: ReturnType<typeof setTimeout>
  const schedule = (): void => {
    const late = Date.now() - deadline
    timer = setTimeout(() => {
      callback()
      schedule()
    }, late < 0 ? -late : MINUTE_MS - late % MINUTE_MS)
  }
  schedule()
  return () => clearTimeout(timer)
}

export function turnStallLabel(stall: TurnStall | undefined): string | null {
  const now = Date.now()
  return stall && now >= stall.deadline
    ? t('已 {minutes} 分钟没有新进展，可继续等待或停止本轮', { minutes: Math.floor((now - stall.since) / MINUTE_MS) }) : null
}

export function turnRetryLabel(retry?: TurnRetry): string {
  const attempt = retry?.attempt
  const maximum = retry?.maxAttempts
  const status = attempt && maximum && maximum >= attempt
    ? t('正在自动重试（第 {attempt}/{total} 次）', { attempt, total: maximum })
    : attempt ? t('正在自动重试（第 {attempt} 次）', { attempt }) : t('正在自动重试')
  return retry?.delayMs ? `${status} · ${t('重试间隔 {seconds} 秒', { seconds: Math.ceil(retry.delayMs / 1000) })}` : status
}
