import { t, type TerminalChatController, type TerminalChatState } from '@qn/codex-client'
import { ListPlus, Pencil, X } from 'lucide-react'
import type { RefObject } from 'react'
import './terminalQueue.css'

/** 终端不支持原生引导。只有用户明确点选的普通正文可以等待同一轮结束。 */
export function TerminalQueue({ state, controller, draft, setDraft, disabled }: {
  state: TerminalChatState | null
  controller: RefObject<TerminalChatController | null>
  draft: string
  setDraft: (text: string) => void
  disabled: boolean
}) {
  const queued = state?.queued ?? []
  const canAdd = state?.canQueue && !state.queuePaused && !disabled && draft.trim() && !/^[!/]/u.test(draft.trimStart())
  if (!canAdd && !queued.length) return null
  return (
    <div className="qn-terminal-queue">
      <div>
        <span role="status">{state?.queuePaused
          ? t('排队已暂停，请核对终端后取回草稿。')
          : t('本轮结束后合并发送，离开聊天会暂停。')}</span>
        {canAdd && <button type="button" disabled={state?.sending} onClick={() => {
          if (controller.current?.enqueue?.(draft)) setDraft('')
        }}><ListPlus size={16} aria-hidden />{t('排队')}</button>}
      </div>
      {queued.map((text, index) => (
        <div key={index}>
          <span className="truncate">{text}</span>
          <button type="button" disabled={state?.sending || !!draft || disabled}
            aria-label={t('取回排队消息')} data-qn-tip={t('取回排队消息')}
            onClick={() => {
              if (!controller.current?.removeQueued) return
              controller.current.removeQueued(index)
              setDraft(text)
            }}><Pencil size={15} aria-hidden /></button>
          <button type="button" disabled={state?.sending} aria-label={t('移除排队消息')} data-qn-tip={t('移除排队消息')}
            onClick={() => controller.current?.removeQueued?.(index)}><X size={16} aria-hidden /></button>
        </div>
      ))}
    </div>
  )
}
