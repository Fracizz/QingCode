import { t } from '../../protocol/src/i18n'
import type { AgentKind } from '../../protocol/src/messages'
import type { CodexRpcLike, TurnOverrides } from './api'
import type { ThreadView } from './conversationState'
import type { UserInput } from './codex-types'
import { CodexRpcError } from './rpc'
import { sameModelConfig, type ModelOptionLike } from './threadModel'
import { quietTurnDeadline } from './turnDiagnostics'

export type QuietRetryMode = 'retry' | 'fork'

export function reconnectForModelChange(
  rpc: CodexRpcLike, agent: AgentKind, view: ThreadView | undefined, models: readonly ModelOptionLike[], next: TurnOverrides,
): Promise<void> | undefined {
  const previous = view?.lastTurnConfig ?? view?.savedConfig
  if (agent !== 'codex' || !view || view.status === 'running' || !previous?.model || !next.model ||
      view.pendingApprovals.length || view.backgroundTasks?.length || view.subagent ||
      sameModelConfig(models, previous, { ...previous, model: next.model })) return
  return rpc.request('qingcode/thread/recover', { threadId: view.id, mode: 'switch', model: next.model })
    .then(() => {}, (error: unknown) => {
      // Older targets can still handle a normal model override. Never fall through on timeout.
      if (error instanceof CodexRpcError && (error.code === -32601 || error.data === 'forbidden' ||
        (error.code === -32600 && /unknown variant/i.test(error.message)))) return
      throw error
    })
}

function opener(view: ThreadView, turnId: string) {
  const turn = view.turns?.at(-1)
  if (turn?.id !== turnId || view.pendingApprovals.length || view.backgroundTasks?.length || view.subagent ||
      view.plan?.turnId === turnId || view.retry) return
  const ids = new Set(turn.itemIds)
  const items = view.items.filter(item => ids.has(item.id) && item.kind !== 'notice' &&
    !(item.kind === 'reasoning' && !item.summary.trim()) && !(item.kind === 'agent' && !item.text.trim()))
  const item = items[0]
  if (items.length !== 1 || item?.kind !== 'user' || item.pending || item.pendingSteer || item.steering ||
      item.sendError || item.sendMode === 'steer' || item.answeredQuestions || (!item.text.trim() && !item.inputExtras?.length)) return
  return item
}

export function quietRetryAvailable(view: ThreadView | undefined): boolean {
  return !!view?.activeTurnId && !!opener(view, view.activeTurnId)
}

/** Revalidate the exact interrupted turn after the daemon barrier, including output racing the click. */
export async function prepareQuietRetry(
  rpc: CodexRpcLike, threadId: string, turnId: string, mode: QuietRetryMode, current: () => ThreadView | undefined,
): Promise<{ input: UserInput[]; overrides: TurnOverrides }> {
  const before = current()
  const deadline = quietTurnDeadline('codex', before, true)
  const item = before && opener(before, turnId)
  const changed = () => new Error(t('当前轮次已变化，请核对对话后再试'))
  if (!before || before.id !== threadId || before.activeTurnId !== turnId || !item || deadline === undefined || Date.now() < deadline) throw changed()
  const overrides: TurnOverrides = before.lastTurnConfig ?? before.savedConfig ?? {}
  const result = await rpc.request('qingcode/thread/recover', { threadId, turnId, mode, model: overrides.model ?? undefined })
  const after = current()
  if (result?.threadId !== threadId || (mode === 'retry' && !result.reconnected) || after?.id !== threadId ||
      after.status === 'running' || after.turns?.at(-1)?.outcome !== 'interrupted' || opener(after, turnId)?.id !== item.id) throw changed()
  const input: UserInput[] = item.text.trim() ? [{ type: 'text', text: item.text, text_elements: [] }] : []
  input.push(...item.inputExtras ?? [])
  return { input, overrides }
}
