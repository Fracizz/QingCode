import { TerminalDeliveryStatus, TerminalLive } from '../../../../desktop/src/renderer/src/features/terminal/TerminalLive'
import { subscribeTerminalEvents } from '../terminalEvents'
import { TerminalQueue } from '../../../../desktop/src/renderer/src/features/terminal/TerminalQueue'
import { useTerminalHistory } from '../../../../desktop/src/renderer/src/features/terminal/TerminalHistoryActions'
import { TerminalCommandPanel } from '../../../../desktop/src/renderer/src/features/terminal/TerminalCommandPanel'
import { registerBackHandler } from '../workspace'
import { ChatFind } from '../../../../desktop/src/renderer/src/components/ChatFind'
import { ImagePreviewGroup, ImageThumbnail } from './ImageThumbnail'
import { InputHistoryDialog } from './InputHistoryDialog'
import {
  isTerminalComposerCommand, isTerminalChatSkill, agentLabel, agentPlaceholder, applyMention, createTerminalChat,
  inputHistory, inputHistoryDirection, stepInputHistory, splitDraftQuotes, type InputHistoryPosition,
  isQueueMessage, joinDraftQuotes, mentionToken, t, terminalChatTimeline, terminalCommandNotice, terminalStatusLabel,
  terminalPermissionModes, terminalPermissionLabel, terminalPermissionHint,
  type ItemView, type TerminalChatController, type TerminalChatRpc, type TerminalChatState,
} from '@qn/codex-client'
import type { TermInfo } from '@qn/protocol'
import { ArrowUp, ImagePlus, Paperclip, Settings2, SquareTerminal, Square, X } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { readChatFont } from '../chatFont'
import { terminalReplyProgress } from '../chatGroups'
import { basename } from '../fileLinks'
import { projectRpc } from '../projectApi'
import { errorCode, friendlyError } from '../state'
import { AccessOptionRow, AccessTrigger } from './AccessModePicker'
import { ChatFloatActions } from './ChatFloatActions'
import { ContextUsage } from './ContextUsage'
import { ModelPicker } from './ModelSheet'
import { useApp } from '../store'
import { toast } from '../toast'
import type { Project } from '../types'
import { FileActionsContext, MessageItem, ToolGroup, WorkGroup, type FileActions } from './MessageItem'
import { Button, Dialog, Loading, LoadingIcon, Note, ReplyProgress, SheetAction } from './ui'
import { useChatScroll } from './useChatScroll'
import { useFileSuggestions } from './useFileSuggestions'
import { useTerminalCommands } from './useTerminalCommands'
import { useTerminalDraftInput } from './useTerminalDraftInput'

export type TerminalChatDraft = { text: string; images: { path: string; preview?: string }[] }
const emptyDraft: TerminalChatDraft = { text: '', images: [] }
const emptyItems: ItemView[] = []

