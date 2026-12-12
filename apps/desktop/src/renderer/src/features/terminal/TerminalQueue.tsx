import { basename, isQueueMessage, isTerminalLiveText, t, type TerminalChatController, type TerminalChatState, type TerminalQueueItem } from '@qn/codex-client'
import { ArrowDown, ArrowUp, CornerUpLeft, ListPlus, Pencil, X } from 'lucide-react'
import { useState, type RefObject } from 'react'
import './terminalQueue.css'

type Edit = { index: number; version: string; item: TerminalQueueItem }

export function TerminalQueue({ state, controller, draft, canAdd, hasAttachments, onSend, setDraft, disabled }: {
  state: TerminalChatState | null
  controller: RefObject<TerminalChatController | null>
  draft: string
  canAdd: boolean
  hasAttachments: boolean
  onSend: (mode: 'queue' | 'steer' | 'insert') => void
  setDraft: (text: string) => void
  disabled: boolean
}) {
  const [edit, setEdit] = useState<Edit>()
  const [preview, setPreview] = useState<number>()
  const items = state?.queueItems ?? []
  const version = state?.queueVersion
  const locked = !!(state?.sending || state?.queueBusy || disabled)
  const live = !hasAttachments && !disabled && isTerminalLiveText(draft) && (state?.canSteer || state?.canInsert)
  if (!canAdd && !live && !items.length && !edit && !state?.queueError) return null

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
  return (
    <div className="qn-terminal-queue">
      {state?.queueError && <p role="alert">{state.queueError}</p>}
      {!edit && <div>
        <span role="status">{state?.queueUnverified ? t('上次排队消息可能已送达。请先在终端核对，删除或修改后再发送。')
          : state?.queueBusy ? t('正在同步队列…') : state?.queuePaused
          ? t('本端未安排发送，请核对终端。') : canAdd || items.length ? t('本轮结束后合并发送，离开聊天会暂停。') : null}</span>
        {state?.queuePaused && !state.queueUnverified && items.length > 0 && <button type="button"
          disabled={locked || !state.writable || state.blocked || (state.working && !state.canQueue)}
          onClick={() => void controller.current?.sendQueue?.()}>{state.working ? t('继续排队') : t('立即发送')}</button>}
        {live && state?.canSteer && <button type="button" disabled={locked} onClick={() => onSend('steer')}>{t('引导')}</button>}
        {live && state?.canInsert && <button type="button" disabled={locked} onClick={() => onSend('insert')}
          data-qn-tip={t('停止本轮后发送')}>{t('插入')}</button>}
        {canAdd && <button type="button" disabled={locked} onClick={() => onSend('queue')}>
          <ListPlus size={16} aria-hidden />{t('排队')}</button>}
      </div>}
      {edit && <section className="qn-terminal-queue-edit">
        <textarea autoFocus readOnly={state?.queueBusy} rows={3} aria-label={t('排队消息正文')} value={edit.item.text}
          onChange={(event) => setEdit({ ...edit, item: { ...edit.item, text: event.target.value } })}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Escape' && !locked) cancel()
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              void save()
            }
          }} />
        {edit.item.images.map((file, i) => <button type="button" key={i} disabled={state?.queueBusy} aria-label={t('移除图片 {name}', { name: basename(file) })}
          onClick={() => setEdit({ ...edit, item: { ...edit.item, images: edit.item.images.filter((_, j) => j !== i) } })}>
          {basename(file)}<X size={14} aria-hidden /></button>)}
        {stale && <span role="alert">{t('队列已变化，请保留修改并重新打开编辑。')}</span>}
        <button type="button" disabled={state?.queueBusy} onClick={cancel}>{t('取消')}</button>
        <button type="button" disabled={locked || stale || !isQueueMessage(edit.item.text, edit.item.images)}
          onClick={() => void save()}>{t('保存')}</button>
      </section>}
      {!edit && items.map(({ text, images }, index) => (
        <div key={index}>
          <button type="button" className="qn-terminal-queue-preview" aria-expanded={preview === index}
            onClick={() => setPreview(preview === index ? undefined : index)}>
            <span>{[text, ...images.map((file) => basename(file))].filter(Boolean).join(' · ')}</span>
          </button>
          {items.length > 1 && <>
            <button type="button" disabled={locked || !index} aria-label={t('上移排队消息')} data-qn-tip={t('上移排队消息')}
              onClick={() => move(index, index - 1)}><ArrowUp size={15} aria-hidden /></button>
            <button type="button" disabled={locked || index === items.length - 1} aria-label={t('下移排队消息')} data-qn-tip={t('下移排队消息')}
              onClick={() => move(index, index + 1)}><ArrowDown size={15} aria-hidden /></button>
          </>}
          {!images.length && <button type="button" disabled={locked || !!draft || hasAttachments} aria-label={t('取回排队消息')} data-qn-tip={t('取回排队消息')}
            onClick={async () => {
              if (await change(items.filter((_, i) => i !== index))) setDraft(text)
            }}><CornerUpLeft size={15} aria-hidden /></button>}
          <button type="button" disabled={locked} aria-label={t('重新编辑')} data-qn-tip={t('重新编辑')}
            onClick={() => void startEdit(index)}><Pencil size={15} aria-hidden /></button>
          <button type="button" disabled={locked} aria-label={t('移除排队消息')} data-qn-tip={t('移除排队消息')}
            onClick={() => void change(items.filter((_, i) => i !== index))}><X size={16} aria-hidden /></button>
        </div>
      ))}
    </div>
  )
}
