import { terminalSubmittingId, type ItemView, type TerminalChatState } from '@qn/codex-client'
import type { DeliveryView } from '../turnDelivery/turnDeliveryModel'

type TurnState = Pick<TerminalChatState, 'items' | 'submission' | 'delivery' | 'working' | 'blocked'>
const TURN_ID = 'terminal-turn'

/** 终端记录没有轮次信息。引导和问题回答属于进行中的轮次，其余用户消息各开始一轮。 */
function opensTurn(item: ItemView): boolean {
  return item.kind === 'user' && item.steering !== 'currentTurn' && !item.answeredQuestions?.length
}

function currentTurnItems(state: TurnState): ItemView[] {
  const { submission } = state
  // 新消息已交给终端但尚未写入记录，上一轮的结果不再算作本轮。
  if (submission && !submission.echoedId && terminalSubmittingId(state as TerminalChatState) === submission.item.id) return []
  const start = state.items.findLastIndex(opensTurn)
  // 没有找到提问时，已加载的记录都属于同一个长轮次。
  return state.items.slice(Math.max(0, start)).filter((item) => item.kind !== 'notice' || !item.recap)
}

/** 把终端聊天的最近一轮整理成单轮汇总需要的数据，手机用它显示一行结果。 */
export function terminalDelivery(state: TurnState | null): { view: DeliveryView; error?: { id: string; text: string } } {
  const active = !!(state?.working || state?.blocked)
  const turn = state ? currentTurnItems(state) : []
  // CLI 已停下却没有结果的命令不会再更新，不能一直显示运行中。
  const items = active ? turn : turn.filter((item) => item.kind !== 'command' || item.status !== 'inProgress')
  const last = active ? undefined : turn.findLast((item) => item.kind !== 'reasoning')
  return {
    view: {
      items, status: active ? 'running' : 'idle', activeTurnId: active ? TURN_ID : null,
      turns: [{ id: TURN_ID, startedAtMs: null, durationMs: null, itemIds: items.map(({ id }) => id) }],
    },
    ...(last?.kind === 'notice' && last.tone === 'error' ? { error: { id: last.id, text: last.text } } : {}),
  }
}

/** 把终端聊天已加载的全部内容按轮次整理成概览卡片需要的数据。error 只看最近一轮。 */
export function terminalConversationDelivery(state: TurnState | null): ReturnType<typeof terminalDelivery> {
  const current = terminalDelivery(state)
  const active = current.view.status === 'running'
  const start = state ? state.items.findLastIndex(opensTurn) : -1
  const items = (state?.items ?? []).filter((item, index) =>
    (item.kind !== 'notice' || !item.recap) && (item.kind !== 'command' || item.status !== 'inProgress' || active && index >= start))
  const turns: NonNullable<DeliveryView['turns']> = []
  for (const item of items) {
    if (!turns.length || opensTurn(item)) turns.push({ id: `${TURN_ID}:${item.id}`, startedAtMs: null, durationMs: null, itemIds: [] })
    turns.at(-1)!.itemIds.push(item.id)
  }
  return { ...current, view: { items, turns, status: current.view.status, activeTurnId: active ? turns.at(-1)?.id ?? null : null } }
}
