import { t } from '@qn/codex-client'
import { Check, Copy, Quote, TextCursor } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { copyWithFeedback } from '../clipboard'
import { Button, Dialog } from './ui'

export const QUOTE_LIMIT = 4000

export interface PassageList {
  passages: string[]
  initial: number
}

function QuoteLimitHint() {
  return <p role="status" className="mt-2 text-compact text-qn-muted">{t('引用最多 {max} 字，请缩小选区', { max: QUOTE_LIMIT })}</p>
}

export function PassagePicker({ list, onQuote, onSelect, onClose }: {
  list: PassageList; onQuote: (text: string) => void; onSelect: (text: string) => void; onClose: () => void
}) {
  const [index, setIndex] = useState(list.initial)
  const chosen = list.passages[index]!
  const active = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    active.current?.scrollIntoView?.({ block: 'nearest' })
  }, [])
  return <Dialog title={t('引用')} subtitle={t('选择一段回复，引用后可添加评论')} className="qn-text-selection" dragHandleOnly onClose={onClose}>
    <div className="qn-scroll min-h-0 overflow-y-auto overscroll-contain" onContextMenu={(event) => event.preventDefault()}>
      {list.passages.map((passage, i) => (
        <button type="button" key={i} className="qn-quote-passage" aria-pressed={index === i}
          ref={index === i ? active : undefined} onClick={() => setIndex(i)}>
          <span className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere">{passage}</span>
          {index === i && <Check size={18} className="shrink-0 text-qn-accent" aria-hidden />}
        </button>
      ))}
    </div>
    {chosen.length > QUOTE_LIMIT && <QuoteLimitHint />}
    <div className="mt-3 flex shrink-0 items-center justify-between gap-2">
      <Button variant="ghost" onClick={() => onSelect(chosen)}><TextCursor size={16} aria-hidden />{t('选择')}</Button>
      <Button variant="primary" disabled={chosen.length > QUOTE_LIMIT} onClick={() => {
        flushSync(onClose)
        onQuote(chosen)
      }}><Quote size={16} aria-hidden />{t('引用')}</Button>
    </div>
  </Dialog>
}

const words = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'word' }) : null
const characters = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null

// 只用浏览器定位文字，不设置系统选区。旧版 WebView 和 Safari 使用 Range 接口。
function offsetAt(body: HTMLElement, x: number, y: number, tap = false) {
  const caret = document.caretPositionFromPoint?.(x, y)
  const fallback = !caret ? document.caretRangeFromPoint?.(x, y) : null
  const node = caret?.offsetNode ?? fallback?.startContainer
  const offset = caret?.offset ?? fallback?.startOffset
  if (!node || offset === undefined || !body.contains(node)) return
  const range = document.createRange()
  range.selectNodeContents(body)
  range.setEnd(node, offset)
  const index = range.toString().length
  // 点在字的右半边时，浏览器返回其后的插入点。选词要从手指下的字开始。
  if (tap && node.nodeType === Node.TEXT_NODE && offset > 0) {
    range.setStart(node, offset - 1)
    const rect = range.getBoundingClientRect()
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return index - 1
  }
  return index
}

/** 选字时固定打开面板那一刻的正文，后续流式输出不会移动选区。 */
export function MessageTextSelection({ text, onClose, onQuote }: {
  text: string; onClose: () => void; onQuote?: (text: string) => void
}) {
  const body = useRef<HTMLDivElement>(null)
  const [start, setStart] = useState(0)
  const [end, setEnd] = useState(text.length)
  const selected = text.slice(start, end)
  const drag = useRef({ x: 0, y: 0 })

  function handle(first: boolean) {
    const move = (offset: number) => {
      if (first && offset >= 0 && offset < end) setStart(offset)
      if (!first && offset > start && offset <= text.length) setEnd(offset)
    }
    return <button type="button" className="qn-text-handle" data-edge={first ? 'start' : 'end'}
      aria-label={first ? t('选区起点') : t('选区终点')}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => {
        const rect = event.currentTarget.getBoundingClientRect()
        drag.current = {
          x: rect.left + rect.width / 2 - event.clientX,
          y: (first ? rect.bottom : rect.top) - event.clientY,
        }
        event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerMove={(event) => {
        if (!body.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return
        const offset = offsetAt(body.current, event.clientX + drag.current.x, event.clientY + drag.current.y)
        if (offset !== undefined) move(offset)
      }}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        const offset = first ? start : end
        const left = event.key === 'ArrowLeft'
        const length = characters?.segment(text).containing(left ? offset - 1 : offset)?.segment.length ?? 1
        move(offset + (left ? -length : length))
      }} />
  }

  return <Dialog title={t('选择')} subtitle={t('点按选词，拖动两端调整范围')} className="qn-text-selection" dragHandleOnly onClose={onClose}>
    <div className="qn-text-selection-body qn-scroll" ref={body} onContextMenu={(event) => event.preventDefault()}
      onClick={(event) => {
        const offset = offsetAt(event.currentTarget, event.clientX, event.clientY, true)
        if (offset === undefined) return
        const index = Math.min(offset, text.length - 1)
        const word = words?.segment(text).containing(index)
        const from = word?.index ?? index
        setStart(from)
        setEnd(from + (word?.segment.length ?? 1))
      }}>
      {text.slice(0, start)}<mark>{handle(true)}{selected}{handle(false)}</mark>{text.slice(end)}
    </div>
    {onQuote && selected.length > QUOTE_LIMIT && <QuoteLimitHint />}
    <div className="mt-3 flex shrink-0 items-center gap-2">
      <Button variant="ghost" className="mr-auto" onClick={() => { setStart(0); setEnd(text.length) }}>{t('全选')}</Button>
      {onQuote && <Button variant="ghost" disabled={!selected.trim() || selected.length > QUOTE_LIMIT} onClick={() => {
        flushSync(onClose)
        onQuote(selected)
      }}><Quote size={16} aria-hidden />{t('引用')}</Button>}
      <Button variant="primary" onClick={() => {
        flushSync(onClose)
        void copyWithFeedback(selected)
      }}><Copy size={16} aria-hidden />{t('复制')}</Button>
    </div>
  </Dialog>
}
