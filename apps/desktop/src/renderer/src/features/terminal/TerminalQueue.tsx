import { basename, canSendTerminalQueueItem, isQueueMessage, t, type TerminalChatController, type TerminalChatState, type TerminalQueueItem } from '@qn/codex-client'
import { ArrowDown, ArrowUp, CornerDownRight, CornerUpLeft, ListStart, LoaderCircle, MoreHorizontal, Pencil, X } from 'lucide-react'
import { useRef, useState, type ComponentType, type RefObject } from 'react'
import { ChatQueueCard, ChatQueueRow, chatQueueActionClass } from '../../components/ChatQueue'
import { Menu, MenuContent, MenuItem, MenuTrigger } from '../../components/primitives'
import { Badge, IconButton } from '../../components/ui'

type Edit = { index: number; version: string; item: TerminalQueueItem; original: TerminalQueueItem }
type QueueAction = { label: string; Icon: typeof Pencil; onSelect(): void; disabled?: boolean; hint?: string }

type MoreProps = { preview: string; actions: QueueAction[] }
type EditorProps = {
  item: TerminalQueueItem
  busy: boolean
  canSave: boolean
  stale: boolean
  onChange(item: TerminalQueueItem): void
  onSave(): void
  onClose(): void
}

export type TerminalQueueControls = {
  More: ComponentType<MoreProps>
  Remove: ComponentType<{ index: number; disabled: boolean; onClick(): void }>
  Editor: ComponentType<EditorProps>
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

const desktopControls: Omit<TerminalQueueControls, 'Editor'> = {
  More: DesktopMore,
  Remove: ({ disabled, onClick }) => <IconButton label={t('移除排队消息')} size="sm" disabled={disabled}
    tooltip={false} data-qn-tip={t('移除排队消息')} onClick={onClick}>
    <X size={13} aria-hidden />
  </IconButton>,
}

export function TerminalQueue({ state, controller, draft, hasAttachments, setDraft, disabled, editor, mobileControls }: {
  state: TerminalChatState | null
  controller: RefObject<TerminalChatController | null>
  draft: string
  hasAttachments: boolean
  setDraft: (text: string) => void
  disabled: boolean
  editor: ReturnType<typeof useTerminalQueueEdit>
  mobileControls?: TerminalQueueControls
}) {
  const { edit, start } = editor
  const items = state?.queueItems ?? []
  const version = state?.queueVersion
  const locked = !!(state?.sending || state?.queueBusy || disabled)
  const rowsLocked = locked || !version
  const mobile = !!mobileControls
  const { More, Remove } = mobileControls ?? desktopControls
  const Editor = mobileControls?.Editor
  if (!items.length && !state?.queueError && !edit) return null

  const change = (next: TerminalQueueItem[]) => {
    if (!version || locked) return false
    return controller.current?.replaceQueue?.(next, version)
  }
  const move = (from: number, to: number) => {
    const next = items.slice()
    next.splice(to, 0, ...next.splice(from, 1))
    void change(next)
  }
  const canSendFirst = state?.queuePaused && !state.working && !state.blocked && !state.queueUnverified && !edit
  const queueStatus = (state?.queueError || state?.queueUnverified) && <div className="mb-1 space-y-1 py-1 text-xs text-qn-warn">
    {state?.queueError && <p role="alert" className="w-full wrap-anywhere text-qn-warn">{state.queueError}</p>}
    {state?.queueUnverified && <p role="status" className="wrap-anywhere">{t('上次排队消息可能已送达。请先在终端核对，删除或修改后再发送。')}</p>}
  </div>

  return (
    <>
      {!items.length && state?.queueError && queueStatus}
      {!!items.length && <ChatQueueCard count={items.length} mobile={mobile}
        status={state?.queueBusy && !state.queueUnverified && <span role="status" aria-label={t('正在同步队列…')}>
          <LoaderCircle size={14} className="animate-spin motion-reduce:animate-none" aria-hidden />
        </span>} beforeList={queueStatus}>
        {items.map((item, index) => {
          const { text, images } = item
          const preview = [text, ...images.map((file) => basename(file))].filter(Boolean).join(' · ')
          const liveActions = state?.working && !edit ? (['steer', 'insert'] as const).map((mode): QueueAction => {
            const steer = mode === 'steer'
            const available = steer ? state.canSteer : state.canInsert
            const restriction = !state.queueItemDelivery ? t('当前服务仅能单独发送队列中的唯一一条消息。')
              : steer && images.length ? t('含图片的排队消息可用「插入」。') : undefined
            const disabled = rowsLocked || !!state.queueUnverified || !!restriction || !available || !canSendTerminalQueueItem(item, mode)
            const hint = restriction ?? (disabled ? (steer ? t('当前无法引导') : t('当前无法插入'))
              : steer ? t('本轮结束时可能进入下一轮') : t('打断当前一轮后立即发送'))
            return { label: steer ? t('引导') : t('插入'), Icon: steer ? CornerDownRight : ListStart, disabled, hint,
              onSelect: () => {
                if (version && !disabled) void controller.current?.sendQueuedItem?.(index, version, mode)
              } }
          }) : []
          const actions: QueueAction[] = [{ label: t('重新编辑'), Icon: Pencil, onSelect: () => void start(index) }]
          if (!images.length) actions.push({
            label: t('取回排队消息'), Icon: CornerUpLeft, disabled: !!draft || hasAttachments,
            onSelect: async () => {
              if (await change(items.filter((_, i) => i !== index))) setDraft(text)
            },
          })
          if (index > 0) actions.push({ label: t('上移排队消息'), Icon: ArrowUp, onSelect: () => move(index, index - 1) })
          if (index + 1 < items.length) actions.push({ label: t('下移排队消息'), Icon: ArrowDown, onSelect: () => move(index, index + 1) })
          // 队列跨端更新后关掉旧菜单，避免原索引已指向另一条消息。
          return <ChatQueueRow key={JSON.stringify([version, index])} mobile={mobile} editing={edit?.index === index && !editor.stale} actions={<>
            {!mobile && edit?.index === index && !editor.stale && <Badge>{t('编辑中')}</Badge>}
            {index === 0 && canSendFirst && <button type="button" className={mobile ? 'qn-button qn-button-ghost qn-queue-steer' : chatQueueActionClass}
              disabled={locked || !state.writable} onClick={() => void controller.current?.sendQueue?.()}>{t('立即发送')}</button>}
            {(mobile ? liveActions.slice(0, 1) : liveActions).map(({ label, Icon, hint, disabled, onSelect }) => (
              <button key={label} type="button" className={mobile ? 'qn-button qn-button-ghost qn-queue-steer' : chatQueueActionClass}
                disabled={mobile && disabled} aria-disabled={disabled} aria-description={mobile ? hint : undefined}
                data-qn-tip={mobile ? undefined : hint} onClick={onSelect}>
                {!mobile && <Icon size={12} aria-hidden />}{label}
              </button>
            ))}
            <More preview={preview} actions={[
              ...(mobile ? liveActions : []),
              ...actions.map((action) => ({ ...action, disabled: rowsLocked || !!edit || action.disabled })),
            ]} />
            <Remove index={index} disabled={rowsLocked || !!edit} onClick={() => void change(items.filter((_, i) => i !== index))} />
          </>}>
            <p className="min-w-0 flex-1 truncate" data-qn-tip={mobile ? undefined : preview} data-qn-tip-size="compact">{preview}</p>
          </ChatQueueRow>
        })}
      </ChatQueueCard>}
      {edit && Editor && <Editor item={edit.item} busy={!!state?.queueBusy} stale={editor.stale} canSave={editor.canSave}
        onChange={editor.change} onSave={() => void editor.save()} onClose={editor.cancel} />}
    </>
  )
}

/** 移动端对话弹层和桌面原输入框用相同的版本锁与编辑内容。 */
export function useTerminalQueueEdit(state: TerminalChatState | null, controller: RefObject<TerminalChatController | null>, disabled: boolean) {
  const [edit, setEdit] = useState<Edit>()
  const reserving = useRef(false)
  const items = state?.queueItems ?? []
  const version = state?.queueVersion
  const locked = disabled || !!state?.sending || !!state?.queueBusy
  const stale = !!edit && edit.version !== version
  const canSave = !!(edit && !locked && !stale && isQueueMessage(edit.item.text, edit.item.images) &&
    (edit.item.text !== edit.original.text || edit.item.images.length !== edit.original.images.length))

  async function start(index: number) {
    const current = controller.current
    const item = items[index]
    if (!version || locked || edit || reserving.current || !current || !item) return
    // 编辑前预留原版本，确认前保留用户正在写的主草稿。
    reserving.current = true
    try {
      const reserved = await current.beginQueueEdit?.(version)
      if (reserved && controller.current === current) setEdit({ index, version: reserved, item, original: item })
    } finally {
      reserving.current = false
    }
  }

  function change(item: TerminalQueueItem) {
    setEdit((current) => current && { ...current, item })
  }

  function cancel() {
    if (state?.queueBusy) return
    if (edit && !stale) void controller.current?.finishQueueEdit?.(undefined, edit.version)
    setEdit(undefined)
  }

  async function save() {
    if (!edit || !canSave) return
    const next = items.map((item, index) => index === edit.index ? edit.item : item)
    if (await controller.current?.finishQueueEdit?.(next, edit.version)) setEdit(undefined)
  }

  async function remove() {
    if (!edit || stale || locked) return
    const next = items.filter((_, index) => index !== edit.index)
    if (await controller.current?.finishQueueEdit?.(next, edit.version)) setEdit(undefined)
  }

  return { edit, start, change, cancel, save, remove, canSave, stale }
}
