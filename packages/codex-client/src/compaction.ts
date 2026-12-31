import { t } from '../../protocol/src/i18n'
import { asRecord, positive } from './conversationPayload'
import type { ItemView } from './conversationState'

type OtherItem = Extract<ItemView, { kind: 'other' }>

export function isCompactionItem(item: ItemView): item is OtherItem & { type: 'contextCompaction' } {
  return item.kind === 'other' && item.type === 'contextCompaction'
}

const tokenFormatter = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 })

/** "(382K → 33.7K token)". Empty until both sides are known and the context actually shrank. */
export function compactionTokensLabel(item: OtherItem): string {
  const { before, after } = item.compaction ?? {}
  if (item.status !== 'completed' || !before || !after || after >= before) return ''
  return t('({before} → {after} token)', { before: tokenFormatter.format(before), after: tokenFormatter.format(after) })
}

/** Claude and pi report both counts on the item. */
export function reportedCompaction(item: Record<string, unknown>): OtherItem['compaction'] {
  const before = positive(item.tokensBefore)
  const after = positive(item.tokensAfter)
  return before && after ? { before, after } : undefined
}

export function contextTokens(tokenUsage: unknown): number | undefined {
  return positive(asRecord(asRecord(tokenUsage)?.last)?.totalTokens) ?? undefined
}

/** Codex reports no counts. It refreshes the usage before completing the item, so the last update seen meanwhile is the new size. */
export function trackCompactionUsage(items: ItemView[], tokenUsage: unknown): ItemView[] {
  const index = items.findLastIndex((item) => isCompactionItem(item) && item.status === 'inProgress')
  const item = items[index]
  const after = contextTokens(tokenUsage)
  if (!item || item.kind !== 'other' || !item.compaction?.before || !after) return items
  const updated = { ...item, compaction: { ...item.compaction, after } }
  return items.map((current, position) => position === index ? updated : current)
}
