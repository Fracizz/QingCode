import type { ItemView } from './conversationState'
import { basename, isImagePath } from './fileLocations'
import type { splitUserText } from './userText'

// i18n-ignore: 写进发给模型的正文，也用于解析历史消息
export const IMAGE_NOTE = '附图编号（按本条消息中图片的先后顺序）：'

/**
 * 没有附图编号时，按正文引用图片的先后还原文件名。
 * 引用与图片数量不一致时无法确定是哪一张，不推断。
 */
export function referencedImageNames(text: string, imageCount: number): string[] {
  const names = Array.from(text.matchAll(/\[([^\[\]\n]+)\]/g), (match) => match[1]!).filter(isImagePath)
  // 合并排队消息时，不同图片可能同名，逐个引用恰好与图片一一对应。
  if (names.length === imageCount) return names
  const unique = [...new Set(names)]
  return unique.length === imageCount ? unique : []
}

/**
 * 把图片排成正文引用的先后顺序，模型就能直接按顺序对应。
 * 只引用了一部分时保持添加顺序：`image-2.png` 这类名称本身就是按添加顺序编的，挪到前面反而误导。
 */
export function orderReferencedImages<T extends { name: string }>(text: string, images: readonly T[]): T[] {
  const placed = images.map((image) => ({
    image,
    at: Math.min(...[imagePlaceholder(image.name), attachmentReferenceText(image.name)]
      .map((token) => text.indexOf(token)).map((index) => index < 0 ? Infinity : index)),
  }))
  if (placed.some(({ at }) => at === Infinity)) return [...images]
  return placed.sort((a, b) => a.at - b.at).map(({ image }) => image)
}

/**
 * 终端聊天的图片以文件路径交给 CLI，文件名就是正文里的标签。
 * 直接引用本机原文件时可能同名，此时按引用顺序还原，仍无法确定就沿用加入草稿时的编号规则。
 */
export function terminalImageNames(text: string, paths: readonly string[]): string[] {
  const names = paths.map((path) => basename(path) || path)
  if (new Set(names).size === names.length && names.some((name) => text.includes(attachmentReferenceText(name)))) return names
  const referenced = referencedImageNames(text, names.length)
  if (referenced.length) return referenced
  const unique: string[] = []
  for (const name of names) unique.push(uniqueImageName(name, unique))
  return unique
}

/**
 * 图片随消息单独发送。每张图都被引用且顺序一致时，模型能直接对应，不追加编号，回读历史时也按引用顺序还原文件名。
 * 只有部分图片被引用、顺序不一致或夹有别的图片名时才追加编号，避免看错图。
 */
export function appendImageNote(text: string, imageNames: readonly string[]): string {
  if (imageNames.length < 2 || !imageNames.some((name) => text.includes(`[${name}]`))) return text
  const referenced = referencedImageNames(text, imageNames.length)
  if (referenced.length && referenced.every((name, index) => name === imageNames[index])) return text
  const lines = imageNames.map((name, index) => `${index + 1}. [${name}]`).join('\n')
  return `${text}\n\n${IMAGE_NOTE}\n${lines}`
}

/** 从结构化附件和旧版正文说明中恢复文件路径及显示名。 */
export function userFileReferences(
  item: Pick<Extract<ItemView, { kind: 'user' }>, 'files' | 'inputExtras'>,
  parsed: Pick<ReturnType<typeof splitUserText>, 'fileRefs'>,
): { path: string; name: string }[] {
  const files = new Map((item.files ?? []).map((path) => [path, basename(path) || path]))
  for (const entry of item.inputExtras ?? []) {
    if (entry.type === 'mention') files.set(entry.path, entry.name)
  }
  for (const { name, path } of parsed.fileRefs) files.set(path, name)
  return Array.from(files, ([path, name]) => ({ path, name }))
}

/** 内嵌图片没有保存文件名时，沿用对话缩略图的默认名。 */
export function embeddedImageName(src: string, index: number): string {
  const format = /^data:image\/([^;,]+)/.exec(src)?.[1]
  const name = index === 0 ? 'image' : `image-${index + 1}`
  return format ? `${name}.${format}` : name
}

