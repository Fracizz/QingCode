import { attachmentTextPattern, composeAttachmentText, isImagePath, loadTerminalDraft, saveTerminalDraft } from '@qn/codex-client'
import { buildAnnotatedMessage, type Annotation } from '../../lib/annotations'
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

type StoredTerminalDraft = Parameters<typeof saveTerminalDraft>[1]

export function storedTerminalDraft({ text, annotations, attachments }: TerminalChatDraft): StoredTerminalDraft {
  return {
    text: annotations?.length ? buildAnnotatedMessage(annotations, text) : text,
    files: attachments.flatMap(({ name, targetPath }) => targetPath ? [{ name, path: targetPath }] : []),
  }
}

export function restoredTerminalDraft(saved: StoredTerminalDraft | undefined): TerminalChatDraft {
  return {
    text: saved?.text ?? '',
    attachments: saved?.files.map(({ path, name }, i) => ({
      id: 'saved-' + i, name, kind: 'file', localPath: '', targetPath: path, status: 'ready',
    })) ?? [],
  }
}

const sameDraft = (a: StoredTerminalDraft, b: StoredTerminalDraft) => a.text === b.text && a.files.length === b.files.length &&
  a.files.every(({ name, path }, i) => name === b.files[i]!.name && path === b.files[i]!.path)

type OpenDraft = { read: () => TerminalChatDraft; write: (draft: TerminalChatDraft) => void }
const openDrafts = new Map<string, OpenDraft>()

/** 登记当前打开的输入框，返回注销函数。 */
export function registerTerminalDraft(scope: string, draft: OpenDraft): () => void {
  openDrafts.set(scope, draft)
  return () => {
    if (openDrafts.get(scope) === draft) openDrafts.delete(scope)
  }
}

/**
 * 切走对话后才有结论的发送据此放回或清除原稿。对话可能已重新打开，草稿也可能改过：
 * 内容仍与 from 一致才替换，打开着就改输入框，否则改存储。
 */
export function replaceTerminalDraft(scope: string, from: TerminalChatDraft, to: TerminalChatDraft): void {
  const expected = storedTerminalDraft(from)
  const open = openDrafts.get(scope)
  if (open) {
    const current = open.read()
    // 还在上传的附件不在存储格式里，数量不同即已改动。
    if (current.attachments.length === expected.files.length && sameDraft(storedTerminalDraft(current), expected)) {
      open.write(restoredTerminalDraft(storedTerminalDraft(to)))
    }
  } else if (sameDraft(loadTerminalDraft(scope) ?? { text: '', files: [] }, expected)) {
    saveTerminalDraft(scope, storedTerminalDraft(to))
  }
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
