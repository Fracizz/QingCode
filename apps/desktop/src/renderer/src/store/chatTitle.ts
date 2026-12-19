import { stripUserAttachmentNotes } from '@qn/codex-client'
import { threadKey } from '../lib/threads'
import type { ChatAddress, CodexState } from './codexState'
import { useThreadPrefs } from './threadPrefs'

export function sideChatQuestionTitle(text: string): string | undefined {
  const lines = stripUserAttachmentNotes(text).split('\n').map((line) => line.trim()).filter(Boolean)
  // 优先用自己的问题。只发送引用时，用引用首行作为标题。
  return lines.find((line) => !line.startsWith('>')) || lines[0]?.replace(/^>+\s*/, '')
}

/** 已加载的对话标题，本地重命名优先。临时侧聊不进列表，沿用侧聊自己的标题。 */
export function chatTitle(state: Pick<CodexState, 'threadLists' | 'sideChats'>, { targetId, agent, threadId }: ChatAddress): string | null {
  const local = useThreadPrefs.getState().byTarget[targetId]?.names[threadKey(agent, threadId)]
  if (local) return local
  for (const list of Object.values(state.threadLists)) {
    if (list.targetId !== targetId) continue
    const found = list.threads.find((thread) => thread.agent === agent && thread.id === threadId)
    if (found) return found.title
  }
  const side = Object.values(state.sideChats).find((item) =>
    item.targetId === targetId && item.agent === agent && item.threadId === threadId)
  return side?.title || (side && !side.forked && sideChatQuestionTitle(side.firstMessage)) || null
}
