import { useReadAloud } from '../../../../desktop/src/renderer/src/features/composer/useVoice'
import { toast } from '../toast'
import { Check, Copy, Ellipsis, FileCode, Pencil, Quote, Split, Square, Volume2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { t } from '@qn/codex-client'
import { copyWithFeedback } from '../clipboard'
import { Button, Dialog, SheetAction } from './ui'

export function MessageCopyButton({ text, label, className }: { text: string; label: string; className: string }) {
  const [copied, setCopied] = useState(0)
  const latestCopy = useRef(0)
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(0), 1600)
    return () => window.clearTimeout(timer)
  }, [copied])

  async function copy() {
    const request = ++latestCopy.current
    const ok = await copyWithFeedback(text)
    if (request === latestCopy.current) setCopied(ok ? request : 0)
  }

  return <Button variant="ghost" className={`qn-icon-button ${className}`} aria-label={copied ? t('已复制') : label} onClick={() => void copy()}>
    {copied ? <Check size={15} className="text-qn-ok" aria-hidden /> : <Copy size={15} aria-hidden />}
  </Button>
}

export function MessageActions({ text, onQuote, getPlainText, onEdit, onFork, open: controlledOpen, onOpenChange, hideTrigger = false }: {
  text: string; onQuote?: (text: string) => void; getPlainText?: () => string; onEdit?: () => void; onFork?: () => void
  open?: boolean; onOpenChange?: (open: boolean) => void; hideTrigger?: boolean
}) {
  const speech = useReadAloud(text)
  useEffect(() => { if (speech?.error) toast(speech.error, { tone: 'error' }) }, [speech?.error])
  const [ownOpen, setOwnOpen] = useState(false)
  const open = controlledOpen ?? ownOpen
  const setOpen = (value: boolean) => { if (onOpenChange) onOpenChange(value); else setOwnOpen(value) }
  const hasText = Boolean(text.trim())
  if (!hasText && !onEdit) return null
  if (hideTrigger && !open) return null

  function copy(value: string) {
    // 局域网 HTTP 网页上的复制回退需要先关掉原生弹层，才能选中临时文本框。
    flushSync(() => setOpen(false))
    void copyWithFeedback(value)
  }

  return (
    <div className="qn-message-actions" data-reply={getPlainText ? true : undefined}>
      {!hideTrigger && <>
        {hasText && getPlainText && <MessageCopyButton text={text} label={t('复制 Markdown 源文')} className="qn-reply-action" />}
        {hasText && getPlainText && speech && <Button variant="ghost" className="qn-icon-button qn-reply-action"
          aria-label={speech.reading ? t('停止朗读') : t('朗读回复')} onClick={() => speech.toggle(getPlainText())}>
          {speech.reading ? <Square size={13} fill="currentColor" /> : <Volume2 size={16} />}
        </Button>}
        <Button variant="ghost" className={`qn-icon-button ${getPlainText ? 'qn-reply-action' : 'qn-message-more'}`} aria-label={t('消息操作')}
          aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}><Ellipsis size={16} aria-hidden /></Button>
      </>}
      {open && (
        <Dialog title={t('消息操作')} onClose={() => setOpen(false)}>
          <div className="qn-sheet-actions">
            {hasText && <SheetAction icon={Copy} onClick={() => copy(getPlainText ? getPlainText() : text)}>{getPlainText ? t('复制纯文本') : t('复制文本')}</SheetAction>}
            {hasText && getPlainText && <SheetAction icon={FileCode} onClick={() => copy(text)}>{t('复制 Markdown 源文')}</SheetAction>}
            {hasText && onQuote && <SheetAction icon={Quote} onClick={() => { setOpen(false); onQuote(text.slice(0, 4000)) }}>{t('引用到对话')}</SheetAction>}
            {onFork && <SheetAction icon={Split} onClick={() => { setOpen(false); onFork() }}>{t('新建对话继续')}</SheetAction>}
            {onEdit && <SheetAction icon={Pencil} onClick={() => { setOpen(false); onEdit() }}>{t('编辑并重发')}</SheetAction>}
          </div>
        </Dialog>
      )}
    </div>
  )
}
