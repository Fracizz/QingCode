import type { ItemView } from './conversationState'
import { sentMessageParts } from './sentMessage'

/** 每条可定位的正文计一次。仅在引用之前找候选，排除后续回复和其他消息转载的引文。 */
export function findChatMessages(
  items: readonly ItemView[], query: string, before?: string, entries?: readonly { key: string }[],
): string[] {
  const needle = normalize(query)
  if (!needle) return []
  const end = before === undefined ? items.length : items.findIndex((item) => item.id === before)
  if (end <= 0) return []
  const visible = entries && new Set(entries.map((entry) => entry.key))
  const matches: string[] = []
  for (let index = 0; index < end; index++) {
    const item = items[index]!
    if ((item.kind !== 'user' && item.kind !== 'agent') || (visible && !visible.has(item.id))) continue
    const translated = item.kind === 'agent' ? item.replyTranslation : item.translation?.text
    const matchesText = (text: string) => {
      const prose = before !== undefined && item.kind === 'user' && text.startsWith('> ')
        ? sentMessageParts(text, []).map((part) => part.text).join('\n')
        : text
      return normalize(prose).includes(needle)
    }
    if (matchesText(item.text) || (translated && matchesText(translated)) ||
      (item.kind === 'agent' && normalize(item.text.replace(/\*\*|__|`/gu, '')).includes(needle))) {
      matches.push(item.id)
    }
  }
  return matches
}

function normalize(text: string): string {
  return text.trim().replace(/\s+/gu, ' ').toLowerCase()
}
