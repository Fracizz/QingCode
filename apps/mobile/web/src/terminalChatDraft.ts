import { attachmentDraftText, formatMention, insertImagePlaceholders, uniqueImageName, type TerminalQueueItem } from '@qn/codex-client'
import { MAX_IMAGES } from './composerLogic'
import { basename } from './fileLinks'
import type { Annotation } from './state'

/** name 对应正文里的 `[文件名]` 标签，同一份草稿内不重复。 */
export type TerminalChatImage = { path: string; name: string; preview?: string }
export type TerminalChatDraft = { text: string; annotations?: Annotation[]; images: TerminalChatImage[] }

/** 上传完成后写入草稿：文件用路径引用，图片与普通对话一样在光标处插入文件名标签。 */
export function addTerminalUploads(
  draft: TerminalChatDraft, files: readonly string[], uploaded: readonly Omit<TerminalChatImage, 'name'>[],
  selection?: { value: string; start: number; end: number },
): { draft: TerminalChatDraft; caret: number } {
  // 文件引用可以作为首行，避免 POSIX 绝对路径被当成斜杠命令。
  const text = [draft.text, ...files.map(formatMention)].filter(Boolean).join('\n')
  const taken = new Set(draft.images.map(({ name }) => name))
  for (const [, name] of text.matchAll(/\[([^\]\n]+)\]/g)) if (name) taken.add(name)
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

/** 排队消息转入新对话时恢复为可编辑的草稿。 */
export function queuedTerminalDraft({ text, images }: TerminalQueueItem): TerminalChatDraft {
  const named = images.map((path) => ({ path, name: basename(path) }))
  return { text: attachmentDraftText(text, named), images: named }
}
