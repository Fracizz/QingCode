import { attachmentTextPattern, composeAttachmentText, inlineAttachmentPaths, isImagePath, loadTerminalDraft, mergeDraftInput, orderReferencedImages, saveTerminalDraft, terminalSkillMessage, type TerminalChatState } from '@qn/codex-client'
import { buildAnnotatedMessage, type Annotation } from '../../lib/annotations'
import { imagePlaceholder, stripAttachmentPlaceholders, type Attachment } from '../../lib/attachments'
import { formatMention } from '../composer/mentions'
import { appendComposerSeed } from './terminalComposerModel'

export type TerminalChatAttachment = Attachment & { targetPath: string | null }

export type TerminalChatDraft = {
  text: string
  attachments: TerminalChatAttachment[]
  annotations?: Annotation[]
}

/** 终端聊天草稿的存储键：同一终端换会话或重启后不沿用旧草稿。 */
export function terminalDraftKey(targetId: string, termId: string, sessionId: string, startedAt: number): string {
  return JSON.stringify([targetId, termId, sessionId, startedAt])
}

export type StoredTerminalDraft = Parameters<typeof saveTerminalDraft>[1]

export function storedTerminalDraft({ text, annotations, attachments }: TerminalChatDraft): StoredTerminalDraft {
  return {
    text,
    files: attachments.flatMap(({ name, targetPath }) => targetPath ? [{ name, path: targetPath }] : []),
    ...(annotations?.length ? { annotations: annotations.map(({ quote, comment }) => ({ quote, comment })) } : {}),
  }
}

export function restoredTerminalDraft(saved: StoredTerminalDraft | undefined): TerminalChatDraft {
  return {
    text: saved?.text ?? '',
    attachments: saved?.files.map(({ path, name }, i) => ({
      id: 'saved-' + i, name, kind: 'file', localPath: '', targetPath: path, status: 'ready',
    })) ?? [],
    ...(saved?.annotations?.length ? { annotations: saved.annotations.map((item, i) => ({ ...item, id: 'saved-' + i })) } : {}),
  }
}

/** 把移来的正文、引用和已上传的附件接到现有草稿后面，与现有附件重名时改名并同步正文里的标签。 */
export function appendTerminalDraft(current: TerminalChatDraft, { text, files, annotations = [] }: StoredTerminalDraft, idPrefix: string): TerminalChatDraft {
  const added = restoredTerminalDraft({ text, files }).attachments.map((item, i) => ({ ...item, id: idPrefix + i }))
  const merged = mergeDraftInput({ text: '', attachments: current.attachments }, { text, attachments: added })
  return {
    ...current,
    text: appendComposerSeed(current.text, merged.text),
    attachments: merged.attachments,
    ...(annotations.length ? { annotations: [...(current.annotations ?? []), ...annotations.map((item, i) => ({ ...item, id: idPrefix + i }))] } : {}),
  }
}

const sameDraft = (a: StoredTerminalDraft, b: StoredTerminalDraft) => a.text === b.text && a.files.length === b.files.length &&
  a.files.every(({ name, path }, i) => name === b.files[i]!.name && path === b.files[i]!.path) &&
  (a.annotations?.length ?? 0) === (b.annotations?.length ?? 0) &&
  (a.annotations ?? []).every(({ quote, comment }, i) => quote === b.annotations![i]!.quote && comment === b.annotations![i]!.comment)

const matchesStored = (current: TerminalChatDraft, expected: StoredTerminalDraft) =>
  // 还在上传的附件不在存储格式里，数量不同即已改动。
  current.attachments.length === expected.files.length && sameDraft(storedTerminalDraft(current), expected)

/** 等待对话就绪后自动发送的草稿，值为填入时的内容。按草稿键保存，切走再回来仍接着等。 */
const autoSends = new Map<string, StoredTerminalDraft>()

/** 用户已选择直接发送（排队消息移到侧聊或新对话），草稿填入后由聊天面板在就绪时发出。 */
export function requestTerminalAutoSend(scope: string, draft: StoredTerminalDraft): void {
  autoSends.set(scope, draft)
}

/** 当前草稿是否仍在等待自动发送。内容已改动时改由用户确认，不再代发。 */
export function awaitsTerminalAutoSend(scope: string, current: TerminalChatDraft): boolean {
  const expected = autoSends.get(scope)
  if (!expected) return false
  if (matchesStored(current, expected)) return true
  autoSends.delete(scope)
  return false
}

/** 自动发送只尝试一次，未送达时草稿放回输入框由用户处理。 */
export function finishTerminalAutoSend(scope: string): void {
  autoSends.delete(scope)
}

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
    if (matchesStored(open.read(), expected)) open.write(restoredTerminalDraft(storedTerminalDraft(to)))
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

/** 草稿是当前终端的技能调用时，返回附件已写成路径引用、注释接在参数后面的正文。仍在上传的附件先按文件名判断。 */
export function terminalSkillBody(value: string, attachments: readonly TerminalChatAttachment[], skills: TerminalChatState['skills'],
  annotations: readonly Annotation[] = []): string | undefined {
  const body = inlineAttachmentPaths(value, attachments.map(({ name, targetPath }) => ({ name, path: targetPath ?? name })))
  return terminalSkillMessage(body, annotations, skills)
}

/** CLI 单独粘贴图片，普通文件按正文中的引用位置展开为目标机路径。技能的图片也写在正文里，保证 /技能名 位于开头。 */
export function terminalChatMessage(value: string, attachments: readonly TerminalChatAttachment[], skills?: TerminalChatState['skills'],
  annotations: readonly Annotation[] = []) {
  const pasted: { name: string; path: string }[] = []
  const files = new Map<string, string>()
  for (const { name, targetPath } of attachments) {
    if (!targetPath) return null
    if (isImagePath(targetPath)) pasted.push({ name, path: targetPath })
    else files.set(imagePlaceholder(name), formatMention(targetPath))
  }
  // CLI 把图片依次放在正文前面，并附上各自的文件路径。按引用顺序粘贴，模型直接对应，不追加附图编号。
  const skill = terminalSkillBody(value, attachments, skills, annotations)
  if (skill !== undefined) return { text: skill, images: [] }
  const images = orderReferencedImages(value, pasted)
  const pattern = attachmentTextPattern(files.keys())
  const text = pattern ? value.replace(new RegExp(pattern, 'g'), (token) => files.get(token)!) : value
  // 先展开草稿里的附件，再拼引用，避免把引文中的同名标签也展开成路径。
  return { text: buildAnnotatedMessage(annotations, composeAttachmentText(text, images, [])), images: images.map(({ path }) => path) }
}
