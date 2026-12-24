import { attachmentDraftText, attachmentTextPattern, imagePlaceholder, uniqueImageName } from '@qn/codex-client'
import type { Attachment } from '../../lib/attachments'
import { copyText } from '../../lib/clipboard'

export type DraftClipboardAttachment = { name: string; file: File; ready?: Attachment }

const format = 'application/x-qingcode-draft'
// 原始附件只保留在当前窗口内。系统剪贴板里的纯文本也能粘贴到其他应用。
let latest: { id: string; targetId: string; text: string; attachments: DraftClipboardAttachment[] } | undefined

export function writeDraftClipboard(
  clipboard: DataTransfer, targetId: string, value: string, start: number, end: number,
  attachments: DraftClipboardAttachment[],
): { start: number; end: number } | null {
  if (start === end) return null
  const byToken = new Map(attachments.map((attachment) => [imagePlaceholder(attachment.name), attachment]))
  const pattern = attachmentTextPattern(byToken.keys())
  if (!pattern) return null
  const selected = new Set<DraftClipboardAttachment>()
  for (const { 0: token, index } of value.matchAll(new RegExp(pattern, 'g'))) {
    const tokenEnd = index + token.length
    if (index >= end || tokenEnd <= start) continue
    const attachment = byToken.get(token)
    if (!attachment) continue
    selected.add(attachment)
    // 标签视为一个整体，允许从标签中间开始或结束选区。
    start = Math.min(start, index)
    end = Math.max(end, tokenEnd)
  }
  if (!selected.size) return null
  const text = value.slice(start, end)
  const id = crypto.randomUUID()
  clipboard.setData('text/plain', text)
  clipboard.setData(format, id)
  latest = { id, targetId, text, attachments: [...selected] }
  return { start, end }
}

/** 复制已发送的消息：系统剪贴板只有纯文本，内嵌图片留在当前窗口，粘贴到输入框时一并恢复。 */
export async function copySentMessage(targetId: string, text: string, images: readonly { name: string; src: string }[]): Promise<boolean> {
  const taken: string[] = []
  const attachments = images.flatMap(({ name, src }): DraftClipboardAttachment[] => {
    const file = imageFile(src, name)
    if (!file) return []
    const unique = uniqueImageName(name, taken)
    taken.push(unique)
    return [{ name: unique, file }]
  })
  if (!attachments.length) return copyText(text)
  const labels = attachments.map(({ name }) => imagePlaceholder(name)).join(' ')
  const value = text.trim() ? attachmentDraftText(text, attachments) : labels
  const onCopy = (event: ClipboardEvent) => {
    if (!event.clipboardData) return
    event.preventDefault()
    // 捕获阶段写入，避免其他复制处理改写内容。
    event.stopImmediatePropagation()
    const id = crypto.randomUUID()
    event.clipboardData.setData('text/plain', value)
    event.clipboardData.setData(format, id)
    latest = { id, targetId, text: value, attachments }
    written = true
  }
  let written = false
  const focused = document.activeElement
  const area = document.createElement('textarea')
  area.value = value
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.append(area)
  document.addEventListener('copy', onCopy, true)
  try {
    // 异步剪贴板接口写不了自定义格式，改由 copy 事件写入。
    area.select()
    document.execCommand('copy')
  } catch {
    // 改用纯文本复制。
  } finally {
    document.removeEventListener('copy', onCopy, true)
    area.remove()
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true })
  }
  return written || copyText(value)
}

export function imageFile(src: string, name: string): File | null {
  const match = /^data:(image\/[^;,]+);base64,(.+)$/s.exec(src)
  if (!match) return null
  try {
    return new File([Uint8Array.from(atob(match[2]!), (char) => char.charCodeAt(0))], name, { type: match[1]! })
  } catch {
    return null
  }
}

export function readDraftClipboard(clipboard: DataTransfer) {
  return latest && clipboard.getData(format) === latest.id ? latest : undefined
}