export function attachmentReferenceText(name: string): string {
  return `[${name.replace(/[\r\n]+/g, ' ')}]`
}

const NAME_LENGTH = 20
const HEAD_LENGTH = 8
const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null

function splitFileName(name: string): [stem: string, extension: string] {
  const dot = name.lastIndexOf('.')
  return dot > 0 && /^\.[a-z\d]{1,7}$/i.test(name.slice(dot)) ? [name.slice(0, dot), name.slice(dot)] : [name, '']
}

/** 缩短可编辑的标签，预览和发送仍能通过附件取到完整名称。 */
export function imagePlaceholder(name: string): string {
  const normalized = name.replace(/[\r\n]+/g, ' ')
  const [stem, extension] = splitFileName(normalized)
  const characters = segmenter ? Array.from(segmenter.segment(stem), ({ segment }) => segment) : Array.from(stem)
  if (characters.length + extension.length <= NAME_LENGTH) return `[${normalized}]`
  const tail = NAME_LENGTH - HEAD_LENGTH - 1 - extension.length
  return `[${characters.slice(0, HEAD_LENGTH).join('')}…${characters.slice(-tail).join('')}${extension}]`
}

export function uniqueImageName(name: string, taken: Iterable<string>): string {
  // 不同全名也可能显示成同一个标签，需要按显示名去重。
  const used = new Set(Array.from(taken, imagePlaceholder))
  const base = name || 'image.png'
  const [stem, extension] = splitFileName(base)
  let candidate = base
  for (let index = 2; used.has(imagePlaceholder(candidate)); index++) candidate = `${stem}-${index}${extension}`
  return candidate
}

/** 用 text 替换 [start, end) 选区，按需要补空格。 */
export function insertAtSelection(value: string, start: number, end: number, text: string): { value: string; caret: number } {
  const left = value.slice(0, start)
  const right = value.slice(end)
  const before = left && !/\s$/.test(left) ? ' ' : ''
  const after = right && !/^\s/.test(right) ? ' ' : ''
  const inserted = `${before}${text}${after}`
  return { value: left + inserted + right, caret: left.length + inserted.length }
}

export function insertImagePlaceholders(
  value: string,
  names: readonly string[],
  selection = { start: value.length, end: value.length },
  pastedText = '',
  label: (name: string) => string = imagePlaceholder,
): { value: string; caret: number } {
  const { start, end } = selection
  // 剪贴板同时有文件和文字时，先插入文字，再接上图片名。
  const plain = pastedText.replace(/\r\n?/g, '\n')
  const nextText = plain ? value.slice(0, start) + plain + value.slice(end) : value
  const position = start + plain.length
  if (!names.length) return { value: nextText, caret: position }
  return insertAtSelection(nextText, position, plain ? position : end, names.map(label).join(' '))
}

/** 最后一个可见标签删掉时，同步移除它代表的附件。 */
export function retainDraftAttachments<T extends { name: string }>(previous: string, next: string, attachments: T[]): T[]
export function retainDraftAttachments<T extends { name: string }>(previous: string, next: string, attachments: readonly T[]): readonly T[]
export function retainDraftAttachments<T extends { name: string }>(previous: string, next: string, attachments: readonly T[]): readonly T[] {
  const remaining = attachments.filter(({ name }) => {
    const label = imagePlaceholder(name)
    return !previous.includes(label) || next.includes(label)
  })
  return remaining.length === attachments.length ? attachments : remaining
}

/** 去掉对应的占位及分隔空格，保留原有换行。 */
export function removePlaceholder(value: string, name: string): string {
  const token = imagePlaceholder(name)
  for (let index = value.indexOf(token); index >= 0; index = value.indexOf(token)) {
    let end = index + token.length
    if (value[end] === ' ') end++
    else if (value[index - 1] === ' ') index--
    value = value.slice(0, index) + value.slice(end)
  }
  return value
}

