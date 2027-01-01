import { composeAttachmentText, inlineAttachmentPaths, removePlaceholder, retainDraftAttachments, t, terminalSkillMessage, type TerminalChatState } from '@qn/codex-client'
import { MoreHorizontal, X } from 'lucide-react'
import { createContext, useContext, useEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react'
import type { TerminalQueueControls } from '../../../../desktop/src/renderer/src/features/terminal/TerminalQueue'
import { queuedTerminalImages, type TerminalChatDraft } from '../terminalChatDraft'
import { Composer } from './Composer'
import type { PopupAnchor } from '../popup'
import { HoldMenuButton } from './HoldMenu'
import { Button, Dialog, Note, SheetAction } from './ui'

const noop = () => {}

/** 队列只保存目标机路径，打开编辑时由终端聊天提供读图方法。读不到时返回 null。 */
export type QueueUploadTarget = {
  draft: TerminalChatDraft
  editInput: RefObject<HTMLTextAreaElement | null>
  setDraft: (change: (current: TerminalChatDraft) => TerminalChatDraft) => void
}

export const QueueAttachments = createContext<{
  load: (path: string) => Promise<string | null>
  pickImages?: (edit: QueueUploadTarget) => void
  onFiles?: (files: File[], edit: QueueUploadTarget) => void
  available: boolean
  uploading: boolean
  skills: TerminalChatState['skills']
} | null>(null)

export function ChatQueueMore({ onClick, disabled }: { onClick: (anchor: PopupAnchor) => void; disabled?: boolean }) {
  return <HoldMenuButton row=".qn-queue-item" variant="ghost" className="qn-icon-button" aria-label={t('更多操作')} aria-haspopup="dialog"
    onClick={(event) => onClick({ element: event.currentTarget.closest('.qn-queue-item') ?? event.currentTarget })} disabled={disabled}><MoreHorizontal size={17} aria-hidden /></HoldMenuButton>
}

export function ChatQueueActionMenu({ preview, anchor, onClose, children }: {
  preview: string
  anchor: PopupAnchor
  onClose: () => void
  children: ReactNode
}) {
  return <Dialog openedByLongPress anchor={anchor} title={t('排队消息')} onClose={onClose}>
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

function TerminalQueueEditor({ item, busy, stale, canSave, onChange, onSave, onClose }: ComponentProps<TerminalQueueControls['Editor']>) {
  // 标签名在打开时定下。删掉一张后不能重新编号，否则正文里的标签会指向别的图片。
  const [draft, setDraft] = useState(() => queuedTerminalImages(item))
  const [previews, setPreviews] = useState<Readonly<Record<string, string>>>({})
  const [paths] = useState(item.images)
  const input = useRef<HTMLTextAreaElement>(null)
  const latest = useRef(draft)
  const attachments = useContext(QueueAttachments)
  const load = attachments?.load
  useEffect(() => {
    if (!load) return
    let active = true
    void (async () => {
      // 依次读取，避免手机网络下同时拉取多张大图。
      for (const path of new Set(paths)) {
        if (!active) return
        const preview = await load(path).catch(() => null)
        if (active && preview) setPreviews((current) => ({ ...current, [path]: preview }))
      }
    })()
    return () => { active = false }
  }, [load, paths])
  const update = (text: string, images: typeof draft.images) => {
    latest.current = { text, images }
    setDraft(latest.current)
    const skill = terminalSkillMessage(inlineAttachmentPaths(text, images), [], attachments?.skills)
    onChange(skill === undefined
      ? { text: composeAttachmentText(text, images, []), images: images.map(({ path }) => path) }
      : { text: skill, images: [] })
  }
  const destination: QueueUploadTarget = {
    draft, editInput: input,
    setDraft(change) {
      if (!input.current) return
      const next = change(latest.current)
      update(next.text, retainDraftAttachments(latest.current.text, next.text, next.images))
    },
  }
  return <Dialog title={t('重新编辑排队消息')} onClose={() => { if (!busy) onClose() }}>
    {stale && <Note tone="warn" message={t('队列已变化，请保留修改并重新打开编辑。')} />}
    <Composer agent="claude" draftKey="terminal-queue-edit" inputRef={input} text={draft.text} running={false} sending={busy} disabled={busy}
      canSteer={false} placeholder={t('排队消息正文')}
      onChangeText={(text) => update(text, retainDraftAttachments(draft.text, text, draft.images))}
      annotations={[]} onUpdateAnnotation={noop} onRemoveAnnotation={noop}
      quoteDraft={null} onConfirmQuote={noop} onCancelQuote={noop}
      queuedEdit={{ canSave, save: onSave, cancel: onClose, terminal: {
        available: !!attachments?.available && !busy && !stale,
        uploading: !!attachments?.uploading,
        pickImages: attachments?.pickImages && (() => attachments.pickImages?.(destination)),
        onFiles: (files) => attachments?.onFiles?.(files, destination),
        images: draft.images.map((image) => ({
          name: image.name, preview: image.preview ?? previews[image.path],
          remove: () => update(removePlaceholder(draft.text, image.name), draft.images.filter((entry) => entry !== image)),
        })),
      } }} />
  </Dialog>
}

export const mobileTerminalQueueControls: TerminalQueueControls = {
  More: function TerminalQueueMore({ preview, actions }) {
    const [anchor, setAnchor] = useState<PopupAnchor | null>(null)
    const unavailable = actions.find(({ disabled, hint }) => disabled && hint)?.hint
    return <>
      <ChatQueueMore onClick={setAnchor} />
      {anchor && <ChatQueueActionMenu anchor={anchor} preview={preview} onClose={() => setAnchor(null)}>
        {unavailable && <Note message={unavailable} />}
        <div className="qn-sheet-actions">
          {actions.map(({ label, Icon, disabled, onSelect }) => (
            <SheetAction key={label} icon={Icon} disabled={disabled} onClick={() => { setAnchor(null); onSelect() }}>{label}</SheetAction>
          ))}
        </div>
      </ChatQueueActionMenu>}
    </>
  },
  Remove: ChatQueueRemove,
  Editor: TerminalQueueEditor,
}
