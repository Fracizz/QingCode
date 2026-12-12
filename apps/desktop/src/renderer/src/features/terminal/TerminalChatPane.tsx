import { TerminalCommandPanel } from './TerminalCommandPanel'
import { TerminalQueue } from './TerminalQueue'
import { TerminalTaskTree } from './TerminalTaskTree'
import { TerminalHistoryActions, useTerminalHistory } from './TerminalHistoryActions'
import { openAgentTerminal } from './agentConversation'
import { threadListFor } from '../../store/codexState'
import { DesktopTaskLinks } from './DesktopTaskLinks'
import { ChatFind } from '../../components/ChatFind'
import { AGENT_CAPABILITIES, type AgentKind, type TermInfo } from '@qn/protocol'
import {
  isQueueMessage, loadTerminalDraft, saveTerminalDraft, type TerminalQueueSnapshot,
  terminalCommandOptions, isTerminalComposerCommand, isTerminalChatSkill, createTerminalChat, isImagePath, retainDraftAttachments,
  effortLabel, t, terminalChatTimeline, terminalCommandNotice, terminalPermissionLabel, terminalPermissionModes, terminalModelChoices, translateMessage,
  type ItemView, type TerminalChatController, type TerminalChatRpc, type TerminalChatState, type TerminalModelSetting, terminalSpeedConfirmation,
} from '@qn/codex-client'
import { ChevronDown, Settings2, SlidersHorizontal, SquareTerminal, Zap } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AgentIcon } from '../../components/AgentIcon'
import { AnnotationBar } from '../../components/AnnotationBar'
import { SelectionLayer } from '../../components/SelectionLayer'
import { ContextUsagePopover } from '../../components/ContextUsageDetails'
import { Composer } from '../../components/Composer'
import { ChatHistoryButton, ChatJumpToBottom, ChatTranscript } from '../../components/ChatTranscript'
import { TurnProgress } from '../../components/MessageItem'
import { TurnNavigation } from '../../components/TurnNavigation'
import { bottomOf, chatAnchorTop, editingMessage } from '../../components/useChatHistory'
import { ModelPickerPopover, ModelSettings, modelTriggerClass } from '../../components/ModelPicker'
import { MenuItem, MenuSeparator, menuItemClass } from '../../components/primitives'
import { WelcomePane, type WelcomeActions } from '../../components/shell/WelcomePane'
import { ErrorNote, IconButton, Spinner } from '../../components/ui'
import { MessageFileContext } from '../../components/useMessageFileContext'
import { call, on } from '../../lib/backend'
import { TerminalDeliveryStatus, TerminalLive } from './TerminalLive'
import { cn } from '../../lib/cn'
import { isAtBottom } from '../../lib/diff'
import { smoothScroll } from '../../lib/motion'
import { friendlyError } from '../../lib/errors'
import { agentLabel, sessionKey } from '../../lib/agents'
import { threadKey } from '../../lib/threads'
import { useCodex } from '../../store/codex'
import { useModels } from '../../store/models'
import { AccessMenu, AccessMenuItem } from '../access/AccessMenu'
import { useSetting } from '../settings/settingsStore'
import { buildAnnotatedMessage } from '../../lib/annotations'
import { readImage } from '../../lib/attachmentIo'
import { attachmentsBlocking, filterSlashItems, uniqueImageName, type FileAttachment, type SlashItem } from '../../lib/attachments'
import { CHAT_CONTENT_WIDTH_CLASS } from '../../lib/layout'
import { useUi } from '../../store/ui'
import { useComposerShortcuts } from '../composer/shortcuts'
import { receiveTerminalProjectInput } from '../composer/projectMention'
import { removeChatAttachments, terminalChatMessage, type TerminalChatAttachment, type TerminalChatDraft } from './terminalChatDraft'
import { isTerminalDockExpanded } from './dockState'
import { terminalAttachmentKey, useTerminalAttachments } from './terminalAttachmentHistory'
import { prepareTerminalAttachments } from './terminalAttachmentUpload'
import { appendComposerSeed } from './terminalComposerModel'

type Props = {
  agent: AgentKind
  targetId: string
  info: TermInfo
  sessionId: string
  projectCwd: string
  visible: boolean
  focused: boolean
  ready: boolean
  ptyWritable: boolean
  screen: () => string[] | null
  screenSeq: () => number
  onShowTerminal: () => void
  onHandleHere?: () => void
  temporaryTerminal?: boolean
  status?: ReactNode
  welcome?: WelcomeActions
}