export function TerminalChat({
  desktopId, project, info, sessionId, visible, ready, terminalWritable, readScreen, screenSeq, draft = emptyDraft, setDraft,
  historyScope, historyEntries, closeHistory, openFind, inline, onInline, onTerminal, onUnsupported, onHistoryReady, uploading, pickImages, pickFiles, enterSends,
}: {
  openFind: RefObject<(() => void) | null>
  historyScope: string
  historyEntries: readonly string[]
  closeHistory?: () => void
  desktopId: string
  project: Project
  info: TermInfo
  sessionId: string
  visible: boolean
  ready: boolean
  terminalWritable: boolean
  readScreen: () => string[] | null
  screenSeq: () => number
  draft?: TerminalChatDraft
  setDraft: (update: (current: TerminalChatDraft) => TerminalChatDraft) => void
  inline: boolean
  onInline: () => void
  onTerminal: () => void
  onUnsupported: () => void
  onHistoryReady: (sessionId: string | undefined) => void
  uploading: boolean
  pickImages?: () => void
  pickFiles?: () => void
  enterSends: boolean
}) {
  const { termId } = info
  const { id, targetId } = project
  const [chatFont] = useState(readChatFont)
  const [state, setState] = useState<TerminalChatState | null>(null)
  const hasUser = state?.history?.hasUser
  useEffect(() => { onHistoryReady(hasUser ? sessionId : undefined) }, [hasUser, sessionId, onHistoryReady])
  const [action, setAction] = useState<'send' | 'stop' | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [caret, setCaret] = useState<number | null>(null)
  const [composing, setComposing] = useState(false)
  const [permissionsOpen, setPermissionsOpen] = useState(false)
  const controller = useRef<TerminalChatController | null>(null)
  const actionPending = useRef(false)
  const historyPosition = useRef<InputHistoryPosition | null>(null)
  const [historyText, setHistoryText] = useState<string | null>(null)
  const imagePaths = draft.images.map(({ path }) => path)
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
      screenSeq,
      subscribe: (receive) => subscribeTerminalEvents(desktopId, (event) => {
        if (event.targetId === targetId && event.projectId === id) receive(event.name, event.payload)
      }),
      queue: (params) => projectRpc({ id, targetId }, 'mobile.term.chatQueue', params, desktopId),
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
  }, [desktopId, id, targetId, termId, sessionId, readScreen, screenSeq])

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
  const active = !!(state?.working || state?.blocked || info.status?.state === 'blocked')
  const timeline = useMemo(() => terminalChatTimeline(items, active), [items, active])
  const firstId = timeline[0]?.key
  const hasEarlier = state?.hasEarlier === true
  const historyCursor = useMemo(() => hasEarlier ? { turns: firstId ?? sessionId } : null, [hasEarlier, firstId, sessionId])
  const blocked = state?.blocked || info.status?.state === 'blocked'
  const working = state?.working === true
  const name = info.agent ? agentLabel(info.agent.kind) : undefined
  const progress = ready && working && !blocked && !state.error && !state.loading && !state.panel && !state.preview && name
    ? terminalReplyProgress(name, items, hasEarlier) : null
  const {
    scrollRef, contentRef, firstVisible, lastVisible, historyLoading, historyError, awayFromBottom, enterFrom,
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
  const decision = visible && ready && terminalWritable && lastVisible === timeline.length ? state?.decision : undefined
  const canInput = visible && ready && terminalWritable && !blocked
  const history = useTerminalHistory({
    state, controller, pending: actionPending, enabled: canInput && !uploading,
    scope: JSON.stringify(['terminal', desktopId, id, targetId, termId, sessionId]),
    onSent: jumpToLatest, onTerminal: onInline, onError: setActionError,
  })
  const canCommand = canInput && state?.writable && !working && !uploading && !action && !state.sending
  const sendingMessage = action === 'send' || (state?.sending && !state.permissionTarget)
  useEffect(() => { if (!canCommand) setPermissionsOpen(false) }, [canCommand])
  const slashDraft = draft.text.trimStart().startsWith('/') && !draft.images.length
  const loadSkills = visible && ready && slashDraft && !state?.sending
  useEffect(() => {
    if (loadSkills) void controller.current?.loadSkills?.()
  }, [loadSkills, desktopId, id, targetId, termId, sessionId, info.agentCwd, readScreen])
  const command = !draft.images.length && (isTerminalComposerCommand(draft.text.trim(), state) ||
    isTerminalChatSkill(draft.text, state?.skills))
  const unsupportedCommand = !command && /^[!/]/u.test(draft.text.trimStart())
  const canSend = !unsupportedCommand && !composing && canInput && state?.writable && !action && !working && !state?.sending && !uploading && Boolean(draft.text.trim() || draft.images.length)

  const canQueue = !!(working && canInput && state?.canQueue && !state.queueBusy && !state.queuePaused &&
    !state.sending && !action && !uploading && !composing && isQueueMessage(draft.text, imagePaths))

  const hasDraft = Boolean(draft.text.trim() || draft.images.length)
  // 运行中无法排队时说明原因，避免发送键看似可用却没有反应。
  const queueBlockedHint = !hasDraft ? undefined : /^[\s\p{Cf}]*[!/]/u.test(draft.text)
    ? t('命令需等本轮结束后发送。')
    : !state?.canQueue ? t('当前终端无法排队，请等本轮结束后发送。') : undefined

  function recordInput() {
    // 终端聊天把引用和上传的文件路径写在正文里，提取历史时只保留可再次输入的文字。
    const { body } = splitDraftQuotes(draft.text, [])
    const text = body.replace(/@"[^"\n]+"|@\S+/gu, (mention) =>
      mention.includes('/.qingcode/terminal-paste/') ? '' : mention).trimEnd()
    if (!/^[!/]/u.test(text.trimStart())) inputHistory.record(historyScope, text, [])
  }

  async function sendDuringTurn(mode: 'queue' | 'steer' | 'insert') {
    const current = controller.current
    if (!current || !canInput || !working || composing || document.hidden || actionPending.current || uploading) return
    const clear = () => {
      if (controller.current !== current) return
      recordInput()
      setDraft((latest) => latest === draft ? emptyDraft : latest)
    }
    actionPending.current = true
    try {
      const accepted = mode === 'queue' ? canQueue && await current.enqueue?.(draft.text, imagePaths)
        : !draft.images.length && await current[mode]?.(draft.text, clear)
      if (accepted) clear()
    } finally {
      actionPending.current = false
    }
  }

  async function submit(shortcut?: string) {
    if (!shortcut && working) return sendDuringTurn('queue')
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
        : await current.send(text, imagePaths.length ? imagePaths : undefined, () => {
          // 延迟回执只清本次发送的草稿，期间即使改回相同文字也保留用户的新输入。
          if (controller.current !== current) return
          recordInput()
          setDraft((latest) => latest === draft ? emptyDraft : latest)
        })
      if (controller.current !== current) return
      // 支持原生选择的服务会回读面板或命令结果，避免同时提示用户转去终端。
      const inline = text.trim().startsWith('/btw ') || state?.commandPicker && (text.trim() === '/effort' || text.trim().startsWith('/model '))
      if (sent && (shortcut || command) && !inline) toast(terminalCommandNotice(text))
      if (sent && !shortcut) {
        if (!command) recordInput()
        // 即使新输入与已发送的文字相同，也只清除发送时的那一份草稿。
        setDraft((latest) => latest === draft ? emptyDraft : {
          ...latest, images: latest.images.filter((image) => !draft.images.includes(image)),
        })
        jumpToLatest()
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

  const mention = canInput && historyText !== draft.text && !composing && caret !== null ? mentionToken(draft.text, caret) : null
  const suggestions = useFileSuggestions(project, mention?.query, selectFile, () => setCaret(null), desktopId)
  const commands = useTerminalCommands(draft.text, slashDraft && canInput && !composing && historyText !== draft.text, state, (text) => {
    setDraft((current) => ({ ...current, text }))
    input.current?.focus()
  })
  const { input, onKeyDown } = useTerminalDraftInput(draft.text, visible, enterSends, async () => {
    // Android 软键盘可能只发 beforeinput，不应在选候选项时提交草稿。
    if (!composing && !suggestions.choose() && !commands.choose()) await submit()
  })

  function fillHistory(text: string) {
    setCaret(null)
    setHistoryText(text)
    setDraft((current) => ({ ...current, text }))
    input.current?.focus()
    requestAnimationFrame(() => input.current?.setSelectionRange(text.length, text.length))
  }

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

  const quote = useCallback((text: string) => {
    // 引文本身可能就是 /model 等命令，逐行标注，避免误当作本地命令提交。
    const block = joinDraftQuotes([{ quote: text, comment: '' }], '', [])
    setDraft((current) => ({ ...current, text: [block, current.text].filter(Boolean).join('\n\n') }))
    input.current?.focus()
  }, [setDraft])
  const cwd = info.agentCwd ?? info.cwd
  const fileActions = useMemo<FileActions>(() => {
    const terminal = { targetId, cwd }
    return {
      cwd,
      openFile: (location) => void useApp.getState().openFile(location, terminal),
      openDiff: (path, diff) => void useApp.getState().openDiff({ path, diff }, terminal),
      annotateDiff: quote,
    }
  }, [targetId, cwd, quote])

  const terminalMessage = terminalStatusLabel(info.status)
  const blockedMessage = info.status?.state === 'blocked' ? terminalMessage : state?.notice

  return (
    <div ref={view} data-chat-find-scope="" className="qn-terminal-chat qn-chat-surface"
      style={{ '--chat-font': `${chatFont}px` } as CSSProperties} inert={!visible} data-covered={visible || inline ? undefined : ''}>
      <ChatFind openRef={openFind} registerBackHandler={registerBackHandler} chatKey={sessionId} visible={visible} items={items} entries={timeline} scrollRef={scrollRef}
        cursor={state?.historyBefore} loadEarlier={async () => { await controller.current?.earlier() }} onJump={jumpToEntry}>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={scrollRef} className="qn-body qn-scroll" aria-label={t('终端聊天')} onScroll={updateScroll}>
          <FileActionsContext.Provider value={fileActions}>
            <div ref={contentRef} className="space-y-4">
              {(firstVisible > 0 || hasEarlier) && <Button variant="ghost" className="mx-auto flex"
                disabled={historyLoading || (!ready && firstVisible === 0)} onClick={() => void showEarlier()}>
                {historyLoading ? t('正在加载更早消息…') : t('查看更早消息')}
              </Button>}
              {historyError && <Note message={historyError} tone="error" />}
              {timeline.slice(firstVisible, lastVisible).map((entry, index) => {
                const previous = timeline[firstVisible + index - 1]
                const actions = entry.kind === 'item' ? history.message(entry.item) : undefined
                return <div key={entry.key} data-chat-entry={entry.key}
                  className={entry.kind === 'item' && entry.item.kind !== 'user' && firstVisible + index >= enterFrom ? 'qn-message-enter' : undefined}>
                  {entry.kind === 'work' ? <WorkGroup work={entry} onQuote={quote} />
                    : entry.kind === 'tools' ? <ToolGroup items={entry.items} onQuote={quote} />
                      : <MessageItem item={entry.item} onQuote={quote} agentName={name}
                        onResend={actions?.onEdit} resendNote={actions?.editNote} revisionScope={actions?.revisionScope}
                        onOpenRewindMenu={actions?.onEdit && history.rewind}
                        continueAction={actions?.continueAction}
                        replyTimeInSummary={previous?.kind === 'work' && previous.reply?.id === entry.key}
                        showStreamingDots={entry.item.kind === 'agent' && entry.item.streaming} />}
                </div>
              })}
              {lastVisible < timeline.length && (
                <Button variant="ghost" className="mx-auto flex" onClick={showNewer}>{t('查看较新消息')}</Button>
              )}
              {ready && (!state || state.loading) && <Loading text={t('正在加载…')} />}
              {ready && lastVisible === timeline.length && <TerminalLive state={state} onCloseSide={canInput ? () => void controller.current?.closeSideQuestion?.() : undefined}
                onRespond={decision ? (value) => void controller.current?.respond?.(decision, value) : undefined}
                onTerminal={onTerminal}>
                {progress && <ReplyProgress text={progress} />}
              </TerminalLive>}
              {(actionError || state?.error || info.status?.state === 'error' && terminalMessage) && (
                <Note message={actionError || state?.error || terminalMessage || ''} tone="error" actionLabel={t('转到终端')} onAction={onTerminal} />
              )}
              {ready && state && !state.loading && !items.length && !working && !blocked && !state.error && !state.notice && !state.picker && !state.panel && (
                <p className="py-4 text-center text-sm text-qn-muted">{t('发送消息开始对话。')}</p>
              )}
            </div>
          </FileActionsContext.Provider>
        </div>
        {visible && <ChatFloatActions key={sessionId} scrollRef={scrollRef} awayFromBottom={awayFromBottom}
          jumpToLatest={jumpToLatest} onQuote={quote} />}
      </div>
      </ChatFind>
      <footer>
        {suggestions.menu}
        <TerminalDeliveryStatus state={state} />
        <TerminalQueue state={state} controller={controller} draft={draft.text}
          canAdd={canQueue} onSend={(mode) => void sendDuringTurn(mode)} hasAttachments={!!draft.images.length}
          disabled={!canInput || uploading || composing || !!action}
          setDraft={(text) => {
            setDraft((current) => ({ ...current, text: [current.text, text].filter(Boolean).join('\n\n') }))
            input.current?.focus()
          }} />
        {state?.permissionTarget && <Loading text={t('正在切换到「{mode}」…', { mode: terminalPermissionLabel(state.permissionTarget) })} />}
        {working && !blocked && !canQueue && queueBlockedHint && !state?.queueBusy && !state?.queuePaused &&
          <p role="status" className="mb-1 break-words text-sm text-qn-muted">{queueBlockedHint}</p>}
        {!blocked && state?.commandNotice && <p role="status" className="mb-1 break-words text-sm text-qn-muted">{state.commandNotice}</p>}
        {!decision && (blocked
          ? <Note tone="warn" message={blockedMessage || t('请在终端处理等待中的操作。')} actionLabel={t('转到终端')} onAction={onTerminal}
            extraAction={ready && terminalWritable && info.status?.kind !== 'auth' && <button type="button" className="qn-note-action" onClick={onInline}>{t('在此处理')}</button>} />
          : state?.notice && <Note message={state.notice} actionLabel={t('转到终端')} onAction={onTerminal} />)}
        {unsupportedCommand && !commands.hasMatches && !composing && !state?.skillsLoading && !blocked && !state?.notice && <Note message={t('请在终端中输入命令。')}
          actionLabel={t('转到终端')} onAction={onTerminal} />}
        {commands.menu}
        {!blocked && <TerminalCommandPanel state={state} controller={controller}
          disabled={!canInput || uploading || composing || !!action} />}
        <div className="qn-composer qn-terminal-chat-composer">
          {draft.images.length > 0 && <ImagePreviewGroup>
            <ul className="qn-composer-images" aria-label={t('图片附件')}>
              {draft.images.map((image, index) => {
                const name = basename(image.path)
                return <li className="qn-composer-image" key={index + ':' + image.path}>
                  {image.preview
                    ? <ImageThumbnail src={image.preview} alt={name} className="qn-composer-image-img" />
                    : <span className="block max-w-40 truncate px-2 py-3 text-sm">{name}</span>}
                  <button type="button" className="qn-composer-image-remove" aria-label={t('移除图片 {name}', { name })}
                    onClick={() => setDraft((current) => ({
                      ...current, images: current.images.filter((item) => item !== image),
                    }))}>
                    <X size={12} strokeWidth={2.5} aria-hidden />
                  </button>
                </li>
              })}
            </ul>
          </ImagePreviewGroup>}
          <textarea ref={input} className="qn-textarea" rows={1} aria-label={t('消息')} placeholder={agentPlaceholder('claude')}
            value={draft.text} enterKeyHint={enterSends ? 'send' : 'enter'}
            onChange={(event) => {
              const { value, selectionStart } = event.currentTarget
              historyPosition.current = null
              setHistoryText(null)
              setCaret(selectionStart)
              setDraft((current) => ({ ...current, text: value }))
            }}
            onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
            onBlur={() => { setCaret(null); setComposing(false) }}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onKeyDown={(event) => {
              if (composing || event.nativeEvent.isComposing || event.keyCode === 229) return
              if (suggestions.onKeyDown(event) || commands.onKeyDown(event)) return
              const direction = inputHistoryDirection(event)
              const field = event.currentTarget
              if (direction && canInput && !action && !uploading && !state?.sending && !mention && !draft.images.length &&
                field.selectionStart === draft.text.length && field.selectionEnd === draft.text.length) {
                const next = stepInputHistory(historyEntries, historyPosition.current, draft.text, direction)
                historyPosition.current = next?.position ?? null
                if (next) {
                  event.preventDefault()
                  if (next.text !== draft.text) fillHistory(next.text)
                  return
                }
              }
              onKeyDown(event)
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
                // 运行中仍可打开弹层查看当前设置，说明本轮结束后才能切换，避免按钮无反应。
                disabled: !canCommand && !(working && canInput && state?.writable),
                lockedReason: !canCommand && working ? t('Claude 正在运行，本轮结束后可切换模型与思考强度。') : undefined,
                send: submit,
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
              {visible && state?.tokenUsage !== undefined && <ContextUsage agent="claude" terminal={state} tokenUsage={state.tokenUsage} />}
              {pickFiles && <Button variant="ghost" className="qn-icon-button" aria-label={t('上传文件')} disabled={!canInput || uploading} onClick={pickFiles}>
                <Paperclip size={18} aria-hidden />
              </Button>}
              {pickImages && <Button variant="ghost" className="qn-icon-button" aria-label={uploading ? t('正在上传附件…') : t('上传图片')}
                aria-busy={uploading} disabled={!canInput || uploading} onClick={pickImages}>
                {uploading ? <LoadingIcon size={16} /> : <ImagePlus size={20} aria-hidden />}
              </Button>}
              {working && !blocked && <Button variant="ghost" className="qn-stop-button" aria-label={t('停止运行')} disabled={!canInput || !!action} onClick={() => void stop()}>
                {action === 'stop' ? <LoadingIcon size={16} /> : <Square size={16} fill="currentColor" aria-hidden />}
              </Button>}
              {/* 运行中有草稿时与停止键并列，点按排到本轮结束后发送，与普通对话的输入框一致。 */}
              {(!working || blocked || hasDraft) && <Button variant="primary" className="qn-send-button"
                aria-label={sendingMessage ? t('发送中') : working && !blocked ? t('排队') : t('发送')}
                aria-busy={sendingMessage} disabled={working && !blocked ? !canQueue : !canSend} onClick={() => void submit()}>
                {sendingMessage ? <LoadingIcon size={16} /> : <ArrowUp size={18} strokeWidth={2.5} aria-hidden />}
              </Button>}
            </div>
          </div>
        </div>
      </footer>
      {closeHistory && historyEntries.length > 0 && <InputHistoryDialog entries={historyEntries} text={draft.text}
        disabled={!!(action || state?.sending || uploading || composing)} onClose={closeHistory}
        onFill={(value) => { historyPosition.current = null; fillHistory(value) }} />}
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
