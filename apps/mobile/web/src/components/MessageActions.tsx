import { Copy, Ellipsis, FileCode, Pencil, Quote, Split } from 'lucide-react'
import { useState } from 'react'
import { t } from '@qn/codex-client'
import { copyWithFeedback } from '../clipboard'
import { Button, Dialog, SheetAction } from './ui'

export function MessageActions({ text, onQuote, getPlainText, onEdit, onFork, open: controlledOpen, onOpenChange, hideTrigger = false }: {
  text: string; onQuote?: (text: string) => void; getPlainText?: () => string; onEdit?: () => void; onFork?: () => void
  open?: boolean; onOpenChange?: (open: boolean) => void; hideTrigger?: boolean
}) {
  const [ownOpen, setOwnOpen] = useState(false)
  const open = controlledOpen ?? ownOpen
  const setOpen = (value: boolean) => { if (onOpenChange) onOpenChange(value); else setOwnOpen(value) }
  const hasText = Boolean(text.trim())
  if (!hasText && !onEdit) return null
  if (hideTrigger && !open) return null

  function copy(value: string) {
    setOpen(false)
    void copyWithFeedback(value)
  }

  return (
    <div className="qn-message-actions">
      {!hideTrigger && <Button variant="ghost" className="qn-icon-button qn-message-more" aria-label={t('消息操作')}
        aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}><Ellipsis size={16} aria-hidden /></Button>}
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