export function TerminalChatPane({
  agent, targetId, info, sessionId, projectCwd, visible, focused, ready, ptyWritable, screen, screenSeq, onShowTerminal,
  onHandleHere, temporaryTerminal, status, welcome,
}: Props) {
  const { termId } = info
  const cwd = info.agentCwd ?? info.cwd
  const [state, setState] = useState<TerminalChatState | null>(null)
  // 快捷标签可能在同一事件内先填入再发送，迟到回执必须核对填入后的那份草稿。
  const draftKey = JSON.stringify([targetId, termId, sessionId, info.startedAt])
  const [draft, renderDraft] = useState<TerminalChatDraft>(() => {
    const saved = loadTerminalDraft(draftKey)
    return {
      text: saved?.text ?? '',
      attachments: saved?.files.map(({ path, name }, i) => ({
        id: 'saved-' + i, name, kind: 'file', localPath: '', targetPath: path, status: 'ready', size: 0,
      })) ?? [],
    }
  })
  const draftRef = useRef(draft)
  useEffect(() => {
    const persist = () => {
      const { text, annotations, attachments } = draftRef.current
      saveTerminalDraft(draftKey, {
        text: annotations?.length ? buildAnnotatedMessage(annotations, text) : text,
        files: attachments.flatMap(({ name, targetPath }) => targetPath ? [{ name, path: targetPath }] : []),
      })
    }
    window.addEventListener('pagehide', persist)
    return () => {
      window.removeEventListener('pagehide', persist)
      persist()
    }
  }, [draftKey])
  const setDraft = (change: (previous: TerminalChatDraft) => TerminalChatDraft) => {
    draftRef.current = change(draftRef.current)
    renderDraft(draftRef.current)
  }
  const { text, attachments, annotations = [] } = draft
  const highlights = useMemo(() => draft.annotations?.map((item) => item.range), [draft.annotations])
  const [actionError, setActionError] = useState<string | null>(null)
  const controller = useRef<TerminalChatController | null>(null)
  const submitting = useRef(false)
  const nextId = useRef(0)
  const pane = useRef<HTMLDivElement>(null)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const bottom = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const earlierAnchor = useRef<{ row: HTMLElement; offset: number } | null>(null)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [showJump, setShowJump] = useState(false)
  const stopScroll = useRef<(() => void) | undefined>(undefined)
  useLayoutEffect(() => () => stopScroll.current?.(), [visible, sessionId])
  const readingBeforeSplit = useRef<number | null>(null)
  const handleHere = () => {
    if (!onHandleHere) return onShowTerminal()
    stopScroll.current?.()
    // 缩窄聊天会重新折行。用户正在读历史时，收回临时双窗后恢复原宽度下的位置。
    readingBeforeSplit.current = !pinned.current && scroll.current ? scroll.current.scrollTop : null
    onHandleHere()
  }
  useLayoutEffect(() => {
    if (temporaryTerminal || !visible || !scroll.current || readingBeforeSplit.current === null) return
    const box = scroll.current
    box.scrollTop = readingBeforeSplit.current
    readingBeforeSplit.current = null
    pinned.current = isAtBottom(box.scrollTop, box.scrollHeight, box.clientHeight)
    setShowJump(!pinned.current)
  }, [temporaryTerminal, visible])

  const scrollToEntry = (row?: HTMLElement) => {
    const box = scroll.current
    if (!box) return
    stopScroll.current?.()
    earlierAnchor.current = null
    // 查找和轮次跳转固定目标，回到底部则跟随新到的消息。
    const target = row && chatAnchorTop(box, row)
    const onDone = () => {
      pinned.current = isAtBottom(box.scrollTop, box.scrollHeight, box.clientHeight, 1)
      setShowJump(!pinned.current)
    }
    if ((target ?? bottomOf(box)) === box.scrollTop) return onDone()
    pinned.current = false
    stopScroll.current = smoothScroll(box, () => target ?? bottomOf(box), { onDone })
  }
  const scrollToBottom = () => scrollToEntry()
  const jumpToEntry = (key: string) => {
    const row = Array.from(content.current?.querySelectorAll<HTMLElement>('[data-chat-entry]') ?? [])
      .find((entry) => entry.dataset.chatEntry === key)
    if (row) scrollToEntry(row)
  }
  const shortcuts = useComposerShortcuts((s) => s.shortcuts)
  const width = useUi((s) => CHAT_CONTENT_WIDTH_CLASS[s.chatWidth])
  const showWelcome = welcome && ready && !info.agent?.from && state && !state.loading && !state.error
    && !state.items.length && !state.hasEarlier && !state.working && !state.blocked && !state.sending && !state.panel
  const timeline = useMemo(() => terminalChatTimeline(state?.items ?? [], !!(state?.working || state?.blocked)),
    [state?.items, state?.working, state?.blocked])
  const context = useMemo(() => ({ targetId, cwd }), [targetId, cwd])

  useEffect(() => {
    // 与终端一样向当前目标转发，参数里的终端与会话身份由控制器绑定。
    const rpc: TerminalChatRpc = {
      screenSeq,
      subscribe: (receive) => on('server.evt', (event) => {
        if (event.targetId === targetId && event.name.startsWith('term.')) receive(event.name, event.payload)
      }),
      queue: (params) => call('server.req', { targetId, method: 'term.chatQueue', params }) as Promise<TerminalQueueSnapshot>,
      queueDelivered: (images) => {
        useTerminalAttachments.getState().record(terminalAttachmentKey(targetId, termId, sessionId), images.map((path) => ({ path })))
      },
      read: (params) => call('server.req', { targetId, method: 'term.chatRead', params }) as ReturnType<TerminalChatRpc['read']>,
      input: (params) => call('server.req', { targetId, method: 'term.chatInput', params }) as ReturnType<TerminalChatRpc['input']>,
    }
    let current = true
    const chat = createTerminalChat(rpc, () => current ? screen() : null, (next) => { if (current) setState(next) }, { termId, sessionId })
    controller.current = chat
    chat.start()
    return () => {
      current = false
      controller.current = null
      chat.dispose()
    }
  }, [targetId, termId, sessionId, screen, screenSeq])

  useEffect(() => {
    // 即使迅速重连，也不能把断线前的剩余按键写入恢复后的终端。
    const current = controller.current
    const sync = () => current?.setVisible?.(visible && ready && !document.hidden)
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => document.removeEventListener('visibilitychange', sync)
  }, [visible, ready, targetId, termId, sessionId, screen])

  useLayoutEffect(() => {
    if (visible && focused && !pane.current?.contains(document.activeElement)) textarea.current?.focus()
  }, [visible, focused])

  useEffect(() => {
    if (!visible || !focused) return
    return receiveTerminalProjectInput(targetId, projectCwd, {
      preferred: isTerminalDockExpanded,
      fill: (text) => {
        setDraft((previous) => ({ ...previous, text: appendComposerSeed(previous.text, text) }))
        textarea.current?.focus()
        return true
      },
    })
  }, [targetId, projectCwd, visible, focused])

  useLayoutEffect(() => {
    if (!visible) return
    const box = scroll.current
    const body = content.current
    if (!box || !body) return
    // 欢迎页在矮窗口里从顶部阅读，等首条消息到达后再跟随记录滚动。
    if (showWelcome) {
      box.scrollTop = 0
      return
    }
    const follow = () => { if (pinned.current && !editingMessage(box)) box.scrollTop = box.scrollHeight }
    follow()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(follow)
    observer.observe(box)
    observer.observe(body)
    return () => observer.disconnect()
  }, [visible, showWelcome])

  // 前插历史记录后，保留原首条消息相对视口的位置。浏览器在顶部不会自动锚定。
  useLayoutEffect(() => {
    const box = scroll.current
    const anchor = earlierAnchor.current
    if (!visible || loadingEarlier || !box || !anchor) return
    earlierAnchor.current = null
    if (!box.contains(anchor.row)) return
    box.scrollTop += anchor.row.getBoundingClientRect().top - box.getBoundingClientRect().top - anchor.offset
    pinned.current = isAtBottom(box.scrollTop, box.scrollHeight, box.clientHeight)
    setShowJump(!pinned.current)
  }, [visible, loadingEarlier, state?.items])

  // 分屏高度不足时允许整块滚动；附件和快捷标签撑高输入框后，发送键仍应可见。
  useLayoutEffect(() => {
    const box = pane.current
    if (!visible || !box || !bottom.current || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (box.scrollHeight > box.clientHeight) box.scrollTop = box.scrollHeight
    })
    observer.observe(box)
    observer.observe(bottom.current)
    return () => observer.disconnect()
  }, [visible])

  const writable = !!(visible && ready && ptyWritable && state?.writable && !state.blocked && !state.sending)
  const history = useTerminalHistory({
    state, controller, pending: submitting, enabled: visible && ready && ptyWritable,
    scope: JSON.stringify(['terminal', targetId, termId, sessionId]),
    onSent: scrollToBottom, onTerminal: handleHere, onError: setActionError,
  })
  const messageOptions = useMemo(() => (item: ItemView) => ({
    ...history.message(item), onOpenRewindMenu: history.rewind,
  }), [history])
  const decision = visible && ready && ptyWritable ? state?.decision : undefined
  const waitingForUser = !decision && (state?.blocked || state?.panel?.kind === 'permission' || state?.panel?.kind === 'question')
  const fork = ready && AGENT_CAPABILITIES[agent].fork ? () => {
    const title = threadListFor(useCodex.getState(), targetId, projectCwd || cwd)?.threads
      .find((thread) => thread.id === sessionId && thread.agent === agent)?.title
    openAgentTerminal(targetId, projectCwd || cwd, { kind: agent, from: sessionId, fork: true }, title)
  } : undefined
  const pending = attachmentsBlocking(attachments)
  const slashDraft = text.trimStart().startsWith('/') && !attachments.length && !annotations.length
  const loadSkills = visible && ready && slashDraft && !state?.sending
  useEffect(() => {
    if (loadSkills) void controller.current?.loadSkills?.()
  }, [loadSkills, targetId, termId, sessionId, cwd, screen])
  const knownSkills = useMemo(() => slashDraft
    ? state?.skills?.map(({ name }) => ({ name, path: '' })) ?? [] : [], [slashDraft, state?.skills])
  const supportsCommand = (text: string) => isTerminalComposerCommand(text.trim(), state) ||
    (!annotations.length && isTerminalChatSkill(text, state?.skills))
  const unsupported = /^[!/]/u.test(text.trimStart()) && (attachments.length > 0 || !supportsCommand(text))
  const canCommand = writable && !state?.working
  const slashItems: SlashItem[] = terminalCommandOptions(state)
    .map((item) => ({ ...item, id: item.name, kind: 'native' }))
  const choosingSkill = slashDraft && !/\s/u.test(text.trimStart())
  if (choosingSkill) {
    for (const item of state?.skills ?? []) slashItems.push({ ...item, id: 'skill:' + item.name, kind: 'skill' })
  }
  const showUnsupported = unsupported && !(choosingSkill &&
    (state?.skillsLoading || filterSlashItems(slashItems, text.trimStart().slice(1)).length))

  const upload = async (files: File[], batch: FileAttachment[]) => {
    const chat = controller.current
    setActionError(null)
    try {
      const result = await prepareTerminalAttachments(targetId, info, files.map((file) => ({ kind: 'file', file })))
      if (controller.current !== chat) return
      const resolved = new Map<FileAttachment, TerminalChatAttachment>()
      await Promise.all(result.paths.map(async (path, index) => {
        const source = result.sourceIndices[index]!
        const item = batch[source]!
        // 预览读取失败仍能按原路径发送，终端使用未压缩的原图。
        const preview = isImagePath(path) ? await readImage(files[source]!).catch(() => null) : null
        resolved.set(item, preview
          ? { kind: 'image', id: item.id, name: item.name, ...preview, targetPath: path }
          : { ...item, status: 'ready', targetPath: path })
      }))
      if (controller.current !== chat) return
      // 只替换尚未删除的占位，上传期间可以继续改草稿或添加下一批。
      const skipped = batch.filter((item) => !resolved.has(item))
      setDraft((previous) => {
        const current = removeChatAttachments(previous, skipped)
        return { ...current, attachments: current.attachments.map((item) =>
          item.kind === 'file' ? resolved.get(item) ?? item : item) }
      })
      if (skipped.length) {
        setActionError(t('已跳过无法上传的项目（如文件夹）：{names}', { names: result.skipped.join(', ') }))
      }
    } catch (error) {
      if (controller.current !== chat) return
      const message = translateMessage(friendlyError(error, t('附件上传失败')))
      setActionError(message)
      setDraft((previous) => ({
        ...previous,
        attachments: previous.attachments.map((item) => item.kind === 'file' && batch.includes(item)
          ? { ...item, status: 'error', error: message } : item),
      }))
    }
  }

  const addFiles = (files: File[]) => {
    if (!ready || !files.length || !controller.current) return []
    const taken = attachments.map((item) => item.name)
    const batch = files.map((file): FileAttachment => {
      const name = uniqueImageName(file.name, taken)
      taken.push(name)
      return { id: String(nextId.current++), kind: 'file', name, size: file.size,
        localPath: '', targetPath: null, status: 'uploading' }
    })
    setDraft((previous) => ({ ...previous, attachments: [...previous.attachments, ...batch] }))
    void upload(files, batch)
    return batch.map((item) => item.name)
  }

  const run = async (action: (chat: TerminalChatController) => Promise<unknown>, fallback: string) => {
    const chat = controller.current
    if (!chat) return
    setActionError(null)
    try {
      await action(chat)
    } catch (error) {
      if (controller.current === chat) setActionError(translateMessage(friendlyError(error, fallback)))
    }
  }

  const loadEarlier = async () => {
    stopScroll.current?.()
    const box = scroll.current
    const row = content.current?.querySelector<HTMLElement>('[data-chat-entry]')
    if (box && row) {
      earlierAnchor.current = { row, offset: row.getBoundingClientRect().top - box.getBoundingClientRect().top }
      pinned.current = false
    }
    setLoadingEarlier(true)
    await run((chat) => chat.earlier(), t('读取聊天记录失败'))
    setLoadingEarlier(false)
  }

  const sendCommand = async (text: string) => {
    if (!canCommand || submitting.current) return false
    submitting.current = true
    let sent = false
    try {
      await run(async (chat) => {
        sent = await chat.send(text.trim())
        if (!sent || controller.current !== chat) return
        if (!text.trim().startsWith('/btw ') && (!state?.commandPicker || (text.trim() !== '/effort' && !text.trim().startsWith('/model ')))) {
          useCodex.setState({ notice: terminalCommandNotice(text) })
        }
      }, t('终端输入发送失败'))
      return sent
    } finally {
      submitting.current = false
    }
  }

  const canQueue = !!(writable && state?.canQueue && !state.queuePaused && !state.queueBusy &&
    !pending && !/^[\s\p{Cf}]*[!/]/u.test(text) && (text.trim() || attachments.length || annotations.length))

  const sendDuringTurn = async (value: string, mode: 'queue' | 'steer' | 'insert' = 'queue') => {
    const chat = controller.current
    if (!chat || !writable || !state?.working || pending || submitting.current || document.hidden) return false
    const original = draftRef.current
    const message = terminalChatMessage(value, attachments, mode === 'queue')
    if (!message) return false
    const body = annotations.length ? buildAnnotatedMessage(annotations, message.text) : message.text
    if (!isQueueMessage(body, message.images)) return false
    const clear = () => {
      if (controller.current === chat) setDraft((latest) => latest === original ? { text: '', attachments: [] } : latest)
    }
    submitting.current = true
    try {
      if (mode !== 'queue' && (attachments.length || annotations.length)) return false
      const accepted = mode === 'queue' ? canQueue && await chat.enqueue?.(body, message.images)
        : await chat[mode]?.(body, clear)
      if (accepted) clear()
      return !!accepted
    } finally {
      submitting.current = false
    }
  }

  const send = async (value: string) => {
    if (state?.working) return sendDuringTurn(value)
    if (!writable || pending || submitting.current) return false
    if (!attachments.length && supportsCommand(value)) {
      if (!await sendCommand(value)) return false
      setDraft((current) => current.text === value ? { ...current, text: '' } : current)
      return true
    }
    const sentDraft = draftRef.current
    const message = terminalChatMessage(value, attachments)
    if (!message || /^[!/]/u.test(message.text.trimStart())) return false
    submitting.current = true
    let sent = false
    try {
      await run(async (chat) => {
        // 先展开草稿里的附件，再拼引用，避免把引文中的同名标签也展开成路径。
        const body = annotations.length ? buildAnnotatedMessage(annotations, message.text) : message.text
        // 草稿图片上传后可能被移除，只有原会话确认提交后才加入终端附件列表。
        const recordAttachments = () => {
          const files = attachments.flatMap(({ targetPath }) => targetPath ? [{ path: targetPath }] : [])
          useTerminalAttachments.getState().record(terminalAttachmentKey(targetId, termId, sessionId), files)
        }
        const onLateConfirmation = () => {
          if (controller.current !== chat) return
          recordAttachments()
          setDraft((current) => current === sentDraft ? { text: '', attachments: [] } : current)
        }
        if (!await chat.send(body, message.images.length ? message.images : undefined, onLateConfirmation) || controller.current !== chat) return
        sent = true
        recordAttachments()
        scrollToBottom()
        setDraft((current) => {
          const remaining = removeChatAttachments(current, attachments)
          return {
            ...remaining,
            text: current.text === value && !remaining.attachments.length ? '' : remaining.text,
            annotations: current.annotations?.filter((item) => !annotations.includes(item)),
          }
        })
      }, t('终端输入发送失败'))
      return sent
    } finally {
      submitting.current = false
    }
  }

  return (
    <div ref={pane} data-chat-find-scope="" inert={!visible}
      className={cn('qn-scroll absolute inset-0 flex min-h-0 min-w-0 flex-col overflow-y-auto bg-qn-bg [container-type:size]', !visible && 'invisible pointer-events-none')}>
      <ChatFind chatKey={sessionId} visible={visible} items={state?.items} entries={timeline} scrollRef={scroll}
        tools={visible && <>
          {state?.history?.hasUser && (fork || history.rewind) && <TerminalHistoryActions fork={fork} rewind={history.rewind} />}
          <TerminalTaskTree key={`tasks-${sessionId}`} tasks={state?.subagents}>
            <DesktopTaskLinks targetId={targetId} cwd={projectCwd || cwd} sessionId={sessionId} />
          </TerminalTaskTree>
        </>}
        cursor={state?.historyBefore} loadEarlier={loadEarlier} onJump={jumpToEntry}>
      <div className="relative min-h-12 flex-1">
        <SelectionLayer containerRef={scroll} label={t('聊天记录')} layoutKey={visible ? width : undefined}
          className={cn('qn-scroll h-full overflow-y-auto px-6 pb-6 pt-2 [container-type:size] [scrollbar-gutter:stable_both-edges]',
            !showJump && '[overflow-anchor:none]')}
          showSideAction={false} highlights={highlights}
          onAdd={(quote, comment, range) => {
            const item = { id: String(nextId.current++), quote, comment, range }
            setDraft((current) => ({ ...current, annotations: [...(current.annotations ?? []), item] }))
            textarea.current?.focus()
          }}
          onScroll={(event) => {
            if (!visible || showWelcome) return
            const box = event.currentTarget
            earlierAnchor.current = null
            pinned.current = isAtBottom(box.scrollTop, box.scrollHeight, box.clientHeight)
            setShowJump(!pinned.current)
          }}>
          <div ref={content} className={cn('mx-auto min-w-0', width, showWelcome ? 'flex min-h-full flex-col' : 'space-y-4 pt-4')}>
            {showWelcome && <WelcomePane {...welcome} excludeThreadKey={threadKey(agent, sessionId)} />}
            {state?.hasEarlier && <ChatHistoryButton disabled={!ready || state.loading || loadingEarlier} onClick={loadEarlier}>
              {loadingEarlier ? t('正在加载更早消息…') : t('查看更早消息')}
            </ChatHistoryButton>}
            <MessageFileContext.Provider value={context}>
              {state && <ChatTranscript entries={timeline} items={state.items} messageKeyPrefix={sessionId} anchoredUsers messageOptions={messageOptions} />}
            </MessageFileContext.Provider>
            {(state === null || state.loading) && ready && <Spinner label={t('正在读取聊天记录…')} />}
            {ready && <TerminalLive state={state} onCloseSide={visible && ptyWritable ? () => void controller.current?.closeSideQuestion?.() : undefined}
              onRespond={decision ? (value) => void controller.current?.respond?.(decision, value) : undefined}
              onTerminal={onShowTerminal}><TurnProgress /></TerminalLive>}
          </div>
        </SelectionLayer>
        <TurnNavigation chatKey={sessionId} flow={timeline} firstVisible={0} hasNewer={false}
          scrollRef={scroll} contentRef={content} onJump={jumpToEntry} />
        {showJump && <ChatJumpToBottom onClick={scrollToBottom} />}
      </div>
      </ChatFind>
      <div ref={bottom} className="shrink-0">
        <div className="qn-scroll max-h-24 overflow-y-auto px-6">
          <div className={cn('mx-auto space-y-1', width)}>
            {state?.delivery !== 'sending' && <TerminalDeliveryStatus state={state} />}
            {state?.error && <ErrorNote message={state.error} />}
            {state?.permissionTarget && <Spinner label={t('正在切换到「{mode}」…', { mode: terminalPermissionLabel(state.permissionTarget) })} />}
            {state?.commandNotice && <p role="status" className="break-words text-ui-xs text-qn-muted">{state.commandNotice}</p>}
            {state?.notice && <div role="status" className="flex flex-wrap items-center gap-2 text-ui-xs text-qn-muted">
              <span className="whitespace-pre-wrap break-words">{state.notice}</span>
              {!state.writable && !state.blocked && !unsupported &&
                <button type="button" className="qn-button-subtle" onClick={onShowTerminal}>{t('前往终端')}</button>}
            </div>}
            {(waitingForUser || showUnsupported) && <div className="flex flex-wrap items-center gap-2 text-ui-sm text-qn-warn" role="status">
              <span>{waitingForUser ? t('终端正在等待审批或回答。') : t('请在终端中输入命令。')}</span>
              {waitingForUser && onHandleHere && ready && ptyWritable &&
                <button type="button" className="qn-button-subtle" onClick={handleHere}>{t('在此处理')}</button>}
              <button type="button" className="qn-button-subtle" onClick={onShowTerminal}>{t('前往终端')}</button>
            </div>}
          </div>
        </div>
        <div className={cn('mx-auto px-6', width)}>
          <TerminalCommandPanel state={state} controller={controller} disabled={!visible || !ready || !ptyWritable} />
          <TerminalQueue state={state} controller={controller} draft={text} canAdd={canQueue}
            onSend={(mode) => void sendDuringTurn(text, mode)} hasAttachments={!!attachments.length || !!annotations.length}
            disabled={!visible || !ready || !ptyWritable}
            setDraft={(value) => {
              setDraft((current) => ({ ...current, text: appendComposerSeed(current.text, value) }))
              textarea.current?.focus()
            }} />
        </div>
        <AnnotationBar annotations={annotations} contentWidthClassName={width} onRemove={(id) => {
          setDraft((current) => ({ ...current, annotations: current.annotations?.filter((item) => item.id !== id) }))
        }} />
        <Composer
          agent={agent} terminalScope={{ targetId, cwd, canStop: writable, canQueue, inputRef: textarea }}
          contentWidthClassName={width} suggestionBoundaryRef={scroll}
          value={text} annotationCount={annotations.length} onChange={(text) => setDraft((previous) => ({
            ...previous, text, attachments: retainDraftAttachments(previous.text, text, previous.attachments),
          }))}
          running={!!state?.working} sending={!!state?.sending}
          error={actionError} onClearError={() => setActionError(null)}
          onSend={send} onInterrupt={() => run((chat) => chat.stop(), t('停止失败'))}
          slash={{
            items: slashItems,
            loading: state?.skillsLoading,
            skills: [], knownSkills, onSkillsChange: () => {}, onCommand: () => {},
          }}
          shortcuts={{ entries: shortcuts, sendBlocked: !writable, queued: false }}
          attach={{
            attachments, imageSupport: { allowed: true, reason: null },
            blockedReason: pending ?? (unsupported ? t('请在终端中输入命令。') : !writable ? t('请到终端检查提示或未发送的输入。') : null),
            onAddFiles: ready ? addFiles : undefined,
            onRemoveAttachment: (id) => {
              const item = attachments.find((entry) => entry.id === id)
              if (!item) return
              setDraft((current) => removeChatAttachments(current, [item]))
              textarea.current?.focus()
            },
          }}
          leading={<><span className="inline-flex h-8 items-center gap-1.5 px-2.5 text-ui">
            <AgentIcon agent={agent} size={14} />{agentLabel(agent)}
          </span>
          <AccessMenu mode={state?.permissionMode} label={t('权限设置')} disabled={!canCommand}
            tip={state?.permissionMode ? t('访问模式：{mode}', { mode: terminalPermissionLabel(state.permissionMode) }) : t('权限设置')}>
            {state?.canCyclePermission ? terminalPermissionModes.map((mode) => (
              <AccessMenuItem key={mode} mode={mode} selected={state.permissionMode === mode} disabled={!canCommand}
                onSelect={() => {
                  if (state.permissionMode === mode || submitting.current) return
                  setActionError(null)
                  void controller.current?.setPermissionMode(mode)
                }}>
                {terminalPermissionLabel(mode)}
              </AccessMenuItem>
            )) : <MenuItem icon={<SquareTerminal size={16} aria-hidden />} onSelect={onShowTerminal}>
              {t('请在终端中切换权限模式')}
            </MenuItem>}
            <MenuSeparator />
            <MenuItem icon={<Settings2 size={16} aria-hidden />} disabled={!canCommand}
              onSelect={() => void sendCommand('/permissions')}>{t('管理权限规则')}</MenuItem>
          </AccessMenu>
          <TerminalModelMenu targetId={targetId} disabled={!canCommand} state={state} sendCommand={sendCommand}
            setOption={(setting) => {
              const model = state?.model
              if (!canCommand || submitting.current || !model) return
              void run(async (chat) => {
                const sent = await chat.setModelOption(model, setting)
                if (sent && 'fastMode' in setting && controller.current === chat) {
                  useCodex.setState({ notice: terminalCommandNotice('/fast') })
                }
              }, t('终端输入发送失败'))
            }} /></>}
          trailing={<>
            {state?.sending && !state.permissionTarget && (!state.delivery || state.delivery === 'sending') &&
              <Spinner label={t('正在发送…')} />}
            {visible && state?.tokenUsage !== undefined && <ContextUsagePopover agent={agent} terminal={state} />}
          </>}
          footer={status}
        />
      </div>
    </div>
  )
}

