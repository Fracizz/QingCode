import { Check, Copy, Ellipsis, FileCode, Pencil, Quote, Reply, Split } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { claudeModelName, replyQuote, t } from '@qn/codex-client'
import { copyWithFeedback } from '../clipboard'
import { Button, Dialog, SheetAction } from './ui'

export function MessageCopyButton({ text, label, className }: { text: string | (() => string); label: string; className: string }) {
  const [copied, setCopied] = useState(0)
  const latestCopy = useRef(0)
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(0), 1600)
    return () => window.clearTimeout(timer)
  }, [copied])

  async function copy() {
    const request = ++latestCopy.current
    const ok = await copyWithFeedback(typeof text === 'string' ? text : text())
    if (request === latestCopy.current) setCopied(ok ? request : 0)
  }

  return <Button variant="ghost" className={`qn-icon-button ${className}`} aria-label={copied ? t('已复制') : label} onClick={() => void copy()}>
    {copied ? <Check size={15} className="text-qn-ok" aria-hidden /> : <Copy size={15} aria-hidden />}
  </Button>
}

export function MessageActions({ text, model, onQuote, onReply, getPlainText, onEdit, onFork, open: controlledOpen, onOpenChange, hideTrigger = false, translationAction }: {
  text: string; model?: string; onQuote?: (text: string) => void; onReply?: (quote: string) => void; getPlainText?: () => string; onEdit?: () => void; onFork?: () => void
  open?: boolean; onOpenChange?: (open: boolean) => void; hideTrigger?: boolean
  translationAction?: ReactNode
}) {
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
        {translationAction}
        <Button variant="ghost" className={`qn-icon-button ${getPlainText ? 'qn-reply-action' : 'qn-message-more'}`} aria-label={t('消息操作')}
          aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}><Ellipsis size={16} aria-hidden /></Button>
      </>}
      {open && (
        <Dialog title={t('消息操作')} onClose={() => setOpen(false)}>
          {model && <p className="mb-2 break-words text-center text-sm text-qn-muted" dir="ltr">{t('回复模型：{model}', { model: claudeModelName(model) })}</p>}
          <div className="qn-sheet-actions">
            {hasText && <SheetAction icon={Copy} onClick={() => copy(getPlainText ? getPlainText() : text)}>{getPlainText ? t('复制纯文本') : t('复制文本')}</SheetAction>}
            {hasText && getPlainText && <SheetAction icon={FileCode} onClick={() => copy(text)}>{t('复制 Markdown 源文')}</SheetAction>}
            {hasText && onReply && <SheetAction icon={Reply} onClick={() => { flushSync(() => setOpen(false)); onReply(replyQuote(text)) }}>{t('回复')}</SheetAction>}
            {hasText && onQuote && <SheetAction icon={Quote} onClick={() => { setOpen(false); onQuote(text.slice(0, 4000)) }}>{t('引用到对话')}</SheetAction>}
            {onFork && <SheetAction icon={Split} onClick={() => { setOpen(false); onFork() }}>{t('新建对话继续')}</SheetAction>}
            {onEdit && <SheetAction icon={Pencil} onClick={() => { setOpen(false); onEdit() }}>{t('编辑并重发')}</SheetAction>}
          </div>
        </Dialog>
      )}
    </div>
  )
}
