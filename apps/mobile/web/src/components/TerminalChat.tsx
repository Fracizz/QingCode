import { TerminalQueue } from '../../../../desktop/src/renderer/src/features/terminal/TerminalQueue'
import { TerminalCommandPanel } from '../../../../desktop/src/renderer/src/features/terminal/TerminalCommandPanel'
import { ChatLibrary } from '../../../../desktop/src/renderer/src/features/composer/ChatLibrary'
import { appendLibraryQuote } from '@qn/codex-client'
import { registerBackHandler } from '../workspace'
import { copyWithFeedback } from '../clipboard'
import { ChatFind } from '../../../../desktop/src/renderer/src/components/ChatFind'
import { appendDictation } from '@qn/codex-client/browser/voice'
import { DictationButton } from './DictationButton'
import {
  CLAUDE_TERMINAL_COMMANDS, isTerminalChatCommand, agentLabel, agentPlaceholder, applyMention, createTerminalChat,
  joinDraftQuotes, mentionToken, t, terminalCommandNotice, terminalStatusLabel,
  terminalPermissionModes, terminalPermissionLabel, terminalPermissionHint,
  type ItemView, type TerminalChatController, type TerminalChatRpc, type TerminalChatState,
} from '@qn/codex-client'
import type { TermInfo } from '@qn/protocol'
import { ArrowDown, ArrowUp, ImagePlus, Paperclip, Settings2, SquareTerminal, Square, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { groupChatItems } from '../chatGroups'
import { basename } from '../fileLinks'
import { projectRpc } from '../projectApi'
import { errorCode, friendlyError } from '../state'
import { AccessOptionRow, AccessTrigger } from './AccessModePicker'
import { ModelPicker } from './ModelSheet'
import { toast } from '../toast'
import type { Project } from '../types'
import { MessageItem, ToolGroup } from './MessageItem'
import { Button, Dialog, Loading, LoadingIcon, Note, SheetAction } from './ui'
import { useChatScroll } from './useChatScroll'
import { useFileSuggestions } from './useFileSuggestions'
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
  const [action, setAction] = useState<'send' | 'stop' | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [caret, setCaret] = useState<number | null>(null)
  const [composing, setComposing] = useState(false)
  const [permissionsOpen, setPermissionsOpen] = useState(false)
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
    updateScroll, showEarlier, showNewer, jumpToLatest, jumpToEntry,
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
  const canCommand = canInput && state?.writable && !working && !uploading && !action && !state.sending
  const sendingMessage = action === 'send' || (state?.sending && !state.permissionTarget)
  useEffect(() => { if (!canCommand) setPermissionsOpen(false) }, [canCommand])
  const command = !draft.images.length && isTerminalChatCommand(draft.text.trim(), !!state?.modelIds, !!state?.effortPicker)
  const matchingCommands = draft.text.startsWith('/') && !draft.images.length
    ? CLAUDE_TERMINAL_COMMANDS.filter((name) => ('/' + name).startsWith(draft.text) &&
      isTerminalChatCommand('/' + name, !!state?.modelIds, !!state?.effortPicker))
    : []
  const unsupportedCommand = !command && /^[!/]/u.test(draft.text.trimStart())
  const canSend = !unsupportedCommand && !composing && canInput && state?.writable && !action && !working && !state?.sending && !uploading && Boolean(draft.text.trim() || draft.images.length)

  async function submit(shortcut?: string) {
    const current = controller.current
    if (!current || document.hidden || actionPending.current) return
    if (shortcut ? !canCommand : !canSend) return
    actionPending.current = true
    setAction('send')
    setActionError(null)
    try {
      const text = shortcut ?? draft.text
      const sent = shortcut || command
        ? await current.send(text, undefined)
        : await current.send(text, draft.images.length ? draft.images : undefined, () => {
          // 延迟回执只清本次发送的草稿，期间即使改回相同文字也保留用户的新输入。
          if (controller.current === current) setDraft((latest) => latest === draft ? emptyDraft : latest)
        })
      if (controller.current !== current) return
      // 支持原生选择的服务会回读面板或命令结果，避免同时提示用户转去终端。
      const inline = state?.commandPicker && (text.trim() === '/effort' || text.trim().startsWith('/model '))
      if (sent && (shortcut || command) && !inline) toast(terminalCommandNotice(text))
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

  const mention = canInput && !composing && caret !== null ? mentionToken(draft.text, caret) : null
  const suggestions = useFileSuggestions(project, mention?.query, selectFile, () => setCaret(null), desktopId)
  const { input, onKeyDown } = useTerminalDraftInput(draft.text, visible, enterSends, async () => {
    // Android 软键盘可能只发 beforeinput，不应在选候选项时提交草稿。
    if (!suggestions.choose()) await submit()
  })

  function selectFile(path: string) {
    if (!mention) return
    if (/[\x00-\x1f\x7f]/.test(path)) {
      toast(t('附件路径包含无法安全粘贴的字符'), { tone: 'error' })
      return
    }
    const next = applyMention(draft.text, mention, path)
    setDraft((current) => ({ ...current, text: next.value }))
    setCaret(null)
    input.current?.focus()
    requestAnimationFrame(() => input.current?.setSelectionRange(next.caret, next.caret))
  }

  function quote(text: string) {
    // 引文本身可能就是 /model 等命令，逐行标注，避免误当作本地命令提交。
    const block = joinDraftQuotes([{ quote: text, comment: '' }], '', [])
    setDraft((current) => ({ ...current, text: [block, current.text].filter(Boolean).join('\n\n') }))
    input.current?.focus()
  }
  const terminalMessage = terminalStatusLabel(info.status)
  const blockedMessage = info.status?.state === 'blocked' ? terminalMessage : state?.notice
  const name = info.agent ? agentLabel(info.agent.kind) : undefined

  return (
    <div ref={view} data-chat-find-scope="" className="qn-terminal-chat" inert={!visible} data-covered={visible ? undefined : ''}>
      <ChatFind registerBackHandler={registerBackHandler} chatKey={sessionId} visible={visible} items={items} entries={timeline} scrollRef={scrollRef}
        tools={<ChatLibrary key={sessionId} desktopId={desktopId} targetId={targetId} cwd={project.path} items={items}
          registerBackHandler={registerBackHandler} onCopy={(value, from) => copyWithFeedback(value, { from })}
          onInsert={(quote) => setDraft((current) => ({ ...current, text: appendLibraryQuote(current.text, quote) }))} />}
        cursor={state?.historyBefore} loadEarlier={async () => { await controller.current?.earlier() }} onJump={jumpToEntry}>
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
          {ready && state && !state.loading && !items.length && !working && !blocked && !state.error && !state.notice && !state.picker && (
            <p className="py-4 text-center text-sm text-qn-muted">{t('发送消息开始对话。')}</p>
          )}
        </div>
      </div>
      </ChatFind>
      <footer>
        {suggestions.menu}
        <TerminalQueue state={state} controller={controller} draft={draft.text}
          disabled={!canInput || uploading || composing || !!action || !!draft.images.length}
          setDraft={(text) => { setDraft((current) => ({ ...current, text })); input.current?.focus() }} />
        {state?.permissionTarget && <Loading text={t('正在切换到「{mode}」…', { mode: terminalPermissionLabel(state.permissionTarget) })} />}
        {!blocked && state?.commandNotice && <p role="status" className="mb-1 break-words text-sm text-qn-muted">{state.commandNotice}</p>}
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
        {unsupportedCommand && !matchingCommands.length && !blocked && !state?.notice && <Note message={t('请在终端中输入命令。')}
          actionLabel={t('转到终端')} onAction={onTerminal} />}
        {matchingCommands.length > 0 && <div className="flex gap-1 overflow-x-auto">
          {matchingCommands.map((name) =>
            <Button key={name} variant="ghost" onClick={() => {
              setDraft((current) => ({ ...current, text: '/' + name + ' ' }))
              input.current?.focus()
            }}>/{name}</Button>)}
        </div>}
        {!blocked && <TerminalCommandPanel state={state} controller={controller}
          disabled={!canInput || uploading || composing || !!action} />}
        <div className="qn-composer qn-terminal-chat-composer">
          <textarea ref={input} className="qn-textarea" rows={1} aria-label={t('消息')} placeholder={agentPlaceholder('claude')}
            value={draft.text} enterKeyHint={enterSends ? 'send' : 'enter'}
            onChange={(event) => {
              const { value, selectionStart } = event.currentTarget
              setCaret(selectionStart)
              setDraft((current) => ({ ...current, text: value }))
            }}
            onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
            onBlur={() => { setCaret(null); setComposing(false) }}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onKeyDown={(event) => {
              if (composing || event.nativeEvent.isComposing || event.keyCode === 229) return
              if (!suggestions.onKeyDown(event)) onKeyDown(event)
            }} />
          <div className="qn-composer-toolbar">
            <div className="qn-composer-tools">
              <AccessTrigger mode={state?.permissionMode} label={t('权限设置')} open={permissionsOpen}
                description={state?.permissionMode && terminalPermissionLabel(state.permissionMode)}
                disabled={!canCommand} onClick={() => setPermissionsOpen(true)} />
              <ModelPicker targetId={targetId} agent="claude" terminal={{
                model: state?.model, modelIds: !!state?.modelIds, effort: state?.effort,
                effortPicker: !!state?.effortPicker, commandPicker: !!state?.commandPicker,
                fastMode: state?.fastMode, fastModeCommand: state?.fastModeCommand,
                disabled: !canCommand, send: submit,
                setOption: async (setting) => {
                  const current = controller.current
                  if (!current || !state?.model || !canCommand || document.hidden || actionPending.current) return
                  setActionError(null)
                  const sent = await current.setModelOption(state.model, setting)
                  if (sent && 'fastMode' in setting && current === controller.current) toast(terminalCommandNotice('/fast'))
                },
              }} />
            </div>
            <div className="qn-composer-actions">
              {canInput && !action && !composing && !uploading && <DictationButton key={sessionId}
                onInsert={(text) => setDraft((latest) => ({ ...latest, text: appendDictation(latest.text, text) }))} />}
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
                : <Button variant="primary" className="qn-send-button" aria-label={sendingMessage ? t('发送中') : t('发送')}
                  aria-busy={sendingMessage} disabled={!canSend} onClick={() => void submit()}>
                  {sendingMessage ? <LoadingIcon size={16} /> : <ArrowUp size={18} strokeWidth={2.5} aria-hidden />}
                </Button>}
            </div>
          </div>
        </div>
      </footer>
      {permissionsOpen && canCommand && <Dialog title={t('权限设置')} onClose={() => setPermissionsOpen(false)}>
        <div className="qn-sheet-options gap-2">
          {state.canCyclePermission ? terminalPermissionModes.map((mode) => (
            <AccessOptionRow key={mode} mode={mode} label={terminalPermissionLabel(mode)}
              hint={terminalPermissionHint(mode)} selected={state.permissionMode === mode}
              onClick={async () => {
                setPermissionsOpen(false)
                const chat = controller.current
                if (!chat || state.permissionMode === mode || actionPending.current) return
                setActionError(null)
                if (await chat.setPermissionMode(mode) && controller.current === chat) {
                  toast(t('权限模式已切换为{mode}', { mode: terminalPermissionLabel(mode) }))
                }
              }} />
          )) : <SheetAction icon={SquareTerminal} onClick={() => {
            setPermissionsOpen(false)
            onTerminal()
          }}>{t('请在终端中切换权限模式')}</SheetAction>}
          <SheetAction icon={Settings2} onClick={() => {
            setPermissionsOpen(false)
            void submit('/permissions')
          }}>{t('管理权限规则')}</SheetAction>
        </div>
      </Dialog>}
    </div>
  )
}
