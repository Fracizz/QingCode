import {
  AGENT_CAPABILITIES, COMPACT_COMMAND, accessForBranch, describeThreadError, displayAsyncQuestionReply, errorDisplayText, formatQueuedMessageText, isActiveWriterError, isArchivedThreadError, isChatCommandInput, isQueuedTranslationFailure, isUnfinishedForkPoint, parseAsyncQuestionReply,
  queuedMessageDraft, resolveAccessMode, retainDraftAttachments, sessionAccessOptions,
  type QueuedMessageImage, type QueuedMessageSkill, type SessionAccessSelection, t,
} from '@qn/codex-client'
import { Copy, CornerDownRight, GitBranch, ListStart, MessageSquarePlus, Pencil } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { copyWithFeedback } from '../clipboard'
import type { DraftImage } from '../composerLogic'
import { queuedInput, UNCONFIRMED_QUEUED_SEND, type QueuedSend } from '../queuedSends'
import { chatPathUntrusted, selectedAccessPreference, selectedQueuedSends, useApp, type QueuedThreadMode } from '../store'
import { MODE_ICONS } from './AccessModePicker'
import { ChatQueueCard, ChatQueueRow } from '../../../../desktop/src/renderer/src/components/ChatQueue'
import type { PopupAnchor } from '../popup'
import { ChatQueueActionMenu, ChatQueueMore, ChatQueueRemove } from './ChatQueueActions'
import { Composer } from './Composer'
import { Badge, Button, Dialog, LoadingIcon, Note, NoteClose, SheetAction, useNoticeDismissal } from './ui'

const newChatActions = [
  { mode: 'start', label: t('新对话开始'), Icon: MessageSquarePlus },
  { mode: 'continue', label: t('新对话继续'), Icon: GitBranch },
] as const

type EditImage = QueuedMessageImage & DraftImage
const noop = () => {}

