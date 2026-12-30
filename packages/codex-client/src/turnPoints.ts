// 按用户消息定位轮次：文件回滚与编辑重发共用。

import type { AgentKind } from '../../protocol/src/messages'
import type { UserInput } from './codex-types'
import type { ItemView, ThreadView, TurnMeta } from './conversation'
import { CodexRpcError } from './rpc'
import { t } from '../../protocol/src/i18n'

/** 条目 → 所属轮次。重新载入后同一条目可能同时有实时记录和历史记录，后写入的（历史）优先。 */
function turnsByItem(turns: readonly TurnMeta[] | undefined): Map<string, TurnMeta> {
  const owners = new Map<string, TurnMeta>()
  for (const turn of turns ?? []) {
    for (const id of turn.itemIds) owners.set(id, turn)
  }
  return owners
}

/**
 * 开启一轮的用户消息 id → 轮次 id。轮内追加的引导消息不在其中：
 * 回滚与分支只能以整轮为单位，落在轮次中间的消息不能作为起点。
 */
export function turnOpeningMessages(view: Pick<ThreadView, 'items' | 'turns'> | undefined): Map<string, string> {
  const owners = turnsByItem(view?.turns)
  const opened = new Set<TurnMeta>()
  const result = new Map<string, string>()
  for (const item of view?.items ?? []) {
    const turn = owners.get(item.id)
    if (!turn || opened.has(turn)) continue
    // 只看每轮的第一个条目：Agent 自行开始的轮次里后来并入的用户消息不算开场。
    opened.add(turn)
    if (item.kind === 'user' && !item.pending && item.steering !== 'currentTurn') result.set(item.id, turn.id)
  }
  return result
}

/** 最新被中断的轮次可能没有收到消息回显，只用已归属该轮次的开场消息。 */
export function interruptedTurnUserId(view: ThreadView | undefined): string | undefined {
  const turn = view?.turns?.at(-1)
  if (view?.status === 'running' || view?.activity !== 'interrupted' || turn?.outcome !== 'interrupted') return
  const ids = new Set(turn.itemIds)
  const first = view.items.find((item) => ids.has(item.id))
  if (first?.kind === 'user' && first.steering !== 'currentTurn') return first.id
}

// 停止后的"继续"只为续跑上一轮，不占消息气泡。按中英文原文识别，切换语言后历史里的也能认出。
const CONTINUE_TEXTS = new Set(['继续', 'Continue']) // i18n-ignore: 识别历史消息原文

function isContinuePrompt(item: ItemView): boolean {
  return item.kind === 'user' && CONTINUE_TEXTS.has(item.text.trim()) && !item.sendError && !item.steering && !item.pendingSteer &&
    !item.images?.length && !item.files?.length && !item.skills?.length && !item.inputExtras?.length
}

function precedingInterruptedTurn(items: readonly ItemView[], index: number, owners: ReadonlyMap<string, TurnMeta>): TurnMeta | undefined {
  const own = owners.get(items[index]!.id)
  for (let i = index - 1; i >= 0; i--) {
    const previous = owners.get(items[i]!.id)
    if (previous) return previous !== own && previous.outcome === 'interrupted' ? previous : undefined
  }
}

/** 连续中断时，继续入口沿隐藏的续跑消息回到原来的用户气泡。 */
export function interruptedContinueUserId(view: ThreadView | undefined): string | undefined {
  if (!view || view.status === 'running' || view.activity !== 'interrupted') return
  const { items, turns } = view
  if (!turns?.length) {
    // 旧历史没有轮次索引时，用最后一条可见的普通用户消息。
    return items.findLast((item) => item.kind === 'user' && !item.sendError && !item.pendingSteer && item.steering !== 'currentTurn')?.id
  }
  let turn = turns.at(-1)
  if (turn?.outcome !== 'interrupted') return
  const owners = turnsByItem(turns)
  const openings = new Map<TurnMeta, number>()
  items.forEach((item, index) => {
    const owner = owners.get(item.id)
    if (owner && !openings.has(owner)) openings.set(owner, index)
  })
  while (turn) {
    const index = openings.get(turn)
    if (index === undefined) return
    const first = items[index]
    if (first?.kind !== 'user' || first.sendError || first.pendingSteer || first.steering === 'currentTurn') return
    const previous = isContinuePrompt(first) ? precedingInterruptedTurn(items, index, owners) : undefined
    if (!previous) return first.id
    turn = previous
  }
}

