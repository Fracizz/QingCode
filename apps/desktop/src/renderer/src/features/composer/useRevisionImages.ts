import { attachmentReferenceText, attachmentTextPattern, imagePlaceholder, insertImagePlaceholders } from '@qn/codex-client'
import { useRef, type ClipboardEvent } from 'react'
import { readDraftClipboard } from './draftClipboard'
import type { AddedImages, useMessageRevision } from './useMessageRevision'

/** 编辑已发送的消息时粘贴图片，标签插入光标处。read 未提供时不接管粘贴。 */
export function useRevisionImages({ addImages, names, read }: {
  addImages: ReturnType<typeof useMessageRevision>['addImages']
  /** 原消息各张图片的名称，新图片避开重名。 */
  names: readonly string[]
  read?: (files: File[]) => Promise<AddedImages>
}) {
  const area = useRef<HTMLTextAreaElement>(null)
  const caret = useRef<number | null>(null)
  const selectionIn = (body: string) => area.current
    ? { start: area.current.selectionStart, end: area.current.selectionEnd } : { start: body.length, end: body.length }

  const addFiles = (files: File[], text = '') => {
    if (!read) return
    void addImages(read(files), names, (body, added) => {
      const next = insertImagePlaceholders(body, added, selectionIn(body), text, attachmentReferenceText)
      caret.current = next.caret
      return next.value
    })
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!read) return
    const copied = readDraftClipboard(event.clipboardData)
    if (copied) {
      // 从 QingCode 复制的图文只有标签在系统剪贴板里，原图从当前窗口取回。
      event.preventDefault()
      const sources = copied.attachments.map(({ name, file }) => new File([file], name, { type: file.type }))
      const complete = read(sources).then((result) => result.images.length === sources.length ? result : { ...result, images: [] })
      void addImages(complete, names, (body, added) => {
        if (added.length !== sources.length) return body
        const labels = new Map(sources.map(({ name }, index) => [imagePlaceholder(name), attachmentReferenceText(added[index]!)]))
        const text = copied.text.replace(new RegExp(attachmentTextPattern(labels.keys())!, 'g'), (token) => labels.get(token) ?? token)
        const { start, end } = selectionIn(body)
        caret.current = start + text.length
        return body.slice(0, start) + text + body.slice(end)
      })
      return
    }
    const files = [...event.clipboardData.files]
    if (!files.length) return
    event.preventDefault()
    addFiles(files, event.clipboardData.getData('text/plain'))
  }

  return { addFiles, editor: { area, caret, onPaste } }
}