export function QueuedMessages({ running, canSteer, skills, bubbleId, imageUnavailable }: {
  running: boolean; canSteer: boolean; skills?: readonly QueuedMessageSkill[]; bubbleId?: string; imageUnavailable?: string
}) {
  const sends = useApp(selectedQueuedSends)
  const accessPreference = useApp(selectedAccessPreference)
  const untrusted = useApp(chatPathUntrusted)
  const globalAccessModes = useApp((state) => state.agentSettings?.globalAccessModes)
  const connected = useApp((state) => state.eventsConnected)
  const remove = useApp((state) => state.removeQueuedSend)
  const move = useApp((state) => state.moveQueuedSend)
  const retry = useApp((state) => state.retryQueuedSend)
  const beginEdit = useApp((state) => state.beginQueuedEdit)
  const saveEdit = useApp((state) => state.editQueuedSend)
  const steer = useApp((state) => state.steerQueuedSend)
  const insert = useApp((state) => state.interruptQueuedSend)
  const sendInNewThread = useApp((state) => state.sendQueuedInNewThread)
  const agent = useApp((state) => state.selectedAgent)
  const canContinue = AGENT_CAPABILITIES[agent].fork
  const [edit, setEdit] = useState<{ id: string; text: string; initial: string; images: readonly DraftImage[]; initialImages: EditImage[] } | null>(null)
  const [saving, setSaving] = useState(false)
  const [resumingId, setResumingId] = useState<string | null>(null)
  const [steeringId, setSteeringId] = useState<string | null>(null)
  const [editError, setEditError] = useState(false)
  const [actionsFor, setActionsFor] = useState<{ id: string; anchor: PopupAnchor } | null>(null)
  const [destination, setDestination] = useState<{ id: string; mode: QueuedThreadMode } | null>(null)
  const [moving, setMoving] = useState(false)
  const [moveError, setMoveError] = useState<string | null>(null)
  const unlock = useRef<((resume?: boolean) => void) | null>(null)
  const mounted = useRef(false)
  const reserving = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      unlock.current?.()
    }
  }, [])
  // 只从卡片移除已有气泡的消息，后面的消息仍要等真正的队首发完。
  const first = sends?.[0]
  const queue = first && first.id === bubbleId ? sends?.slice(1) : sends
  const writerConflict = isActiveWriterError(first?.error)
  const errorNote = useNoticeDismissal(first?.error && !(writerConflict && resumingId === first.id) ? first.id + ':' + first.error : null)
  if (!queue?.length) return null

  async function reserveForEdit(id: string): Promise<boolean> {
    if (unlock.current || reserving.current) return false
    reserving.current = true
    try {
      const release = await beginEdit(id)
      if (!mounted.current) {
        release?.()
        return false
      }
      unlock.current = release
      return !!release
    } finally {
      reserving.current = false
    }
  }

  function closeEditor() {
    unlock.current?.()
    unlock.current = null
    setEdit(null)
  }

  async function chooseDestination(id: string, mode: QueuedThreadMode) {
    if (unlock.current || ((mode === 'start' || canContinue) && !(await reserveForEdit(id)))) return
    setMoveError(null)
    setDestination({ id, mode })
  }

  function closeDestination() {
    if (moving) return
    unlock.current?.()
    unlock.current = null
    setDestination(null)
  }

  async function submitDestination() {
    if (!destination || moving) return
    unlock.current?.(false)
    unlock.current = null
    setMoving(true)
    setMoveError(null)
    try {
      const result = await sendInNewThread(destination.id, destination.mode)
      if (result) {
        setDestination(null)
      } else {
        await reserveForEdit(destination.id)
        setMoveError(useApp.getState().error ?? t('暂时无法在新对话发送，请重试。'))
      }
    } finally {
      setMoving(false)
    }
  }

  async function submitEdit() {
    if (!edit || !canSave) return
    setSaving(true)
    setEditError(false)
    try {
      if (await saveEdit(edit.id, edit.text, skills, removedImages, addedImages)) closeEditor()
      else setEditError(true)
    } finally {
      setSaving(false)
    }
  }

  const restoreArchived = AGENT_CAPABILITIES[agent].archive && isArchivedThreadError(first?.error)
  const edited = queue.find((item) => item.id === edit?.id)
  const removedImages = edit?.initialImages.filter((image) => !edit.images.includes(image)).map(({ index }) => index) ?? []
  const addedImages = edit?.images.filter((image) => !edit.initialImages.some((original) => original === image)) ?? []
  const canSave = !!(edit && edited && !saving && (edit.text !== edit.initial || removedImages.length > 0 || addedImages.length > 0) &&
    (edit.text.trim() || addedImages.length || edited.attachments.some((image, index) => image.type !== 'skill' && !removedImages.includes(index)) || edited.annotations.length))
  const movingMessage = queue.find((item) => item.id === destination?.id)
  const continuing = destination?.mode === 'continue'
  const destinationTitle = continuing ? t('新对话继续') : t('新对话开始')
  const destinationError = moveError ?? (movingMessage?.error === UNCONFIRMED_QUEUED_SEND ? movingMessage.error : null)
  const accessOption = (selection?: SessionAccessSelection) => {
    const mode = untrusted ? 'default' : resolveAccessMode(agent, globalAccessModes, selection)
    return mode !== 'default' ? sessionAccessOptions(agent).find((option) => option.mode === mode) : undefined
  }
  const accessLabel = (selection?: SessionAccessSelection) => accessOption(selection)?.label
  const destinationAccess = accessForBranch(agent, globalAccessModes, accessPreference ?? 'inherit')
  const actionMessage = queue.find((item) => item.id === actionsFor?.id)
  // 电脑代发按会话收回。断线时仍可查看正文，修改队列等连上后再执行。
  const queueOffline = !connected && queue.some((message) => !!message.relaySession)
  const queueOfflineReason = queueOffline ? t('重连后可修改队列。') : undefined
  const sheetBusy = !!(steeringId || resumingId || actionMessage?.sending || actionMessage?.saving)
  const waitingForLegacyRelay = (message: QueuedSend) => message.relayPending && !message.relaySession
  const showSteer = (message: (typeof queue)[number]) => running && AGENT_CAPABILITIES[agent].steer &&
    !message.compact && !waitingForLegacyRelay(message) && !message.sending && !message.saving
  const steerBlock = (message: (typeof queue)[number]) => isChatCommandInput(agent, queuedInput(agent, message))
    ? t('此命令需在新一轮发送') : !canSteer ? t('当前无法引导') : null
  const showActionSteer = !!actionMessage && showSteer(actionMessage)
  const actionSteerBlock = actionMessage && showActionSteer ? steerBlock(actionMessage) : null
  const startEdit = async ({ id, text, attachments }: QueuedSend) => {
    if (!(await reserveForEdit(id))) return
    setEditError(false)
    const draft = queuedMessageDraft(text, attachments)
    const images = draft.images.map((image) => ({ ...image, mime: image.dataUrl.slice(5).split(/[;,]/, 1)[0]! }))
    setEdit({ id, text: draft.text, initial: draft.text, images, initialImages: images })
  }
  const sendFirst = async (unpausedId?: string, originalId?: string) => {
    if (!first || resumingId) return
    setResumingId(first.id)
    try {
      if (originalId) await retry(undefined, false, originalId)
      else if (restoreArchived) await retry(undefined, true)
      else await retry(unpausedId)
    } finally {
      setResumingId(null)
    }
  }
  const steerMessage = async (id: string) => {
    if (steeringId) return
    setActionsFor(null)
    setSteeringId(id)
    try {
      await steer(id)
    } finally {
      setSteeringId(null)
    }
  }
  const queueBusy = !!(resumingId || steeringId || edit || destination)
  // 运行中可以解除暂停，等本轮结束再发。恢复归档仍需先等会话空闲。
  const translationFailed = isQueuedTranslationFailure(first?.error)
  const canResume = connected && !queueBusy && !(running && restoreArchived)
  return (
    <>
      <ChatQueueCard mobile count={queue.length} paused={!!first?.error}
        sort={{
          rows: queue.map((item) => ({ id: item.id, fixed: item.sending || item.saving || steeringId === item.id || resumingId === item.id })),
          disabled: queueOffline || !!edit || !!destination || queue.some(waitingForLegacyRelay),
          onMove: move,
        }}
        status={!connected ? <Badge tone="warn">{t('等待重连')}</Badge> : undefined}
        beforeList={
        first?.error && (
          <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-qn-warn">
            {!errorNote.hidden && <span className="min-w-0 grow basis-40 wrap-anywhere" role="status">
              {writerConflict ? t('另一个 Codex 正在使用此对话。关闭原客户端中的对话后，再点「继续发送」。')
                : restoreArchived ? t('对话已归档') : errorDisplayText(describeThreadError(first.error))}
            </span>}
            {translationFailed && <Button variant="ghost" className="shrink-0 px-2 text-xs"
              disabled={!canResume || running || waitingForLegacyRelay(first) || first.sending || first.saving}
              onClick={() => void sendFirst(undefined, first.id)}>{t('按原文发送')}</Button>}
            <Button variant="ghost" className="shrink-0 px-2 text-xs" disabled={!canResume || waitingForLegacyRelay(first) || first.sending || first.saving}
              onClick={() => void sendFirst()}>{restoreArchived ? t('恢复并发送') : translationFailed ? t('重试翻译') : t('继续发送')}</Button>
            {!errorNote.hidden && (writerConflict || isUnfinishedForkPoint(first.error)) && (
              <button type="button" className="qn-note-action" aria-label={t('复制原始错误')}
                onClick={(event) => void copyWithFeedback(first.error!, { from: event.currentTarget })}>
                <Copy size={14} aria-hidden />
              </button>
            )}
            {!errorNote.hidden && <NoteClose onClose={errorNote.dismiss} />}
          </div>
        )
      }>
          {queue.map((message, index) => {
            const access = accessOption(accessPreference ?? message.accessMode)
            const AccessIcon = access ? MODE_ICONS[access.mode] : null
            const showItemSteer = showSteer(message)
            const itemSteerBlock = showItemSteer ? steerBlock(message) : null
            const steering = steeringId === message.id
            const resuming = resumingId === message.id
            const legacyRelay = waitingForLegacyRelay(message)
            const busy = steering || resuming || legacyRelay || message.sending || message.saving
            return (
              <ChatQueueRow mobile key={message.id} sortId={message.id} leading={access && AccessIcon && (
                <AccessIcon size={14} strokeWidth={1.9} role="img" aria-label={access.label}
                  className={`shrink-0 ${access.warning ? 'text-qn-danger' : 'text-qn-warn'}`} />
              )} actions={<>
                  {busy ? (
                    <span className="flex items-center gap-1 text-xs text-qn-muted" role="status">
                      {(resuming || message.sending) && <LoadingIcon />}
                      {message.saving ? t('保存中') : t('发送中')}
                    </span>
                  ) : <>
                    {showItemSteer && (
                      <Button variant="ghost" className="qn-queue-steer" disabled={!connected || !!steeringId || !!itemSteerBlock}
                        aria-description={itemSteerBlock ?? undefined}
                        onClick={() => void steerMessage(message.id)}>{t('引导')}</Button>
                    )}
                    {message === first && !running && !message.error && (
                      <Button variant="ghost" className="qn-queue-steer" disabled={queueBusy}
                        onClick={() => void sendFirst(message.id)}>{t('立即发送')}</Button>
                    )}
                    {!message.compact && !parseAsyncQuestionReply(message.text) && (
                      <ChatQueueMore onClick={(anchor) => setActionsFor({ id: message.id, anchor })} />
                    )}
                  </>}
                  <ChatQueueRemove index={index}
                    disabled={queueOffline || steering || legacyRelay || message.sending || message.saving}
                    reason={queueOfflineReason} onClick={() => remove(message.id)} />
              </>}>
                {message.compact ? (
                  <p className="flex min-w-0 flex-1 items-center gap-2">
                    <code className="qn-inline-code">{COMPACT_COMMAND}</code>
                    {message.compactInstructions && <span className="truncate text-qn-muted">{message.compactInstructions}</span>}
                  </p>
                ) : (
                  <p className="min-w-0 flex-1 truncate">
                    {formatQueuedMessageText(displayAsyncQuestionReply(message.text), message.attachments) || t('附件或引用')}
                  </p>
                )}
              </ChatQueueRow>
            )
          })}
      </ChatQueueCard>
      {/* 低频操作收进菜单：一行只留引导、更多、移除，正文不再被挤成几个字。 */}
      {actionMessage && actionsFor && (
        <ChatQueueActionMenu anchor={actionsFor.anchor} onClose={() => setActionsFor(null)}
          preview={formatQueuedMessageText(actionMessage.text, actionMessage.attachments) || t('附件或引用')}>
          {queueOfflineReason && <Note message={queueOfflineReason} />}
          {actionSteerBlock && <Note message={actionSteerBlock} />}
          {/* 与项目工具菜单同一套轻量动作行：操作项只是选择，不需要卡片套卡片和进入箭头。 */}
          <div className="qn-sheet-actions">
            {/* 引导（默认）：不打断，补进正在运行的一轮；插入：打断当前一轮后立即发送。 */}
            {showActionSteer && (
              <SheetAction icon={CornerDownRight} disabled={!connected || sheetBusy || !!actionSteerBlock}
                onClick={() => void steerMessage(actionMessage.id)}>{t('引导')}</SheetAction>
            )}
            {running && !actionMessage.sending && (
              <SheetAction icon={ListStart} disabled={!connected || sheetBusy}
                onClick={() => { setActionsFor(null); void insert(actionMessage.id) }}>{t('插入')}</SheetAction>
            )}
            {newChatActions.map(({ mode, label, Icon }) => (
              <SheetAction key={mode} icon={Icon} disabled={queueOffline || sheetBusy}
                onClick={() => { setActionsFor(null); void chooseDestination(actionMessage.id, mode) }}>{label}</SheetAction>
            ))}
            <SheetAction icon={Pencil} disabled={queueOffline || sheetBusy} onClick={() => {
              setActionsFor(null)
              void startEdit(actionMessage)
            }}>{t('重新编辑')}</SheetAction>
          </div>
        </ChatQueueActionMenu>
      )}
      {edit && edited && (
        <Dialog title={t('重新编辑排队消息')} onClose={() => { if (!saving) closeEditor() }}>
          {editError && <Note tone="error" message={t('无法保存修改，请检查消息大小或手机存储后重试。')} />}
          <Composer key={edit.id} draftKey={`queue-edit:${edit.id}`} agent={agent} text={edit.text} images={edit.images} imageUnavailable={imageUnavailable}
            onChangeText={(text, suppliedImages) => setEdit((current) => current ? {
              ...current, text, images: retainDraftAttachments(current.text, text, suppliedImages ?? current.images),
            } : current)}
            running={false} sending={saving} disabled={saving} canSteer={false} placeholder={t('排队消息正文')}
            annotations={[]} onUpdateAnnotation={noop} onRemoveAnnotation={noop}
            quoteDraft={null} onConfirmQuote={noop} onCancelQuote={noop}
            queuedEdit={{ canSave, save: () => void submitEdit(), cancel: closeEditor }} />
        </Dialog>
      )}
      {destination && (
        <Dialog title={destinationTitle} onClose={closeDestination}>
          <p className="mb-2 text-sm text-qn-muted">
            {continuing
              ? canContinue ? t('分支继承至最近结束的一轮。首轮仍在运行时使用已保存的内容。') : t('当前对话不支持创建分支')
              : t('从空白对话开始，用这条消息作为第一条消息。')}
          </p>
          {movingMessage ? (
            <p className="mb-3 max-h-24 overflow-auto whitespace-pre-wrap break-words text-sm">
              {formatQueuedMessageText(movingMessage.text, movingMessage.attachments) || t('附件或引用')}
            </p>
          ) : <Note message={t('这条消息已离开队列。')} />}
          {movingMessage && accessLabel(accessPreference ?? movingMessage.accessMode) !== accessLabel('inherit') && (
            <Note message={destinationAccess === 'plan' ? t('新对话沿用计划模式。')
              : destinationAccess === 'inherit' ? t('新对话将继承默认权限。') : t('新对话沿用原对话的访问模式。')} tone="warn" />
          )}
          {destinationError && <Note message={destinationError} tone="error" />}
          {!connected && <Note message={t('重连后可发送。')} tone="warn" />}
          <div className="mt-2 flex justify-end gap-2">
            <Button disabled={moving} onClick={closeDestination}>{t('取消')}</Button>
            <Button variant="primary" disabled={!movingMessage || moving || !connected || (continuing && !canContinue)}
              onClick={() => void submitDestination()}>{moving ? t('正在发送…') : t('在新对话发送')}</Button>
          </div>
        </Dialog>
      )}
    </>
  )
}
