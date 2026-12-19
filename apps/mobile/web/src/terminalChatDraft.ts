import { attachmentDraftText, formatMention, insertImagePlaceholders, safeUploadName, terminalImageNames, uniqueImageName, type TerminalQueueItem } from '@qn/codex-client'
import { MAX_IMAGES } from './composerLogic'
import { basename } from './fileLinks'
import type { Annotation } from './state'

/** name 对应正文里的 `[文件名]` 标签，同一份草稿内不重复。 */
export type TerminalChatImage = { path: string; name: string; preview?: string }
export type TerminalChatDraft = { text: string; annotations?: Annotation[]; images: TerminalChatImage[] }

function takenNames(text: string, images: readonly TerminalChatImage[]): Set<string> {
  const taken = new Set(images.map(({ name }) => name))
  for (const [, name] of text.matchAll(/\[([^\]\n]+)\]/g)) if (name) taken.add(name)
  return taken
}

/** 给同一次上传的图片取名。文件按正文里的标签保存，模型才能从路径认出是哪张图。 */
export function terminalUploadNames(draft: TerminalChatDraft | undefined): (name: string) => string {
  const taken = takenNames(draft?.text ?? '', draft?.images ?? [])
  return (original) => {
    const name = uniqueImageName(safeUploadName(original), taken)
    taken.add(name)
    return name
  }
}

/** 上传完成后写入草稿：文件用路径引用，图片与普通对话一样在光标处插入文件名标签。 */
export function addTerminalUploads(
  draft: TerminalChatDraft, files: readonly string[], uploaded: readonly Omit<TerminalChatImage, 'name'>[],
  selection?: { value: string; start: number; end: number },
): { draft: TerminalChatDraft; caret: number } {
  // 文件引用可以作为首行，避免 POSIX 绝对路径被当成斜杠命令。
  const text = [draft.text, ...files.map(formatMention)].filter(Boolean).join('\n')
  const taken = takenNames(text, draft.images)
  const added = uploaded.map((image) => {
    const name = uniqueImageName(basename(image.path), taken)
    taken.add(name)
    return { ...image, name }
  })
  const inserted = insertImagePlaceholders(text, added.map(({ name }) => name), selection?.value === text ? selection : undefined)
  return {
    caret: inserted.caret,
    draft: {
      ...draft, text: inserted.value,
      // 只在内存中保留最近一组缩略图。恢复草稿时只用文件名，不从目标路径读取图片。
      images: [...draft.images, ...added].map((item, index, all) =>
        index < all.length - MAX_IMAGES ? { path: item.path, name: item.name } : item),
    },
  }
}

/** 队列只存路径，据此还原图片名和正文里的短标签。 */
export function queuedTerminalImages({ text, images }: TerminalQueueItem): TerminalChatDraft {
  const names = terminalImageNames(text, images)
  const named = images.map((path, index) => ({ path, name: names[index]! }))
  return { text: attachmentDraftText(text, named), images: named }
}

/** 等待新对话就绪后自动发送的草稿。编辑会产生新的草稿对象，自然改由用户确认。 */
const autoSendDrafts = new WeakSet<TerminalChatDraft>()

/** 排队消息转入新对话时恢复为可编辑的草稿，就绪后自动发送。 */
export function queuedTerminalDraft(item: TerminalQueueItem): TerminalChatDraft {
  const draft = queuedTerminalImages(item)
  autoSendDrafts.add(draft)
  return draft
}

/** 领取一次自动发送。未送达时同一份草稿会放回输入框，不能再次代发。 */
export function takeTerminalAutoSend(draft: TerminalChatDraft): boolean {
  return autoSendDrafts.delete(draft)
}
