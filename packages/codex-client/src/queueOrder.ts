import type { ItemView } from './conversationState'

// Keep the actual queue intact until the receipt. Identical text is not a delivery identity.
export function submissionBubbleId(items: readonly ItemView[], clientId: string): string | undefined {
  return items.findLast(item => item.kind === 'user' && !item.sendError &&
    (item.id === clientId || item.clientId === clientId))?.id
}

type QueuedMessage = { id: string | number; sending?: boolean; error?: string }

/**
 * 把排队消息移到 anchorId 之前或之后，两端共用。无法移动时返回原数组。
 * 正在发送的消息保持原位，也不能把其他消息排到正在发送的队首之前。
 * 队首的 error 表示队列暂停：换了队首后仍须等用户继续，不能因为排序就自动发出。
 */
export function moveQueuedMessage<T extends QueuedMessage>(
  list: T[], id: T['id'], anchorId: T['id'], placement: 'before' | 'after',
  pause: { message: string; /** 针对整个队列的暂停原因，随队首转移；其余原因属于消息本身，留在原消息上。 */ isQueuePause: (error: string) => boolean },
): T[] {
  const moved = list.find((item) => item.id === id)
  if (!moved || moved.sending || id === anchorId) return list
  const next = list.filter((item) => item.id !== id)
  const anchor = next.findIndex((item) => item.id === anchorId)
  if (anchor < 0) return list
  next.splice(anchor + (placement === 'after' ? 1 : 0), 0, moved)
  if (next.every((item, index) => item === list[index])) return list
  const head = list[0]!
  const first = next[0]!
  if (first === head) return next
  if (head.sending) return list
  if (!head.error) return next
  const shared = pause.isQueuePause(head.error)
  return next.map((item) => item === first ? { ...item, error: item.error ?? (shared ? head.error : pause.message) }
    : item === head && shared ? { ...item, error: undefined } : item)
}
