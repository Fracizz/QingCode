import { attachmentTextPattern, composeAttachmentText, isImagePath } from '@qn/codex-client'
import type { Annotation } from '../../lib/annotations'
import { imagePlaceholder, stripAttachmentPlaceholders, type Attachment } from '../../lib/attachments'
import { formatMention } from '../composer/mentions'

export type TerminalChatAttachment = Attachment & { targetPath: string | null }

export type TerminalChatDraft = {
  text: string
  attachments: TerminalChatAttachment[]
  /** 聊天记录里划选的引用带 range 用于高亮；项目编辑器引用没有。 */
  annotations?: (Annotation & { range?: Range })[]
}

/** 终端聊天草稿的存储键：同一终端换会话或重启后不沿用旧草稿。 */
export function terminalDraftKey(targetId: string, termId: string, sessionId: string, startedAt: number): string {
  return JSON.stringify([targetId, termId, sessionId, startedAt])
}

/** 等待上传或发送期间可能删除后重新添加同名文件，只清理本次涉及的标签。 */
export function removeChatAttachments(current: TerminalChatDraft, removed: readonly TerminalChatAttachment[]): TerminalChatDraft {
  const ids = new Set(removed.map((item) => item.id))
  const present = current.attachments.filter((item) => ids.has(item.id))
  if (!present.length) return current
  return {
    ...current,
    text: stripAttachmentPlaceholders(current.text, present),
    attachments: current.attachments.filter((item) => !ids.has(item.id)),
  }
}

/** CLI 单独粘贴图片，普通文件按正文中的引用位置展开为目标机路径。 */
export function terminalChatMessage(value: string, attachments: readonly TerminalChatAttachment[], queued = false) {
  const images: { name: string; path: string }[] = []
  const files = new Map<string, string>()
  for (const { name, targetPath } of attachments) {
    if (!targetPath) return null
    if (isImagePath(targetPath)) images.push({ name, path: targetPath })
    else files.set(imagePlaceholder(name), formatMention(targetPath))
  }
  const pattern = attachmentTextPattern(files.keys())
  const text = pattern ? value.replace(new RegExp(pattern, 'g'), (token) => files.get(token)!) : value
  return { text: composeAttachmentText(text, images, queued ? [] : images), images: images.map(({ path }) => path) }
}
