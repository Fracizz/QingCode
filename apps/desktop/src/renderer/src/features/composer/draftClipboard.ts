import { attachmentTextPattern, imagePlaceholder } from '@qn/codex-client'
import type { Attachment } from '../../lib/attachments'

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

export function readDraftClipboard(clipboard: DataTransfer) {
  return latest && clipboard.getData(format) === latest.id ? latest : undefined
}
