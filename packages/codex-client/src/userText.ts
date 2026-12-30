import { withoutAgentToolGuide, withoutProjectToolGuide } from '../../protocol/src/projectBridge'
import type { UserInput } from './codex-types'
import { arrayOf, asRecord, scalarText } from './conversationPayload'
import type { ItemView } from './conversationState'
import { appendImageNote, attachmentDraftText, composeAttachmentText, embeddedImageName, IMAGE_NOTE, imagePlaceholder, referencedImageNames, terminalImageNames } from './attachmentText'
import { basename } from './fileLocations'
import { hasSkillToken, takeSkillTokens } from './skillTokens'

// i18n-ignore: 写进发给模型的正文，也用于解析历史消息
const ATTACHMENT_NOTE = '附件文件（请按需读取）：'
const SKILL_PREFIX = /^\/([\p{L}\p{N}_.:-]+)(?:\s+|$)/u
const IMAGE_LINE = /^(\d+)\. \[(.+)\]$/
type FileRef = { name: string; path: string }

export function visibleUserMessageText(content: unknown): string {
  const text = arrayOf(content).map(part => scalarText(asRecord(part)?.text)).filter(Boolean).join('\n')
  return withoutAgentToolGuide(withoutProjectToolGuide(text))
}

const hasSentSkillToken = (text: string, name: string) => hasSkillToken(text, name) || hasSkillToken(text, name, '$')

/** 原文已有标记时保留位置，只有缺少位置的技能才补在开头。 */
export function formatSkillText(text: string, skills: readonly string[]): string {
  const missing = [...new Set(skills)].filter((name) => name && !hasSentSkillToken(text, name))
  return [...missing.map((name) => `/${name}`), text].filter(Boolean).join(' ')
}

export function queuedMessageBody(text: string, input: readonly UserInput[]): string {
  const hasAttachments = input.some(({ type }) => type === 'image' || type === 'localImage' || type === 'mention')
  return hasAttachments ? splitNotes(text).body : text
}

export function formatQueuedMessageText(text: string, input: readonly UserInput[], { trim = true } = {}): string {
  const body = queuedMessageBody(text, input)
  return formatSkillText(trim ? body.trim() : body, input.flatMap((item) => item.type === 'skill' ? [item.name] : []))
}

export type QueuedMessageSkill = Pick<Extract<UserInput, { type: 'skill' }>, 'name' | 'path'>
type QueuedImage = { index: number; name: string; dataUrl?: string }
export type QueuedMessageImage = QueuedImage & { dataUrl: string }

const imageCount = (input: readonly UserInput[]) => input.filter(({ type }) => type === 'image' || type === 'localImage').length

function queuedImages(input: readonly UserInput[], names: readonly string[]): QueuedImage[] {
  let position = 0
  return input.flatMap((item, index) => {
    if (item.type !== 'image' && item.type !== 'localImage') return []
    const url = item.type === 'image' && 'url' in item ? item.url : ''
    const name = names[position] ?? (item.type === 'image' ? embeddedImageName(url, position) : basename(item.path))
    position++
    return [{ index, name, dataUrl: url.startsWith('data:image/') ? url : undefined }]
  })
}

export function queuedMessageDraft(text: string, input: readonly UserInput[]) {
  const images = queuedImages(input, splitNotes(text, imageCount(input)).images).filter((image): image is QueuedMessageImage => !!image.dataUrl)
  const body = formatQueuedMessageText(text, input, { trim: false })
  if (!body.trim() && images.length) return { text: images.map(({ name }) => imagePlaceholder(name)).join(' '), images }
  return { text: attachmentDraftText(body, images), images }
}

export type AddedQueueAttachment = { name: string; dataUrl: string } | FileRef

/** 资源类 mention 不是文件，原样保留。 */
export function queuedMessageFiles(input: readonly UserInput[]) {
  return input.flatMap((item, index) => item.type === 'mention' && !/^[a-z][a-z0-9+.-]*:\/\//i.test(item.path)
    ? [{ index, name: item.name, path: item.path }] : [])
}

