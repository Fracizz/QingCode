import { basename, isQueueMessage, isTerminalLiveText, t, type TerminalChatController, type TerminalChatState, type TerminalQueueItem } from '@qn/codex-client'
import { ArrowDown, ArrowUp, CornerDownRight, CornerUpLeft, ListPlus, ListStart, MoreHorizontal, Pencil, X } from 'lucide-react'
import { useRef, useState, type ComponentType, type ReactNode, type RefObject } from 'react'
import { ChatQueueCard, ChatQueueRow, chatQueueActionClass } from '../../components/ChatQueue'
import { Menu, MenuContent, MenuItem, MenuTrigger } from '../../components/primitives'
import { IconButton } from '../../components/ui'

type Edit = { index: number; version: string; item: TerminalQueueItem }
type QueueAction = { label: string; Icon: typeof Pencil; onSelect(): void; disabled?: boolean }

type MoreProps = { preview: string; actions: QueueAction[] }

export type TerminalQueueControls = {
  More: ComponentType<MoreProps>
  Remove: ComponentType<{ index: number; disabled: boolean; onClick(): void }>
  Editor: ComponentType<{ busy: boolean; onClose(): void; children: ReactNode }>
}

function DesktopMore({ actions }: MoreProps) {
  return (
    <Menu>
      <MenuTrigger asChild>
        <IconButton label={t('更多操作')} size="sm" tooltip={false} data-qn-tip={t('更多操作')}>
          <MoreHorizontal size={14} aria-hidden />
        </IconButton>
      </MenuTrigger>
      <MenuContent align="end">
        {actions.map(({ label, Icon, disabled, onSelect }) => (
          <MenuItem key={label} icon={<Icon size={14} aria-hidden />} disabled={disabled} onSelect={onSelect}>{label}</MenuItem>
        ))}
      </MenuContent>
    </Menu>
  )
}

const desktopControls: TerminalQueueControls = {
  More: DesktopMore,
  Remove: ({ disabled, onClick }) => <IconButton label={t('移除排队消息')} size="sm" disabled={disabled}
    tooltip={false} data-qn-tip={t('移除排队消息')} onClick={onClick}>
    <X size={13} aria-hidden />
  </IconButton>,
  Editor: ({ children }) => <section className="p-2">{children}</section>,
}

