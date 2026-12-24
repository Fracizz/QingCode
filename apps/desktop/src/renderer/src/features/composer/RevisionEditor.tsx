import { attachmentReferenceText, attachmentTextPattern, imagePlaceholder, splitComposerTokens } from '@qn/codex-client'
import { ImageIcon } from 'lucide-react'
import { useLayoutEffect, useMemo, useRef, useState, type ClipboardEventHandler, type KeyboardEventHandler, type RefObject } from 'react'
import { useAtomicComposer } from './atomicComposer'

export type RevisionImage = { name: string; label: string; open?: () => void }

export function RevisionEditor({ value, skills, images, label, className, disabled, autoFocus, paste, onChange, onKeyDownCapture }: {
  value: string
  skills: readonly { name: string }[]
  /** 正文里的 `[文件名]` 显示为图片标签，保存的仍是原文。 */
  images?: readonly RevisionImage[]
  label: string
  className: string
  disabled: boolean
  autoFocus?: boolean
  /** 粘贴图片。caret 为插入标签后的光标位置，正文更新后生效一次。 */
  paste?: { area: RefObject<HTMLTextAreaElement | null>; caret: RefObject<number | null>; onPaste?: ClipboardEventHandler<HTMLTextAreaElement> }
  onChange: (value: string) => void
  onKeyDownCapture?: KeyboardEventHandler<HTMLDivElement>
}) {
  const localArea = useRef<HTMLTextAreaElement>(null)
  const area = paste?.area ?? localArea
  const source = useRef<HTMLDivElement>(null)
  const [composing, setComposing] = useState(false)
  const host = useAtomicComposer(area, source)
  const imageTokens = useMemo(() => new Map(images?.map((image) => [attachmentReferenceText(image.name), image])), [images])
  const parts = splitComposerTokens(value, attachmentTextPattern(imageTokens.keys()), skills, true)
  useLayoutEffect(() => {
    if (autoFocus) area.current?.focus({ preventScroll: true })
  }, [autoFocus])
  useLayoutEffect(() => {
    const caret = paste?.caret.current ?? null
    if (!paste || caret === null) return
    paste.caret.current = null
    area.current?.setSelectionRange(caret, caret)
  }, [value])
  return (
    <div className={`qn-composer-editor qn-revision-editor ${className}`} data-composing={composing || undefined}
      onKeyDownCapture={onKeyDownCapture} onMouseUp={(event) => event.stopPropagation()}>
      <div ref={host} className="qn-atomic-host" />
      <textarea ref={area} aria-label={label} disabled={disabled} value={value} rows={4}
        className="qn-scroll block w-full resize-y overflow-x-hidden wrap-anywhere bg-transparent font-[inherit] outline-none"
        wrap="soft" spellCheck={false} onChange={(event) => onChange(event.target.value)} onPaste={paste?.onPaste}
        onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)} />
      <div ref={source} hidden>
        {parts.map(({ text, kind }, index) => {
          const image = kind === 'attachment' ? imageTokens.get(text) : undefined
          if (image) return (
            <span key={index} className="qn-composer-image-reference" data-inline-code={text} onClick={image.open}
              {...(image.open ? { role: 'button', tabIndex: 0, 'aria-haspopup': 'dialog' as const, 'aria-label': image.label } : {})}>
              {text}<i data-label={imagePlaceholder(image.name).slice(1, -1)}><ImageIcon className="qn-reference-icon" aria-hidden /></i>
            </span>
          )
          return <span key={index} className={kind === 'skill' ? 'qn-composer-skill-reference' : undefined}
            data-inline-code={kind === 'skill' ? text : undefined}>{text}</span>
        })}
      </div>
    </div>
  )
}
