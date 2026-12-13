import { basename, isQueueMessage, isTerminalLiveText, t, type TerminalChatController, type TerminalChatState, type TerminalQueueItem } from '@qn/codex-client'
import { ArrowDown, ArrowUp, CornerDownRight, CornerUpLeft, GitBranch, Image as ImageIcon, ListEnd, ListStart, MessageSquarePlus, MoreHorizontal, PanelRightOpen, Pencil, X } from 'lucide-react'
import { useState, type RefObject } from 'react'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '../../components/primitives'
import { Badge, IconButton } from '../../components/ui'
import { cn } from '../../lib/cn'

type Edit = { index: number; version: string; item: TerminalQueueItem }

/** 与主聊天排队消息的「新对话开始 / 新对话继续 / 侧边栏继续」对齐：移出队列后在新终端对话或侧聊中预填。 */
export type TerminalQueueNewThread = 'start' | 'continue' | 'side'

const newThreadActions = {
  start: { label: t('新对话开始'), Icon: MessageSquarePlus },
  continue: { label: t('新对话继续'), Icon: GitBranch },
  side: { label: t('侧边栏继续'), Icon: PanelRightOpen },
}

// 与主聊天发送队列保持同一套卡片和按钮样式。
const actionClass = 'qn-press inline-flex min-h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-ui-xs text-qn-text outline-none hover:bg-qn-hover focus-visible:ring-1 focus-visible:ring-qn-outline-hover disabled:opacity-40 disabled:hover:bg-transparent'

