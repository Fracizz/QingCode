import { t } from '@qn/codex-client'
import { MessagesSquare, PanelRightClose, X } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { ResizeHandle } from '../../components/ResizeHandle'
import { ErrorNote, IconButton, Modal, Spinner } from '../../components/ui'
import { SIDE_CHAT_DEFAULT_WIDTH, sideChatLayout } from '../../lib/layout'
import { useTargets } from '../../store/targets'
import { useTerminalSideChats } from './terminalSideChats'
import TerminalView from './TerminalView'

/** Claude 终端聊天的侧边对话面板：外观与主聊侧聊一致，内容是分支终端的聊天视图，可切到终端查看。 */
export function TerminalSideChatPanel({ owner, visible }: { owner: string; visible: boolean }) {
  const chat = useTerminalSideChats((state) => state.chats[owner])
  const ready = useTargets((state) => chat ? state.states[chat.targetId]?.state === 'ready' : false)
  const panelRef = useRef<HTMLElement>(null)
  const [actionsHost, setActionsHost] = useState<HTMLDivElement | null>(null)
  const [preferredWidth, setPreferredWidth] = useState(SIDE_CHAT_DEFAULT_WIDTH)
  const [availableWidth, setAvailableWidth] = useState(SIDE_CHAT_DEFAULT_WIDTH + 48)
  const [confirmEnd, setConfirmEnd] = useState(false)
  const [ending, setEnding] = useState(false)
  const { docked, min, max, width } = sideChatLayout(preferredWidth, availableWidth)
  const open = !!chat?.open

  useLayoutEffect(() => {
    // 与主聊侧聊相同：按终端聊天区的实际宽度决定并排还是浮层。
    const container = panelRef.current?.parentElement
    if (!open || !visible || !container) return
    const measure = () => {
      const next = container.clientWidth
      if (next > 0) setAvailableWidth(next)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return () => observer.disconnect()
  }, [open, visible])

  if (!chat || !open) return null
  const end = async () => {
    setEnding(true)
    try {
      await useTerminalSideChats.getState().end(owner)
    } finally {
      setEnding(false)
      setConfirmEnd(false)
    }
  }

  return (
    <aside ref={panelRef} aria-label={t('侧边对话')}
      className={`${visible ? 'flex' : 'hidden'} ${docked ? 'relative' : 'absolute inset-y-0 right-0 shadow-[var(--qn-shadow-dialog)]'} qn-side-chat z-20 min-h-0 max-w-full shrink-0 flex-col border-l border-qn-border bg-qn-bg [container-type:size]`}
      style={{ width }}>
      {max > min && (
        <ResizeHandle orientation="vertical" direction={-1} value={width} min={min} max={max}
          onChange={setPreferredWidth} onReset={() => setPreferredWidth(SIDE_CHAT_DEFAULT_WIDTH)}
          label={t('调整侧边对话宽度（双击复位）')} className="absolute inset-y-0 -left-[5px]" />
      )}
      <header className="flex h-11 shrink-0 items-center gap-2 px-4 @max-[28rem]:gap-1 @max-[28rem]:px-2">
        <MessagesSquare size={16} strokeWidth={1.75} className="shrink-0 text-qn-muted" aria-hidden />
        <div className="min-w-0 flex-1 leading-4">
          <h2 className="truncate text-ui-md font-medium text-qn-text">{t('分支对话')}</h2>
          <div className="flex min-w-0 items-center gap-1.5 text-ui-xs text-qn-muted">
            <span className="shrink-0">Claude</span>
            <span aria-hidden>·</span>
            <span className="truncate">{t('终端分支')}</span>
          </div>
        </div>
        {/* 聊天 / 终端 / 双窗切换与终端操作由视图挂到这里。 */}
        <div ref={setActionsHost} className="flex min-w-0 items-center gap-1 overflow-hidden" />
        <div className="qn-toolbar qn-chat-tools flex shrink-0 items-center gap-0.5 rounded-xl bg-qn-panel p-0.5">
          <IconButton label={t('收起侧边对话')} tooltipSide="bottom" onClick={() => useTerminalSideChats.getState().collapse(owner)}>
            <PanelRightClose size={16} />
          </IconButton>
          <IconButton label={t('关闭分支对话')} tooltipSide="bottom" danger disabled={ending || chat.opening} onClick={() => setConfirmEnd(true)}>
            <X size={16} />
          </IconButton>
        </div>
      </header>
      <div className="relative min-h-0 flex-1">
        {chat.opening && <div className="flex h-full items-center justify-center"><Spinner label={t('正在创建分支对话…')} /></div>}
        {chat.error && <ErrorNote className="m-4" message={chat.error} />}
        {chat.info && (
          <TerminalView key={chat.info.termId} targetId={chat.targetId} cwd={chat.cwd} info={chat.info} ready={ready}
            visible={visible} focused={visible} actionsHost={actionsHost} initialView="chat" chatSeed={chat.seed} sideChat={false} />
        )}
      </div>
      {confirmEnd && (
        <Modal title={t('关闭分支对话？')} onClose={() => setConfirmEnd(false)}
          description={t('分支终端将关闭，分支会话保留在会话列表中，可之后继续。')}
          width="max-w-md" bodyClassName="hidden" children={null}
          footer={(
            <div className="flex justify-end gap-2">
              <button type="button" className="qn-button-subtle" onClick={() => setConfirmEnd(false)}>{t('取消')}</button>
              <button type="button" className="qn-button" disabled={ending} onClick={() => void end()}>{t('关闭分支对话')}</button>
            </div>
          )} />
      )}
    </aside>
  )
}