export function editQueuedMessage(original: string, draft: string, input: readonly UserInput[],
  availableSkills: readonly QueuedMessageSkill[] = [], removedAttachments?: readonly number[], added: readonly AddedQueueAttachment[] = []) {
  const selected = input.filter((item) => item.type === 'skill')
  // 队列里已有的路径优先，即使技能表还没加载，也能保留用户原先选中的技能。
  const { skills } = takeSkillTokens(draft, [...selected, ...availableSkills])
  let body = draft
  let notes = original.slice(queuedMessageBody(original, input).length).trim()
  const removed = new Set<number>()
  if (removedAttachments || added.length) {
    const originalNotes = splitNotes(original, imageCount(input))
    const images = queuedImages(input, originalNotes.images)
    const editable = [...images.filter((image) => image.dataUrl), ...queuedMessageFiles(input)]
    for (const { index } of editable) {
      if (removedAttachments?.includes(index)) removed.add(index)
    }
    if (editable.length || added.length) {
      const labels = [...editable.filter(({ index }) => !removed.has(index)), ...added]
      const remaining = [...images.filter(({ index }) => !removed.has(index)), ...added.filter((item) => 'dataUrl' in item)]
      body = composeAttachmentText(draft, labels, remaining)
      notes = originalNotes.fileNote
    }
  }
  return {
    text: body.trim() ? (notes ? `${body.trimEnd()}\n\n${notes}` : body) : '',
    input: [...skills.map(({ name, path }): UserInput => ({ type: 'skill', name, path })),
      ...input.filter((item, index) => item.type !== 'skill' && !removed.has(index)),
      ...added.map((item): UserInput => 'dataUrl' in item
        ? { type: 'image', url: item.dataUrl } : { type: 'mention', name: item.name, path: item.path })],
  }
}

/** 正文末尾的说明段（附件 / 附图）：标题之后每行都要符合格式，否则视为用户原文。 */
function trailingNote<T>(body: string, title: string, parse: (line: string) => T | undefined): { body: string; items: T[] } | null {
  const index = body.lastIndexOf(title)
  if (index < 0) return null
  const lines = body.slice(index + title.length).split('\n').filter((line) => line.trim())
  const items = lines.map((line) => parse(line.trim()))
  if (items.length === 0 || items.some((item) => item === undefined)) return null
  return { body: body.slice(0, index).replace(/\s+$/, ''), items: items as T[] }
}

/** 终端聊天不用附图编号，重发旧消息时去掉。 */
export function stripImageNote(text: string): string {
  return trailingNote(text, IMAGE_NOTE, (line) => IMAGE_LINE.exec(line)?.[2])?.body ?? text
}

/**
 * imageCount：消息实际附带的图片数，没有附图编号时据此从正文的引用顺序还原文件名。
 * imageNames：终端记录里图片文件的实际名称，有附图编号的旧消息以编号为准。
 */
function splitNotes(text: string, imageCount = 0, imageNames?: readonly string[]): { body: string; fileRefs: FileRef[]; images: string[]; fileNote: string } {
  let body = text
  // 附件说明由桥接或 adaptTurnInput 追加在最后，附图说明在它之前。
  const files = trailingNote(body, ATTACHMENT_NOTE, (line) => {
    // 路径以根目录开头时优先识别它，避免把文件名中的冒号当成分隔符。
    const match = /^- (.*?): ((?:[A-Za-z]:)?[\\/].*)$/.exec(line) ?? /^- (.*?): (.+)$/.exec(line)
    return match ? { name: match[1]!, path: match[2]! } : undefined
  })
  if (files) body = files.body
  const images = trailingNote(body, IMAGE_NOTE, (line) => IMAGE_LINE.exec(line)?.[2])
  if (images) body = images.body
  return {
    body, fileRefs: files?.items ?? [], images: images?.items ?? (imageNames?.length ? terminalImageNames(body, imageNames) : imageCount ? referencedImageNames(body, imageCount) : []),
    fileNote: files ? text.slice(files.body.length).trim() : '',
  }
}