function TerminalModelMenu({ targetId, disabled, state, sendCommand, setOption }: {
  targetId: string
  disabled: boolean
  state: TerminalChatState | null
  sendCommand: (text: string) => Promise<boolean>
  setOption: (setting: TerminalModelSetting) => void
}) {
  const { model, effort, fastMode, effortPicker, commandPicker } = state ?? {}
  const key = sessionKey(targetId, 'claude')
  const list = useModels((s) => s.lists[key])
  const hidden = useSetting((settings) => settings.general.hiddenModels?.claude)
  const models = list?.models ?? []
  const [open, setOpen] = useState(false)
  const choices = terminalModelChoices(models, model, !!state?.modelIds, hidden, state ?? undefined)
  const [pendingSpeed, setPendingSpeed] = useState<boolean>()
  useEffect(() => { setPendingSpeed(undefined) }, [open, model, fastMode, choices.speeds.length])
  const inline = choices.efforts.length > 0
  const apply = (setting: TerminalModelSetting) => {
    if (disabled) return
    setOpen(false)
    setOption(setting)
  }
  useEffect(() => { if (disabled) setOpen(false) }, [disabled])

  // 复用目标连接预取的列表。首次打开或读取失败时补查元数据，不创建 SDK 对话。
  const load = async (refresh = false) => {
    if (list?.loading || (!refresh && models.length && !list?.error)) return
    if (!await useCodex.getState().ensureOpen(targetId, 'claude')) return
    const session = useCodex.getState().sessions[key]
    const store = useModels.getState()
    if (session?.opened && !store.lists[key]?.loading) await store.load(targetId, 'claude', session.rpc, true, refresh)
  }
  const run = (command: string) => {
    if (disabled) return
    setOpen(false)
    void sendCommand(command)
  }

  return (
    <ModelPickerPopover agent="claude" open={open} setOpen={(next) => {
      setOpen(next)
      if (next) void load()
    }} models={choices.options} selectedModel={choices.selected} loading={list?.loading} error={list?.error}
      source={state?.modelIds ? choices.options[0]?.aliasFallback ? t('模型别名') : t('目标机模型缓存') : undefined}
      pick={(id) => run('/model ' + id)} reload={() => void load(true)}
      actions={inline && <IconButton size="sm" label={t('在终端中选择模型')} onClick={() => run('/model')}>
        <SquareTerminal size={14} aria-hidden />
      </IconButton>}
      trigger={(
        <button type="button" className={modelTriggerClass} aria-label={t('切换模型')} disabled={disabled}
          aria-description={fastMode ? t('快速') : undefined}
          data-qn-tip={open ? undefined : choices.tooltip} data-qn-tip-align="start">
          {fastMode && <Zap size={13} className="shrink-0 text-qn-warn" aria-hidden />}
          <span className="truncate">{choices.label}</span>
          {effort && <span className="shrink-0">· {effortLabel(effort)}</span>}
          <ChevronDown className="shrink-0" size={14} aria-hidden />
        </button>
      )}>
      <ModelSettings efforts={choices.efforts} selectedEffort={effort} speeds={choices.speeds}
        selectedSpeed={choices.speedId}
        onEffort={(value) => { if (value !== effort) apply({ effort: value }) }}
        onSpeed={(id) => setPendingSpeed(id === choices.speedId ? undefined : id === 'fast')}>
        {pendingSpeed !== undefined && choices.speeds.length > 0 && (
          <div className="space-y-2">
            <p role="status" className="text-ui-sm text-qn-muted">{terminalSpeedConfirmation(pendingSpeed)}</p>
            <div className="flex justify-end gap-2">
              <button type="button" className="qn-button-subtle" onClick={() => setPendingSpeed(undefined)}>{t('取消')}</button>
              <button type="button" className="qn-button" onClick={() => apply({ fastMode: pendingSpeed })}>{t('确认切换')}</button>
            </div>
          </div>
        )}
      </ModelSettings>
      {!inline && <div className="shrink-0 border-t border-qn-border p-1.5">
        <button type="button" className={cn(menuItemClass, 'w-full text-qn-text hover:bg-qn-hover focus-visible:bg-qn-hover')} onClick={() => run('/model')}>
          <SquareTerminal size={16} className="text-qn-muted" aria-hidden />{t('在终端中选择模型')}
        </button>
        {effortPicker && <button type="button" className={cn(menuItemClass, 'w-full text-qn-text hover:bg-qn-hover focus-visible:bg-qn-hover')} onClick={() => run('/effort')}>
          <SlidersHorizontal size={16} className="text-qn-muted" aria-hidden />{commandPicker ? t('调整思考强度') : t('在终端中调整思考强度')}
        </button>}
      </div>}
    </ModelPickerPopover>
  )
}
