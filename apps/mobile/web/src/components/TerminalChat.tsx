import {
  CLAUDE_TERMINAL_COMMANDS, isTerminalChatCommand, agentLabel, createTerminalChat, t, terminalStatusLabel,
  type ItemView, type TerminalChatController, type TerminalChatRpc, type TerminalChatState,
} from '@qn/codex-client'
import type { TermInfo } from '@qn/protocol'
import { ArrowDown, ArrowUp, ImagePlus, Paperclip, Shield, Square, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { groupChatItems } from '../chatGroups'
import { basename } from '../fileLinks'
import { projectRpc } from '../projectApi'
import { errorCode, friendlyError } from '../state'
import { useApp } from '../store'
import type { Project } from '../types'
import { MessageItem, ToolGroup } from './MessageItem'
import { Button, Loading, LoadingIcon, Note } from './ui'
import { useChatScroll } from './useChatScroll'
import { useTerminalDraftInput } from './useTerminalDraftInput'

export type TerminalChatDraft = { text: string; images: string[] }
const emptyDraft: TerminalChatDraft = { text: '', images: [] }
const emptyItems: ItemView[] = []

export function TerminalChat({
  desktopId, project, info, sessionId, visible, ready, terminalWritable, readScreen, draft = emptyDraft, setDraft,
  onTerminal, onUnsupported, uploading, pickImages, pickFiles, enterSends,
}: {
  desktopId: string
  project: Project
  info: TermInfo
  sessionId: string
  visible: boolean
  ready: boolean
  terminalWritable: boolean
  readScreen: () => string[] | null
  draft?: TerminalChatDraft
  setDraft: (update: (current: TerminalChatDraft) => TerminalChatDraft) => void
  onTerminal: () => void
  onUnsupported: () => void
  uploading: boolean
  pickImages?: () => void
  pickFiles?: () => void
  enterSends: boolean
}) {
  const { termId } = info
  const { id, targetId } = project
  const [state, setState] = useState<TerminalChatState | null>(null)
  const hiddenModels = useApp((s) => s.agentSettings?.hiddenModels?.claude)
  const [action, setAction] = useState<'send' | 'stop' | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const controller = useRef<TerminalChatController | null>(null)
  const actionPending = useRef(false)
  const unsupported = useRef(onUnsupported)
  unsupported.current = onUnsupported
  const view = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let active = true
    const request = <T,>(method: 'mobile.term.chatRead' | 'mobile.term.chatInput', params: Record<string, unknown>): Promise<T> =>
      projectRpc<T>({ id, targetId }, method, params, desktopId).catch((error: unknown) => {
        const code = errorCode(error)
        // 旧网关只暴露终端 RPC，目标机也可能仍运行旧版本服务。
        if (active && (['method', 'unknown_method', 'method_not_found', '-32601'].includes(code)
          || (code === 'forbidden' && friendlyError(error, '') === t('该方法不在手机网关白名单内')))) unsupported.current()
        throw error
      })
    const rpc: TerminalChatRpc = {
      read: (params) => request('mobile.term.chatRead', params),
      input: (params) => request('mobile.term.chatInput', params),
    }
    const current = createTerminalChat(rpc, readScreen, (next) => { if (active) setState(next) }, { termId, sessionId })
    controller.current = current
    current.start()
    return () => {
      active = false
      controller.current = null
      current.dispose()
    }
  }, [desktopId, id, targetId, termId, sessionId, readScreen])

  useEffect(() => {
    const current = controller.current
    if (!current) return
    // 切换视图、退到后台或断线时暂停提交，保留同一控制器的历史和滚动位置。
    const updateVisibility = () => current.setVisible?.(visible && ready && !document.hidden)
    updateVisibility()
    document.addEventListener('visibilitychange', updateVisibility)
    return () => document.removeEventListener('visibilitychange', updateVisibility)
  }, [desktopId, id, targetId, termId, sessionId, readScreen, visible, ready])

  useLayoutEffect(() => {
    const focused = document.activeElement
    if (!visible && focused instanceof HTMLElement && view.current?.contains(focused)) focused.blur()
  }, [visible])

  const items = state?.items ?? emptyItems
  const timeline = useMemo(() => groupChatItems(items).map((block) => ({
    ...block, key: block.kind === 'item' ? block.item.id : block.id,
  })), [items])
  const firstId = timeline[0]?.key
  const hasEarlier = state?.hasEarlier === true
  const historyCursor = useMemo(() => hasEarlier ? { turns: firstId ?? sessionId } : null, [hasEarlier, firstId, sessionId])
  const blocked = state?.blocked || info.status?.state === 'blocked'
  const working = state?.working === true
  const progress = ready && working && !blocked ? t('运行中') : null
  const {
    scrollRef, contentRef, firstVisible, lastVisible, historyLoading, historyError,
    updateScroll, showEarlier, showNewer, jumpToLatest,
  } = useChatScroll({
    chatKey: sessionId, timeline, historyCursor, approvalCount: blocked ? 1 : 0,
    progress, interrupted: false, turnError: state?.error ?? undefined, pendingSteerCount: 0,
    loadEarlierHistory: async (beforeApply) => {
      if (!controller.current) return
      beforeApply()
      await controller.current.earlier()
    },
  })
  const canInput = visible && ready && terminalWritable && !blocked
  const canSend = canInput && state?.writable && !action && !working && !state?.sending && !uploading && Boolean(draft.text.trim() || draft.images.length)

  async function submit(shortcut?: string) {
    const current = controller.current
    if (!current || document.hidden || actionPending.current) return
    if (shortcut ? !canInput || !state?.writable || working || uploading : !canSend) return
    actionPending.current = true
    setAction('send')
    setActionError(null)
    try {
      const text = shortcut ?? draft.text
      const sent = await current.send(text, !shortcut && draft.images.length ? draft.images : undefined)
      if (controller.current !== current) return
      if (isTerminalChatCommand(text.trim()) && (shortcut || !draft.images.length)) onTerminal()
      if (sent && !shortcut) {
        setDraft((latest) => ({
          text: latest.text === draft.text ? '' : latest.text,
          images: latest.images.filter((path) => !draft.images.includes(path)),
        }))
        if (controller.current === current) jumpToLatest()
      }
    } catch (error) {
      if (controller.current === current) setActionError(friendlyError(error, t('发送失败')))
    } finally {
      if (controller.current === current) setAction(null)
      actionPending.current = false
    }
  }

  async function stop() {
    const current = controller.current
    if (!current || !canInput || !working || document.hidden || actionPending.current) return
    actionPending.current = true
    setAction('stop')
    setActionError(null)
    try {
      await current.stop()
    } catch (error) {
      if (controller.current === current) setActionError(friendlyError(error, t('无法中断当前轮次')))
    } finally {
      if (controller.current === current) setAction(null)
      actionPending.current = false
    }
  }

  const { input, onKeyDown } = useTerminalDraftInput(draft.text, true, enterSends, submit)

  function quote(text: string) {
    setDraft((current) => ({ ...current, text: [current.text, text].filter(Boolean).join('\n\n') }))
  }
  const terminalMessage = terminalStatusLabel(info.status)
  const blockedMessage = info.status?.state === 'blocked' ? terminalMessage : state?.notice
  const name = info.agent ? agentLabel(info.agent.kind) : undefined

  return (
    <div ref={view} className="qn-terminal-chat" inert={!visible} data-covered={visible ? undefined : ''}>
      <div ref={scrollRef} className="qn-body qn-scroll" aria-label={t('终端聊天')} onScroll={updateScroll}>
        <div ref={contentRef} className="space-y-4">
          {(firstVisible > 0 || hasEarlier) && <Button variant="ghost" className="mx-auto flex"
            disabled={historyLoading || (!ready && firstVisible === 0)} onClick={() => void showEarlier()}>
            {historyLoading ? t('正在加载更早消息…') : t('查看更早消息')}
          </Button>}
          {historyError && <Note message={historyError} tone="error" />}
          {timeline.slice(firstVisible, lastVisible).map((entry) => (
            <div key={entry.key} data-chat-entry={entry.key}>
              {entry.kind === 'item'
                ? <MessageItem item={entry.item} onQuote={quote} agentName={name}
                  showStreamingDots={entry.item.kind === 'agent' && entry.item.streaming} />
                : <ToolGroup items={entry.items} onQuote={quote} />}
            </div>
          ))}
          {lastVisible < timeline.length && <div className="flex justify-center gap-2">
            <Button variant="ghost" onClick={showNewer}>{t('查看较新消息')}</Button>
            <Button variant="ghost" aria-label={t('回到最新消息')} onClick={jumpToLatest}><ArrowDown size={18} aria-hidden /></Button>
          </div>}
          {ready && (!state || state.loading) && <Loading text={t('正在加载…')} />}
          {progress && <Loading text={progress} />}
          {(actionError || state?.error || info.status?.state === 'error' && terminalMessage) && (
            <Note message={actionError || state?.error || terminalMessage || ''} tone="error" actionLabel={t('转到终端')} onAction={onTerminal} />
          )}
          {ready && state && !state.loading && !items.length && !working && !blocked && !state.error && !state.notice && (
            <p className="py-4 text-center text-sm text-qn-muted">{t('发送消息开始对话。')}</p>
          )}
        </div>
      </div>
      <footer>
        {blocked
          ? <Note tone="warn" message={blockedMessage || t('请在终端处理等待中的操作。')} actionLabel={t('转到终端')} onAction={onTerminal} />
          : state?.notice && <Note message={state.notice} actionLabel={t('转到终端')} onAction={onTerminal} />}
        {draft.images.length > 0 && <div className="mb-1 flex flex-wrap gap-1">
          {draft.images.map((path) => <Button key={path} variant="ghost" className="qn-terminal-chat-attachment"
            aria-label={t('移除图片 {name}', { name: basename(path) })} onClick={() => setDraft((current) => ({
              ...current, images: current.images.filter((image) => image !== path),
            }))}>
            <span className="truncate">{basename(path)}</span><X size={14} aria-hidden />
          </Button>)}
        </div>}
        {draft.text.startsWith('/') && !draft.images.length && <div className="flex gap-1 overflow-x-auto">
          {CLAUDE_TERMINAL_COMMANDS.filter((name) => ('/' + name).startsWith(draft.text)).map((name) =>
            <Button key={name} variant="ghost" onClick={() => {
              setDraft((current) => ({ ...current, text: '/' + name + ' ' }))
              input.current?.focus()
            }}>/{name}</Button>)}
        </div>}
        <div className="qn-composer qn-terminal-composer">
          <textarea ref={input} className="qn-textarea" rows={1} aria-label={t('消息')} placeholder={t('输入消息')}
            value={draft.text} enterKeyHint={enterSends ? 'send' : 'enter'}
            onChange={(event) => { const text = event.target.value; setDraft((current) => ({ ...current, text })) }}
            onKeyDown={onKeyDown} />
          <div className="qn-composer-actions">
            <Button variant="ghost" aria-label={t('切换模型')} disabled={!canInput || !state?.writable || working || uploading || !!action}
              onClick={() => void submit('/model')}>
              <span className="max-w-[26vw] truncate">{state?.model && !hiddenModels?.includes(state.model) ? state.model : t('模型')}</span>
            </Button>
            <Button variant="ghost" className="qn-icon-button" aria-label={t('权限设置')} disabled={!canInput || !state?.writable || working || uploading || !!action}
              onClick={() => void submit('/permissions')}><Shield size={18} aria-hidden /></Button>
            {pickFiles && <Button variant="ghost" className="qn-icon-button" aria-label={t('上传文件')} disabled={!canInput || uploading} onClick={pickFiles}>
              <Paperclip size={18} aria-hidden />
            </Button>}
            {pickImages && <Button variant="ghost" className="qn-icon-button" aria-label={uploading ? t('正在上传附件…') : t('上传图片')}
              aria-busy={uploading} disabled={!canInput || uploading} onClick={pickImages}>
              {uploading ? <LoadingIcon size={16} /> : <ImagePlus size={20} aria-hidden />}
            </Button>}
            {working && !blocked
              ? <Button variant="ghost" className="qn-stop-button" aria-label={t('停止运行')} disabled={!canInput || !!action} onClick={() => void stop()}>
                {action === 'stop' ? <LoadingIcon size={16} /> : <Square size={16} fill="currentColor" aria-hidden />}
              </Button>
              : <Button variant="primary" className="qn-send-button" aria-label={action === 'send' || state?.sending ? t('发送中') : t('发送')}
                aria-busy={action === 'send' || state?.sending} disabled={!canSend} onClick={() => void submit()}>
                {action === 'send' || state?.sending ? <LoadingIcon size={16} /> : <ArrowUp size={18} strokeWidth={2.5} aria-hidden />}
              </Button>}
          </div>
        </div>
      </footer>
    </div>
  )
}