export function stripAttachmentPlaceholders(value: string, attachments: readonly { name: string }[]): string {
  for (const item of attachments) value = removePlaceholder(value, item.name)
  return value
}

/** 发送失败时合并原稿和等待期间的新输入，避免同名附件指向错误的文件。 */
export function mergeDraftInput<T extends { name: string }>(
  earlier: { text: string; attachments: readonly T[] }, later: { text: string; attachments: readonly T[] },
) {
  const labels = new Set(earlier.attachments.map(({ name }) => imagePlaceholder(name)))
  const names = [...earlier.attachments, ...later.attachments].map(({ name }) => name)
  const renamed = new Map<string, string>()
  const attachments = [...earlier.attachments]
  for (const item of later.attachments) {
    if (earlier.attachments.includes(item)) continue
    const label = imagePlaceholder(item.name)
    if (!labels.has(label)) {
      attachments.push(item)
      continue
    }
    const name = uniqueImageName(item.name, names)
    names.push(name)
    renamed.set(label, imagePlaceholder(name))
    attachments.push({ ...item, name })
  }
  const pattern = attachmentTextPattern(renamed.keys())
  const text = pattern ? later.text.replace(new RegExp(pattern.source, 'g'), (token) => renamed.get(token) ?? token) : later.text
  return { text: [earlier.text, text].filter(Boolean).join('\n\n'), attachments }
}

export function attachmentTextPattern(tokens: Iterable<string>): RegExp | null {
  const escaped = [...tokens].sort((a, b) => b.length - a.length)
    .map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return escaped.length ? new RegExp(`(${escaped.join('|')})`) : null
}

/**
 * 把附件写成正文里的 `@"目标机路径"`，用于带附件的技能：单独粘贴的图片会排在正文前面，CLI 就不再识别开头的 /技能名。
 * CLI 展开技能时会读取这些路径，包括图片。始终加引号，避免 CLI 把结尾的图片路径当成贴图。正文没有引用的附件接在末尾。
 */
export function inlineAttachmentPaths(value: string, attachments: readonly { name: string; path: string }[]): string {
  const missing: string[] = []
  for (const { name, path } of attachments) {
    const mention = `@"${path.replace(/\\/g, '/')}"`
    const label = [imagePlaceholder(name), attachmentReferenceText(name)].find((token) => value.includes(token))
    if (!label) {
      missing.push(mention)
      continue
    }
    for (let at = value.indexOf(label); at >= 0; at = value.indexOf(label, at + mention.length)) {
      // CLI 只识别前后有空白的引用。
      value = insertAtSelection(value, at, at + label.length, mention).value
    }
  }
  return missing.length ? [value.trimEnd(), ...missing].join(' ') : value
}

/** 把正文里的完整文件名换成输入框使用的短标签，是 composeAttachmentText 的逆操作。 */
export function attachmentDraftText(value: string, attachments: readonly { name: string }[]): string {
  const labels = new Map(attachments.map(({ name }) => [attachmentReferenceText(name), imagePlaceholder(name)]))
  const pattern = attachmentTextPattern(labels.keys())
  return pattern ? value.replace(new RegExp(pattern, 'g'), (token) => labels.get(token) ?? token) : value
}

/** 有正文时还原标签全名。图片顺序与引用顺序不一致时，追加编号供模型对应。 */
export function composeAttachmentText(
  value: string,
  attachments: readonly { name: string }[],
  images: readonly { name: string }[] = attachments,
): string {
  if (!stripAttachmentPlaceholders(value, attachments).trim()) return ''
  const labels = new Map(attachments.map(({ name }) => [imagePlaceholder(name), attachmentReferenceText(name)]))
  const pattern = attachmentTextPattern(labels.keys())
  const text = pattern ? value.split(pattern).map((part, index) => index % 2 ? labels.get(part) ?? part : part).join('') : value
  return appendImageNote(text, images.map(({ name }) => name.replace(/[\r\n]+/g, ' ')))
}
