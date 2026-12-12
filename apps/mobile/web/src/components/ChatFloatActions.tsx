import { t } from '@qn/codex-client'
import { ArrowDown } from 'lucide-react'
import { useLayoutEffect, useState, type RefObject } from 'react'
import { Button } from './ui'

/** 主聊和终端聊天共用选区和阅读操作。切换会话时由调用方通过 key 清掉旧选区。 */
export function ChatFloatActions({ scrollRef, awayFromBottom, jumpToLatest, onQuote }: {
  scrollRef: RefObject<HTMLDivElement | null>
  awayFromBottom: boolean
  jumpToLatest: () => void
  onQuote: (text: string) => void
}) {
  const [selection, setSelection] = useState('')
  useLayoutEffect(() => {
    const capture = () => {
      const range = window.getSelection()
      const transcript = scrollRef.current
      const text = range && transcript?.contains(range.anchorNode) && transcript.contains(range.focusNode)
        ? range.toString().trim().slice(0, 4000) : ''
      setSelection(text)
    }
    document.addEventListener('selectionchange', capture)
    return () => document.removeEventListener('selectionchange', capture)
  }, [scrollRef])

  if (!selection && !awayFromBottom) return null
  return (
    <div className="qn-chat-float-actions">
      {selection && (
        <Button className="qn-quote-selection"
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => { onQuote(selection); window.getSelection()?.removeAllRanges(); setSelection('') }}>
          {t('引用选中文字')}
        </Button>
      )}
      {awayFromBottom && (
        <Button variant="ghost" className="qn-jump-latest" aria-label={t('回到最新消息')} onClick={jumpToLatest}>
          <ArrowDown size={18} strokeWidth={1.9} aria-hidden />
        </Button>
      )}
    </div>
  )
}