/** 中断后没有任何输出的开场消息，Claude 的会话记录里可能没有它。 */
function interruptedWithoutOutput(view: ThreadView | undefined): Extract<ItemView, { kind: 'user' }> | undefined {
  const id = interruptedContinueUserId(view)
  const index = id === undefined ? -1 : view!.items.findIndex((item) => item.id === id)
  const item = view?.items[index]
  if (item?.kind !== 'user') return
  return view!.items.slice(index + 1).every((later) => later.kind === 'notice' || isContinuePrompt(later)) ? item : undefined
}

export type InterruptedResend = { text: string; attachments: UserInput[]; input: UserInput[] }

/**
 * Claude 刚收到消息就被中断时，会话记录里可能没有这条消息，只发"继续"它看不到原文和图片。
 * 中断后没有任何输出时，返回原消息供"继续"重发。已有输出说明消息已保存，仍发"继续"。
 */
export function interruptedResend(agent: AgentKind, view: ThreadView | undefined): InterruptedResend | undefined {
  if (agent !== 'claude') return
  const item = interruptedWithoutOutput(view)
  if (!item || item.answeredQuestions) return
  const attachments: UserInput[] = [...item.inputExtras ?? []]
  if (!item.text.trim() && !attachments.length) return
  const input: UserInput[] = item.text.trim() ? [{ type: 'text', text: item.text, text_elements: [] }, ...attachments] : attachments
  return { text: item.text, attachments, input }
}

/**
 * 去掉紧接在被中断轮次之后的"继续"消息。往前找最近一条已归属轮次的条目，
 * 它所在的轮次被中断、且与这条消息不是同一轮时才隐藏；本地占位消息尚无轮次也适用。
 */
export function withoutContinuePrompts<T extends ItemView>(items: readonly T[], turns: readonly TurnMeta[] | undefined): readonly T[] {
  if (!turns?.some((turn) => turn.outcome === 'interrupted') || !items.some(isContinuePrompt)) return items
  const owners = turnsByItem(turns)
  const hidden = new Set<number>()
  items.forEach((item, index) => {
    if (isContinuePrompt(item) && precedingInterruptedTurn(items, index, owners)) hidden.add(index)
  })
  return hidden.size ? items.filter((_, index) => !hidden.has(index)) : items
}

export type BranchPoint =
  /** 保留到 turnId 这一轮（含）。 */
  | { kind: 'turn'; turnId: string }
  /** 这条消息之前没有任何轮次，开新会话即可。 */
  | { kind: 'start' }
  /** 上一轮在尚未加载的更早历史里。 */
  | { kind: 'earlier' }

/** 修改 itemId 这条消息后重发时应从哪里分支；无法确定时返回 null。 */
export function branchPoint(
  view: Pick<ThreadView, 'items' | 'turns' | 'historyCursor'> | undefined,
  itemId: string,
): BranchPoint | null {
  const index = view?.items.findIndex((item) => item.id === itemId) ?? -1
  if (!view || index < 0) return null
  const owners = turnsByItem(view.turns)
  if (!owners.has(itemId)) return null
  let unknown = false
  for (let i = index - 1; i >= 0; i--) {
    const item = view.items[i]!
    const turn = owners.get(item.id)
    if (!turn) {
      // 归属不明的对话内容之前不能当作“没有历史”。
      if (item.kind === 'user' || item.kind === 'agent') unknown = true
      continue
    }
    if (turn.itemIds.includes(itemId)) continue
    return unknown ? null : { kind: 'turn', turnId: turn.id }
  }
  if (view.historyCursor) return { kind: 'earlier' }
  return unknown ? null : { kind: 'start' }
}

