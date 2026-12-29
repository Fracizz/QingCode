import { t, terminalThreadStatus } from '@qn/codex-client'
import { PanelRightClose, Plus, X } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { ResizeHandle } from '../../components/ResizeHandle'
import { ChatSideHeader } from '../../components/ChatLayout'
import { SideChatTabs, type SideChatCloseTarget } from '../../components/SideChatTabs'
import { ErrorNote, IconButton, Modal, Spinner } from '../../components/ui'
import { SIDE_CHAT_DEFAULT_WIDTH, sideChatLayout } from '../../lib/layout'
import { useTargets } from '../../store/targets'
import { useAgentTerminals } from './agentTerminals'
import { currentTerminalSideKey, terminalSideKeys, useTerminalSideChats } from './terminalSideChats'
import TerminalView from './TerminalView'

/** Claude 终端聊天的侧边对话面板：外观与主聊侧聊一致，内容是分支终端的聊天视图，可切到终端查看。 */
export function TerminalSideChatPanel({ owner, visible, onAdd }: { owner: string; visible: boolean; onAdd?: () => void }) {
  const chats = useTerminalSideChats((state) => state.chats)
  const chatKey = useTerminalSideChats((state) => currentTerminalSideKey(state, owner))
  const chat = chats[chatKey]
  const keys = terminalSideKeys(chats, owner)
  const statuses = useAgentTerminals(useShallow((state) => keys.map((key) => {
    const { targetId, info } = chats[key]!
    // 选中的侧聊就在眼前，不再提示有新结果。
    return info ? terminalThreadStatus(state.status[targetId]?.[info.termId], key === chatKey || state.seen[targetId]?.[info.termId]) : null
  })))
  const ready = useTargets((state) => chat ? state.states[chat.targetId]?.state === 'ready' : false)
  const panelRef = useRef<HTMLElement>(null)
  const [actionsHost, setActionsHost] = useState<HTMLDivElement | null>(null)
  const [chatToolsHost, setChatToolsHost] = useState<HTMLDivElement | null>(null)
  const [preferredWidth, setPreferredWidth] = useState(SIDE_CHAT_DEFAULT_WIDTH)
  const [availableWidth, setAvailableWidth] = useState(SIDE_CHAT_DEFAULT_WIDTH + 48)
  const [confirmEnd, setConfirmEnd] = useState<SideChatCloseTarget>()
  useLayoutEffect(() => setConfirmEnd(undefined), [chatKey])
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
  const end = async (key: string) => {
    setEnding(true)
    try {
      await useTerminalSideChats.getState().end(key)
    } finally {
      setEnding(false)
      setConfirmEnd(undefined)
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
      <ChatSideHeader title={t('分支对话')} subtitle={<>
        <span className="shrink-0">Claude</span>
        <span aria-hidden>·</span>
        <span className="truncate">{t('分支对话')}</span>
      </>} tools={<>
          <div ref={setActionsHost} className="flex shrink-0 items-center empty:hidden" />
          <div ref={setChatToolsHost} className="flex shrink-0 items-center empty:hidden" />
          {onAdd && <IconButton label={t('新建侧边对话')} tooltipSide="bottom" onClick={onAdd}>
            <Plus size={16} />
          </IconButton>}
          <IconButton label={t('收起侧边对话')} tooltipSide="bottom" onClick={() => useTerminalSideChats.getState().collapse(owner)}>
            <PanelRightClose size={16} />
          </IconButton>
          {keys.length === 1 && <IconButton label={t('关闭分支对话')} tooltipSide="bottom" danger
            disabled={ending || chat.opening} onClick={() => setConfirmEnd({ key: chatKey })}>
            <X size={16} />
          </IconButton>}
      </>} />
      <SideChatTabs activeKey={chatKey} onClose={setConfirmEnd} onSelect={(key) => useTerminalSideChats.getState().select(key)}
        tabs={keys.map((key, index) => ({ key, closeDisabled: ending || chats[key]!.opening, title: chats[key]!.label?.split('\n')[0] || null, status: statuses[index] ?? null }))} />
      <div className="relative min-h-0 flex-1">
        {chat.opening && <div className="flex h-full items-center justify-center"><Spinner label={t('正在创建分支对话…')} /></div>}
        {chat.error && <ErrorNote className="m-4" message={chat.error} />}
        {keys.map((key) => {
          const { info, targetId, cwd, seed, awaitingSend } = chats[key]!
          const selected = key === chatKey
          // 移来的消息要等 CLI 就绪才能发出，切到别的侧聊后先在背后保持挂载。
          return info && (selected || awaitingSend) && (
            <div key={info.termId} className={selected ? 'contents' : 'pointer-events-none absolute inset-0 opacity-0'} inert={!selected} aria-hidden={!selected}>
              <TerminalView targetId={targetId} cwd={cwd} info={info} ready={ready}
                visible={visible} focused={visible && selected} actionsHost={selected ? actionsHost : null} chatToolsHost={selected ? chatToolsHost : null}
                initialView="chat" chatSeed={seed} sideChat={false} compactChat />
            </div>
          )
        })}
      </div>
      {confirmEnd && chats[confirmEnd.key] && (
        <Modal title={t('关闭分支对话？')} onClose={() => setConfirmEnd(undefined)}
          description={<>{confirmEnd.name && <span className="block truncate">{confirmEnd.name}</span>}
            {t('分支终端将关闭。分支对话会保留在对话列表中，之后可以继续。')}</>}
          width="max-w-md" bodyClassName="hidden" children={null}
          footer={(
            <div className="flex justify-end gap-2">
              <button type="button" className="qn-button-subtle" onClick={() => setConfirmEnd(undefined)}>{t('取消')}</button>
              <button type="button" className="qn-button" disabled={ending || chats[confirmEnd.key]?.opening} onClick={() => void end(confirmEnd.key)}>{t('关闭分支对话')}</button>
            </div>
          )} />
      )}
    </aside>
  )
}
