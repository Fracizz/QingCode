import { isTerminalLiveText, terminalSkillInvocation } from '../../protocol/src/terminalChat'
import type { TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'

export type TerminalHistory = {
  editable: ReadonlySet<string>
  interruptedUserId?: string
  hasUser: boolean
}

/** 从原始历史判断可用操作，避免把回答卡、图片数量提示或截短的正文重发给 CLI。 */
export function terminalHistory(entries: readonly TerminalTranscriptEntry[]): TerminalHistory {
  const editable = new Set<string>()
  let lastUser: string | undefined
  let interruptedUserId: string | undefined
  for (const entry of entries) {
    if (entry.kind === 'user') {
      if (entry.steering) continue
      lastUser = entry.id
      interruptedUserId = undefined
      // 与主聊一致：技能调用也能改了重发。正文能否原样交回 CLI 看形状，具体技能是否存在由发送时核对。
      if (!entry.imageCount && !entry.images?.length && !entry.bodyDigest &&
        (isTerminalLiveText(entry.text, true) || !!terminalSkillInvocation(entry.text))) {
        editable.add(entry.id)
      }
    } else if (entry.kind === 'interruption') {
      interruptedUserId = lastUser
    } else if (entry.kind === 'assistant' || entry.kind === 'compaction') {
      interruptedUserId = undefined
    }
  }
  return { editable, interruptedUserId, hasUser: !!lastUser }
}