/** 运行期间不能回退。以轮次起始消息为边界的 Agent 只为开场消息提供编辑。 */
export function canReviseMessage(
  caps: { revert: boolean; revertSteeredTurn: boolean }, running: boolean, itemId: string,
  turnOpeners: ReadonlyMap<string, string>,
): boolean {
  return !running && caps.revert && (caps.revertSteeredTurn || turnOpeners.has(itemId))
}

export type MessageRevisionMode =
  | 'revert'
  /** 只有目标确认没保存过原消息，才可替换。 */
  | 'replace'
  | 'restart'
  | 'savedFirst'
  | 'unavailable'

export type MessageRevisionNote = { text: string; blocked?: boolean }

export function messageRevisionNote(mode: MessageRevisionMode): MessageRevisionNote {
  switch (mode) {
    case 'revert': return { text: t('这条消息及之后的旧对话将被替换。') }
    case 'replace': return { text: t('仅当 Claude 未保存原消息时才能替换。无法替换时会保留修改，不会发送。') }
    case 'restart': return { text: t('将在当前对话中从头开始。若首轮已保存，Claude 会启用新会话。原消息和回复将从此处移除，文件保持不变。') }
    case 'savedFirst': return { blocked: true, text: t('当前目标的 Claude SDK 无法回退到已保存的首条消息之前。可复制修改后的内容，在新对话中发送。') }
    case 'unavailable': return { blocked: true, text: t('无法回退到这条消息之前。可复制修改后的内容，在新对话中发送。') }
  }
}

/** 中断时保留编辑入口。无法回退的消息只允许编辑和复制，不能按普通消息发送。 */
export function messageRevisionModes(
  view: ThreadView | undefined,
  caps: { revert: boolean; revertSteeredTurn: boolean; revertFirstTurn: boolean; claudeFirstTurnReset?: boolean },
  ephemeral = false,
): ReadonlyMap<string, MessageRevisionMode> {
  const modes = new Map<string, MessageRevisionMode>()
  if (!view || view.status === 'running') return modes

  const openers = turnOpeningMessages(view)
  const stoppedOpening = interruptedTurnUserId(view)
  const stoppedMessage = interruptedContinueUserId(view)
  const owners = turnsByItem(view.turns)
  const stoppedOpener = (id: string) => id === stoppedOpening || (id === stoppedMessage && owners.get(id)?.outcome === 'interrupted')
  const first = caps.revertFirstTurn ? undefined : view.items.find((item) => openers.has(item.id) || stoppedOpener(item.id))?.id
  const silent = caps.revert && !ephemeral ? interruptedWithoutOutput(view)?.id : undefined
  const firstPoint = first ? branchPoint(view, first) : undefined
  // 按条目翻页时，最早可见的用户消息可能是轮内引导。等加载到该轮开头再允许回退。
  const partialTurnId = view.historyCursor && 'items' in view.historyCursor ? view.historyCursor.turn.id : undefined
  for (const item of view.items) {
    const stopped = stoppedOpener(item.id)
    if (item.kind !== 'user' || item.sendError || item.pendingSteer || (item.pending && !stopped)) continue
    const owner = owners.get(item.id)
    const hasBoundary = owner && owner.id !== partialTurnId && !ephemeral &&
      (item.id !== first || (firstPoint !== null && firstPoint?.kind !== 'start'))
    if (hasBoundary && caps.revert && (stopped || canReviseMessage(caps, false, item.id, openers))) {
      modes.set(item.id, 'revert')
    } else if (!ephemeral && firstPoint?.kind === 'start' && item.id === first && caps.revert) {
      if (caps.claudeFirstTurnReset && view.claudeFirstTurnReset) modes.set(item.id, 'restart')
      else if (item.id === stoppedMessage) modes.set(item.id, item.id === silent ? 'replace' : 'savedFirst')
    } else if (item.id === stoppedMessage) {
      modes.set(item.id, 'unavailable')
    }
  }
  return modes
}

/** 超时或断线时，Agent 可能已经执行，恢复队列前由用户核对。 */
export function revisionOutcomeUnconfirmed(error: unknown): boolean {
  return !(error instanceof CodexRpcError) || error.code === -32000
}