export function TerminalQueue({ state, controller, draft, hasAttachments, setDraft, newThread, disabled, editing, onEdit }: {
  state: TerminalChatState | null
  controller: RefObject<TerminalChatController | null>
  draft: string
  hasAttachments: boolean
  setDraft: (text: string) => void
  /** 可用的新对话方式；未提供的方式不显示。 */
  newThread?: { modes: readonly TerminalQueueNewThread[]; open: (mode: TerminalQueueNewThread, text: string) => void }
  disabled: boolean
  /** 在底部输入框中编辑的排队消息序号（与主聊一致）；未提供 onEdit 时在卡片内编辑。 */
  editing?: number
  onEdit?: (index: number) => void
}) {
  const [edit, setEdit] = useState<Edit>()
  const [preview, setPreview] = useState<number>()
  const items = state?.queueItems ?? []
  const version = state?.queueVersion
  // 输入框编辑期间改动其他行会改变队列版本并打断编辑，先锁定。
  const locked = !!(state?.sending || state?.queueBusy || disabled || editing !== undefined)
  // 与主聊一致：只在有排队消息、编辑中或出错时显示队列卡片。
  if (!items.length && !edit && !state?.queueError) return null
  const composerEditing = editing !== undefined
  // 与主聊排队行一致：运行中每条可引导到当前一轮或插入（打断后立即发送），带图片或多行的消息只能等本轮结束。
  const running = !!(state?.working && !state.blocked)
  const sendItem = (index: number, mode: 'steer' | 'insert') => {
    setPreview(undefined)
    void controller.current?.sendQueued?.(index, mode)
  }

  const change = async (next: TerminalQueueItem[]) => {
    if (!version || locked) return false
    return !!await controller.current?.replaceQueue?.(next, version)
  }
  const move = (from: number, to: number) => {
    const next = items.slice()
    next.splice(to, 0, ...next.splice(from, 1))
    setPreview(undefined)
    void change(next)
  }
  const startEdit = async (index: number) => {
    if (!version || locked) return
    const current = controller.current
    // 即使在另一端打开编辑，也先让已安排的自动发送失效。
    const reserved = await current?.beginQueueEdit?.(version)
    if (reserved && controller.current === current) setEdit({ index, version: reserved, item: items[index]! })
  }
  const stale = edit && edit.version !== version
  const cancel = () => {
    if (edit && !stale) void controller.current?.finishQueueEdit?.(undefined, edit.version)
    setEdit(undefined)
  }
  const save = async () => {
    if (!edit || stale || !isQueueMessage(edit.item.text, edit.item.images)) return
    const next = items.map((item, i) => i === edit.index ? edit.item : item)
    if (!locked && await controller.current?.finishQueueEdit?.(next, edit.version)) setEdit(undefined)
  }
  // 输入框编辑期间队列由本端暂停，行内已显示「编辑中」，不再提示暂停。
  const status = state?.queueUnverified ? t('上次排队消息可能已送达。请先在终端核对，删除或修改后再发送。')
    : state?.queueBusy ? t('正在同步队列…') : state?.queuePaused && !composerEditing
    ? t('本端未安排发送，请核对终端。') : null
  const warn = !!(state?.queueUnverified || (state?.queuePaused && !composerEditing))

  return (
    <section aria-label={t('发送队列')} className="mb-1.5 rounded-lg bg-qn-card px-3 pb-0.5 text-ui-sm shadow-(--qn-card-shadow)">
      {/* 与主聊天队列一致：标题只显示条数，正常排队不显示说明，仅在暂停、需核对或同步时提示。 */}
      {!edit && <div className="flex min-h-7 flex-wrap items-center gap-x-1.5 gap-y-0.5 py-1 text-ui-xs">
        <ListEnd size={14} className="shrink-0 text-qn-muted" aria-hidden />
        {items.length > 0 && <span className="shrink-0 font-medium text-qn-muted">{t('排队消息（{count}）', { count: items.length })}</span>}
        {status && <span role="status" className={cn('min-w-0 flex-[1_1_8rem] truncate', warn ? 'text-qn-warn' : 'text-qn-muted')}
          data-qn-tip={status} data-qn-tip-align="start">{status}</span>}
        {state?.queuePaused && !state.queueUnverified && !composerEditing && items.length > 0 && <button type="button" className={cn(actionClass, 'ml-auto')}
          disabled={locked || !state.writable || state.blocked || (state.working && !state.canQueue)}
          onClick={() => void controller.current?.sendQueue?.()}>{state.working ? t('继续排队') : t('立即发送')}</button>}
      </div>}
      {state?.queueError && <p role="alert" className="pb-1 text-ui-xs text-qn-danger">{state.queueError}</p>}
      {edit && <section className="flex flex-wrap items-center justify-end gap-1 py-2">
        <textarea autoFocus readOnly={state?.queueBusy} rows={3} aria-label={t('排队消息正文')} value={edit.item.text}
          className="w-full resize-none rounded-md border border-qn-outline-hover bg-transparent p-1.5 text-ui-sm text-qn-text outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover"
          onChange={(event) => setEdit({ ...edit, item: { ...edit.item, text: event.target.value } })}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Escape' && !locked) cancel()
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              void save()
            }
          }} />
        <div className="mr-auto flex min-w-0 flex-wrap gap-1">
          {edit.item.images.map((file, i) => <button type="button" key={i} className={cn(actionClass, 'bg-qn-panel')} disabled={state?.queueBusy}
            aria-label={t('移除图片 {name}', { name: basename(file) })}
            onClick={() => setEdit({ ...edit, item: { ...edit.item, images: edit.item.images.filter((_, j) => j !== i) } })}>
            <ImageIcon size={12} aria-hidden /><span className="max-w-40 truncate">{basename(file)}</span><X size={12} aria-hidden /></button>)}
        </div>
        {stale && <span role="alert" className="text-ui-xs text-qn-warn">{t('队列已变化，请保留修改并重新打开编辑。')}</span>}
        <button type="button" className="qn-button-subtle" disabled={state?.queueBusy} onClick={cancel}>{t('取消')}</button>
        <button type="button" className="qn-button disabled:opacity-40" disabled={locked || stale || !isQueueMessage(edit.item.text, edit.item.images)}
          onClick={() => void save()}>{t('保存')}</button>
      </section>}
      {!edit && items.length > 0 && <ul className="qn-scroll max-h-32 divide-y divide-qn-card-divider overflow-y-auto overscroll-contain border-t border-qn-card-divider">
        {items.map(({ text, images }, index) => editing === index ? (
          <li key={index} aria-current className="flex min-h-8 items-center gap-x-1 px-0.5 py-1">
            <span className="min-w-0 flex-1 truncate text-qn-text">{text || images.map((file) => basename(file)).join(' · ')}</span>
            <Badge>{t('编辑中')}</Badge>
          </li>
        ) : (
          <li key={index} className="flex min-h-8 items-start gap-x-1 px-0.5 py-1">
            <button type="button" aria-expanded={preview === index}
              className="flex min-h-6 min-w-0 flex-1 items-center gap-1.5 rounded-md text-start text-qn-text outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover"
              onClick={() => setPreview(preview === index ? undefined : index)}>
              {text && <span className={cn('min-w-0', preview === index ? 'whitespace-pre-wrap wrap-anywhere' : 'truncate')}>{text}</span>}
              {images.map((file, i) => (
                <span key={i} className="inline-flex max-w-40 shrink-0 items-center gap-1 rounded-md bg-qn-panel px-1.5 py-0.5 text-ui-xs text-qn-muted">
                  <ImageIcon size={12} className="shrink-0" aria-hidden /><span className="truncate">{basename(file)}</span>
                </span>
              ))}
            </button>
            {running && !images.length && isTerminalLiveText(text) && <>
              <button type="button" className={actionClass} disabled={locked || !state?.canSteer}
                data-qn-tip={state?.canSteer ? t('补充到当前一轮') : t('当前无法引导')}
                onClick={() => sendItem(index, 'steer')}><CornerDownRight size={12} aria-hidden />{t('引导')}</button>
              <button type="button" className={actionClass} disabled={locked || !state?.canInsert}
                data-qn-tip={t('打断当前一轮后立即发送')}
                onClick={() => sendItem(index, 'insert')}><ListStart size={12} aria-hidden />{t('插入')}</button>
            </>}
            <Menu>
              <MenuTrigger asChild>
                <IconButton label={t('更多操作')} size="sm" disabled={locked}><MoreHorizontal size={14} aria-hidden /></IconButton>
              </MenuTrigger>
              <MenuContent align="end">
                <MenuItem icon={<Pencil size={14} aria-hidden />} disabled={composerEditing}
                  onSelect={() => onEdit ? onEdit(index) : void startEdit(index)}>{t('重新编辑')}</MenuItem>
                {!images.length && <MenuItem icon={<CornerUpLeft size={14} aria-hidden />} disabled={!!draft || hasAttachments}
                  onSelect={async () => {
                    if (await change(items.filter((_, i) => i !== index))) setDraft(text)
                  }}>{t('取回排队消息')}</MenuItem>}
                {/* 新终端只能预填文字；带图片的消息仍需重新编辑或在原对话发送。 */}
                {!images.length && newThread && newThread.modes.length > 0 && <>
                  <MenuSeparator />
                  {newThread.modes.map((mode) => {
                    const { label, Icon } = newThreadActions[mode]
                    return <MenuItem key={mode} icon={<Icon size={14} aria-hidden />}
                      onSelect={async () => {
                        if (await change(items.filter((_, i) => i !== index))) newThread.open(mode, text)
                      }}>{label}</MenuItem>
                  })}
                  {items.length > 1 && <MenuSeparator />}
                </>}
                {items.length > 1 && <>
                  <MenuItem icon={<ArrowUp size={14} aria-hidden />} disabled={!index}
                    onSelect={() => move(index, index - 1)}>{t('上移排队消息')}</MenuItem>
                  <MenuItem icon={<ArrowDown size={14} aria-hidden />} disabled={index === items.length - 1}
                    onSelect={() => move(index, index + 1)}>{t('下移排队消息')}</MenuItem>
                </>}
              </MenuContent>
            </Menu>
            <IconButton label={t('移除排队消息')} size="sm" disabled={locked}
              onClick={() => void change(items.filter((_, i) => i !== index))}><X size={13} aria-hidden /></IconButton>
          </li>
        ))}
      </ul>}
    </section>
  )
}
