import { attachmentDraftText, basename, removePlaceholder, t } from '@qn/codex-client'
import { MoreHorizontal, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import type { TerminalQueueControls } from '../../../../desktop/src/renderer/src/features/terminal/TerminalQueue'
import { Composer } from './Composer'
import { Button, Dialog, Note, SheetAction } from './ui'

const noop = () => {}
const removeAttachmentLabel = (text: string, name: string) => removePlaceholder(attachmentDraftText(text, [{ name }]), name)

export function ChatQueueMore({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  return <Button variant="ghost" className="qn-icon-button" aria-label={t('更多操作')} aria-haspopup="dialog"
    onClick={onClick} disabled={disabled}><MoreHorizontal size={17} aria-hidden /></Button>
}

export function ChatQueueActionSheet({ preview, onClose, children }: {
  preview: string
  onClose: () => void
  children: ReactNode
}) {
  return <Dialog title={t('排队消息')} onClose={onClose}>
    <blockquote className="qn-sheet-quote">{preview}</blockquote>
    {children}
  </Dialog>
}

export function ChatQueueRemove({ index, disabled, reason, onClick }: {
  index: number
  disabled?: boolean
  reason?: string
  onClick(): void
}) {
  return <Button variant="ghost" className="qn-icon-button" aria-label={t('移除排队消息 {index}', { index: index + 1 })}
    disabled={disabled} aria-description={reason} onClick={onClick}>
    <X size={16} aria-hidden />
  </Button>
}

export const mobileTerminalQueueControls: TerminalQueueControls = {
  More: function TerminalQueueMore({ preview, actions }) {
    const [open, setOpen] = useState(false)
    const unavailable = actions.find(({ disabled, hint }) => disabled && hint)?.hint
    return <>
      <ChatQueueMore onClick={() => setOpen(true)} />
      {open && <ChatQueueActionSheet preview={preview} onClose={() => setOpen(false)}>
        {unavailable && <Note message={unavailable} />}
        <div className="qn-sheet-actions">
          {actions.map(({ label, Icon, disabled, onSelect }) => (
            <SheetAction key={label} icon={Icon} disabled={disabled} onClick={() => { setOpen(false); onSelect() }}>{label}</SheetAction>
          ))}
        </div>
      </ChatQueueActionSheet>}
    </>
  },
  Remove: ChatQueueRemove,
  Editor: ({ item, busy, stale, canSave, onChange, onSave, onClose }) => <Dialog title={t('重新编辑排队消息')} onClose={() => {
    if (!busy) onClose()
  }}>
    {stale && <Note tone="warn" message={t('队列已变化，请保留修改并重新打开编辑。')} />}
    <Composer agent="claude" draftKey="terminal-queue-edit" text={item.text} running={false} sending={busy} disabled={busy}
      canSteer={false} placeholder={t('排队消息正文')} onChangeText={(text) => onChange({ ...item, text })}
      annotations={[]} onUpdateAnnotation={noop} onRemoveAnnotation={noop}
      quoteDraft={null} onConfirmQuote={noop} onCancelQuote={noop}
      queuedEdit={{ canSave, save: onSave, cancel: onClose, images: item.images.map((path, index) => ({
        name: basename(path), remove: () => onChange({
          ...item, text: removeAttachmentLabel(item.text, basename(path)), images: item.images.filter((_, i) => i !== index),
        }),
      })) }} />
  </Dialog>,
}