/** 摘要只展示用户输入，保留正文原有的附件引用和技能命令。 */
export function stripUserAttachmentNotes(text: string): string {
  return splitNotes(text).body
}

/** 桥接历史把附件、附图编号和技能写入正文，先拆开才能只编辑用户输入。 */
export function splitUserText(text: string, structuredSkills: readonly string[] = [], imageCount = 0, imageNames?: readonly string[]) {
  const notes = splitNotes(text, imageCount, imageNames)
  const attachments = { files: notes.fileRefs.map(({ path }) => path), fileRefs: notes.fileRefs, images: notes.images }
  if (structuredSkills.length) return { text: notes.body, skills: [...structuredSkills], ...attachments }
  let body = notes.body
  const skills: string[] = []
  for (;;) {
    const match = SKILL_PREFIX.exec(body)
    // Claude / pi 的命令前缀之后才是正文。再次出现同一个技能时，从正文自身的标记开始保留。
    if (!match || skills.includes(match[1]!)) break
    skills.push(match[1]!)
    body = body.slice(match[0].length)
  }
  return { text: body, skills, ...attachments }
}

export function userMessageDraft({ text, skills }: { text: string; skills: readonly string[] }): string {
  return formatSkillText(text, skills).replace(/\r\n?/g, '\n')
}

/** 原消息各张附图的显示名。记录里没有文件名时，沿用缩略图的默认名。 */
export function userImageNames(item: Pick<Extract<ItemView, { kind: 'user' }>, 'text' | 'images' | 'imageNames'>): string[] {
  const names = splitNotes(item.text, item.images?.length, item.imageNames).images
  return (item.images ?? []).map((src, index) => names[index] ?? (src.startsWith('data:image/') ? embeddedImageName(src, index) : basename(src)))
}

/** removedImages：已移除附图在原消息图片中的序号。addedImages：编辑时新加的图片，排在原图之后。 */
export function editUserMessage(item: Extract<ItemView, { kind: 'user' }>, draft: string, removedImages: readonly number[] = [],
  addedImages: readonly { name: string; dataUrl: string }[] = []) {
  const parsed = splitUserText(item.text, item.skills)
  let position = 0
  const attachments = (item.inputExtras ?? []).filter(({ type }) =>
    (type !== 'image' && type !== 'localImage') || !removedImages.includes(position++))
  if (!removedImages.length && !addedImages.length && draft === userMessageDraft(parsed)) return { text: item.text, attachments }
  // 桥接历史可能有一个未显示的命令前缀，只有正文仍引用该技能时才恢复它。
  const prefix = item.skills?.length ? [] : parsed.skills
    .filter((name) => hasSkillToken(parsed.text, name) && hasSkillToken(draft, name))
    .map((name) => `/${name}`)
  const body = [...prefix, draft].filter(Boolean).join(' ')
  const notes = splitNotes(item.text)
  const keptAttachments = attachments.filter((entry) => entry.type !== 'skill' || hasSentSkillToken(draft, entry.name))
  if (addedImages.length) {
    const names = [...userImageNames(item).filter((_, index) => !removedImages.includes(index)), ...addedImages.map(({ name }) => name)]
    return {
      text: [appendImageNote(body, names), notes.fileNote].filter(Boolean).join('\n\n').trim(),
      attachments: [...keptAttachments, ...addedImages.map(({ dataUrl }): UserInput => ({ type: 'image', url: dataUrl }))],
    }
  }
  if (removedImages.length) {
    // 剩余图片重新编号，文件说明保持原样。
    const names = splitNotes(item.text, item.images?.length, item.imageNames).images.filter((_, index) => !removedImages.includes(index))
    return { text: [appendImageNote(body, names), notes.fileNote].filter(Boolean).join('\n\n').trim(), attachments: keptAttachments }
  }
  const suffix = item.text.slice(notes.body.length).trim()
  return {
    text: suffix ? `${body}\n\n${suffix}`.trim() : body,
    attachments: keptAttachments,
  }
}