export function TerminalQueue({ state, controller, draft, canAdd, hasAttachments, onSend, setDraft, disabled, mobileControls }: {
  state: TerminalChatState | null
  controller: RefObject<TerminalChatController | null>
  draft: string
  canAdd: boolean
  hasAttachments: boolean
  onSend: (mode: 'queue' | 'steer' | 'insert') => void
  setDraft: (text: string) => void
  disabled: boolean
  mobileControls?: TerminalQueueControls
}) {
  const [edit, setEdit] = useState<Edit>()
  const editing = useRef(false)
  const items = state?.queueItems ?? []
  const version = state?.queueVersion
  const locked = !!(state?.sending || state?.queueBusy || disabled)
  const rowsLocked = locked || !version
  const mobile = !!mobileControls
  const { More, Remove, Editor } = mobileControls ?? desktopControls
  const live = !hasAttachments && !disabled && isTerminalLiveText(draft) && (state?.canSteer || state?.canInsert)
  if (!canAdd && !live && !items.length && !edit && !state?.queueError) return null

  const change = (next: TerminalQueueItem[]) => {
    if (!version || locked) return false
    return controller.current?.replaceQueue?.(next, version)
  }
  const move = (from: number, to: number) => {
    const next = items.slice()
    next.splice(to, 0, ...next.splice(from, 1))
    void change(next)
  }
  const startEdit = async (index: number) => {
    if (!version || locked || editing.current) return
    const current = controller.current
    const item = items[index]
    if (!current || !item) return
    // 编辑前先锁定原队列，任一端打开编辑都能暂停本轮结束后的发送。
    editing.current = true
    try {
      const reserved = await current.beginQueueEdit?.(version)
      if (reserved && controller.current === current) setEdit({ index, version: reserved, item })
    } finally {
      editing.current = false
    }
  }
  const stale = edit && edit.version !== version
  const cancel = () => {
    if (edit && !stale) void controller.current?.finishQueueEdit?.(undefined, edit.version)
    setEdit(undefined)
  }
  const save = async () => {
    if (!edit || stale || locked || !isQueueMessage(edit.item.text, edit.item.images)) return
    const next = items.map((item, i) => i === edit.index ? edit.item : item)
    if (await controller.current?.finishQueueEdit?.(next, edit.version)) setEdit(undefined)
  }
  const resume = state?.queuePaused && !state.queueUnverified && !edit && items.length > 0
  const message = state?.queueUnverified ? t('上次排队消息可能已送达。请先在终端核对，删除或修改后再发送。')
    : state?.queueBusy ? t('正在同步队列…')
    : state?.queuePaused ? t('本端未安排发送，请核对终端。')
    : items.length ? t('本轮结束后合并发送，离开聊天会暂停。') : null
  const queueStatus = <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 py-1 text-xs text-qn-muted">
    {state?.queueError && <p role="alert" className="w-full wrap-anywhere text-qn-warn">{state.queueError}</p>}
    {message && <span role="status" className="min-w-0 flex-1 wrap-anywhere">{message}</span>}
    {resume && <button type="button" className={mobile ? 'qn-button qn-button-ghost text-xs' : chatQueueActionClass}
      disabled={locked || !state.writable || state.blocked || (state.working && !state.canQueue)}
      onClick={() => void controller.current?.sendQueue?.()}>{state.working ? t('继续排队') : t('立即发送')}</button>}
  </div>
  const sendingActionClass = mobile ? 'qn-button qn-button-ghost text-xs' : chatQueueActionClass

  return (
    <>
      {!edit && (canAdd || live) && <div className="flex flex-wrap justify-end gap-1 py-1">
        {live && state?.canSteer && <button type="button" className={sendingActionClass} disabled={locked}
          onClick={() => onSend('steer')}><CornerDownRight size={14} aria-hidden />{t('引导')}</button>}
        {live && state?.canInsert && <button type="button" className={sendingActionClass} disabled={locked}
          onClick={() => onSend('insert')} data-qn-tip={t('停止本轮后发送')}><ListStart size={14} aria-hidden />{t('插入')}</button>}
        {canAdd && <button type="button" className={sendingActionClass} disabled={locked} onClick={() => onSend('queue')}>
          <ListPlus size={14} aria-hidden />{t('排队')}</button>}
      </div>}
      {!items.length && state?.queueError && queueStatus}
      {!!items.length && (!edit || mobile) && <ChatQueueCard count={items.length} mobile={mobile}
        paused={state?.queuePaused || state?.queueUnverified || !!state?.queueError} beforeList={queueStatus}>
        {items.map(({ text, images }, index) => {
          const preview = [text, ...images.map((file) => basename(file))].filter(Boolean).join(' · ')
          const actions: QueueAction[] = [{ label: t('重新编辑'), Icon: Pencil, onSelect: () => void startEdit(index) }]
          if (!images.length) actions.push({
            label: t('取回排队消息'), Icon: CornerUpLeft, disabled: !!draft || hasAttachments,
            onSelect: async () => {
              if (await change(items.filter((_, i) => i !== index))) setDraft(text)
            },
          })
          if (index > 0) actions.push({ label: t('上移排队消息'), Icon: ArrowUp, onSelect: () => move(index, index - 1) })
          if (index + 1 < items.length) actions.push({ label: t('下移排队消息'), Icon: ArrowDown, onSelect: () => move(index, index + 1) })
          // 队列跨端更新后关掉旧菜单，避免原索引已指向另一条消息。
          return <ChatQueueRow key={JSON.stringify([version, index])} mobile={mobile} actions={<>
            <More preview={preview} actions={actions.map((action) => ({ ...action, disabled: rowsLocked || !!edit || action.disabled }))} />
            <Remove index={index} disabled={rowsLocked || !!edit} onClick={() => void change(items.filter((_, i) => i !== index))} />
          </>}>
            <p className="min-w-0 flex-1 truncate" data-qn-tip={mobile ? undefined : preview} data-qn-tip-size="compact">{preview}</p>
          </ChatQueueRow>
        })}
      </ChatQueueCard>}
      {edit && <Editor busy={!!state?.queueBusy} onClose={cancel}>
        <div className="flex flex-wrap justify-end gap-1.5">
          <textarea className="qn-input w-full resize-none px-2 py-1.5" autoFocus readOnly={state?.queueBusy} rows={3}
            aria-label={t('排队消息正文')} value={edit.item.text}
            onChange={(event) => setEdit({ ...edit, item: { ...edit.item, text: event.target.value } })}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              if (event.key === 'Escape' && !locked) cancel()
              if (event.key === 'Enter' && !event.shiftKey && !event.repeat) {
                event.preventDefault()
                void save()
              }
            }} />
          {edit.item.images.map((file, i) => <button type="button" className={sendingActionClass}
            key={i} disabled={state?.queueBusy} aria-label={t('移除图片 {name}', { name: basename(file) })}
            onClick={() => setEdit({ ...edit, item: { ...edit.item, images: edit.item.images.filter((_, j) => j !== i) } })}>
            {basename(file)}<X size={14} aria-hidden /></button>)}
          {stale && <p className="w-full text-xs text-qn-warn" role="alert">{t('队列已变化，请保留修改并重新打开编辑。')}</p>}
          <button className={mobile ? 'qn-button' : 'qn-button-subtle'} type="button" disabled={state?.queueBusy} onClick={cancel}>{t('取消')}</button>
          <button className={mobile ? 'qn-button qn-button-primary' : 'qn-button'} type="button"
            disabled={locked || stale || !isQueueMessage(edit.item.text, edit.item.images)} onClick={() => void save()}>{t('保存')}</button>
        </div>
      </Editor>}
    </>
  )
}
