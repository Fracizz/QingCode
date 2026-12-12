import type { AgentKind, TermInfo } from '@qn/protocol'
import { CLAUDE_TERMINAL_COMMANDS, isTerminalChatCommand, createTerminalChat, isImagePath, retainDraftAttachments, t, translateMessage, type TerminalChatController, type TerminalChatRpc, type TerminalChatState } from '@qn/codex-client'
import { Check, ChevronDown, Shield, SquareTerminal } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AgentIcon } from '../../components/AgentIcon'
import { Composer } from '../../components/Composer'
import { ChatHistoryButton, ChatJumpToBottom } from '../../components/ChatTranscript'
import { MessageItem, TurnProgress } from '../../components/MessageItem'
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from '../../components/primitives'
import { ErrorNote, Spinner } from '../../components/ui'
import { MessageFileContext } from '../../components/useMessageFileContext'
import { call } from '../../lib/backend'
import { cn } from '../../lib/cn'
import { friendlyError } from '../../lib/errors'
import { agentLabel, sessionKey } from '../../lib/agents'
import { useCodex } from '../../store/codex'
import { useModels } from '../../store/models'
import { useSetting } from '../settings/settingsStore'
import { readImage } from '../../lib/attachmentIo'
import { attachmentsBlocking, uniqueImageName, type FileAttachment } from '../../lib/attachments'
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
  onShowTerminal: () => void
  inline: boolean
  onBlocked: (blocked: boolean) => void
  onCommand: () => void
  status?: ReactNode
}

export function TerminalChatPane({
  agent, targetId, info, sessionId, projectCwd, visible, focused, ready, ptyWritable, screen, onShowTerminal, status, inline, onBlocked, onCommand,
}: Props) {
  const { termId } = info
  const cwd = info.agentCwd ?? info.cwd
  const [state, setState] = useState<TerminalChatState | null>(null)
  const [{ text: draft, attachments }, setDraft] = useState<TerminalChatDraft>({ text: '', attachments: [] })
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
  const [showJump, setShowJump] = useState(false)
  const scrollToBottom = () => {
    pinned.current = true
    setShowJump(false)
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }
  const shortcuts = useComposerShortcuts((s) => s.shortcuts)
  const width = useUi((s) => CHAT_CONTENT_WIDTH_CLASS[s.chatWidth])
  const context = useMemo(() => ({ targetId, cwd }), [targetId, cwd])

  useEffect(() => {
    // 与终端一样向当前目标转发，参数里的终端与会话身份由控制器绑定。
    const rpc: TerminalChatRpc = {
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
  }, [targetId, termId, sessionId, screen])

  useEffect(() => {
    controller.current?.setVisible?.(visible)
  }, [visible, targetId, termId, sessionId, screen])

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
    const follow = () => { if (pinned.current) box.scrollTop = box.scrollHeight }
    follow()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(follow)
    observer.observe(box)
    observer.observe(body)
    return () => observer.disconnect()
  }, [visible])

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

  useEffect(() => {
    if (visible) onBlocked(!!state?.blocked)
  }, [visible, state?.blocked, onBlocked])

  const writable = !!(visible && ready && ptyWritable && state?.writable && !state.blocked && !state.sending)
  const pending = attachmentsBlocking(attachments)
  const unsupported = /^[!/]/u.test(draft.trimStart()) && (attachments.length > 0 || !isTerminalChatCommand(draft.trim(), !!state?.modelIds))
  const canCommand = writable && !state?.working
  const descriptions = {
    model: t('切换模型'), permissions: t('权限设置'), compact: t('压缩对话'), context: t('上下文'),
    cost: t('费用'), usage: t('用量'), status: t('状态'), plan: t('计划模式'), help: t('帮助'),
  }

  const upload = async (files: File[], batch: FileAttachment[]) => {
    const chat = controller.current
    setActionError(null)
    try {
      const result = await prepareTerminalAttachments(targetId, info, files.map((file) => ({ kind: 'file', file })))
      if (controller.current !== chat) return
      const added = result.paths.map((path, index) => ({ path, pasted: result.pasted[index] === true }))
      useTerminalAttachments.getState().record(terminalAttachmentKey(targetId, termId), added)
      const resolved = new Map<FileAttachment, TerminalChatAttachment>()
      await Promise.all(added.map(async ({ path }, index) => {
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

  const sendCommand = async (text: string) => {
    if (!canCommand || submitting.current) return false
    submitting.current = true
    let sent = false
    try {
      await run(async (chat) => {
        sent = await chat.send(text.trim())
        if (controller.current === chat) onCommand()
      }, t('终端输入发送失败'))
      return sent
    } finally {
      submitting.current = false
    }
  }

  const send = async (value: string) => {
    if (!writable || state?.working || pending || submitting.current) return false
    if (!attachments.length && isTerminalChatCommand(value.trim(), !!state?.modelIds)) {
      if (!await sendCommand(value)) return false
      setDraft((current) => current.text === value ? { ...current, text: '' } : current)
      return true
    }
    const message = terminalChatMessage(value, attachments)
    if (!message || /^[!/]/u.test(message.text.trimStart())) return false
    submitting.current = true
    let sent = false
    try {
      await run(async (chat) => {
        if (!await chat.send(message.text, message.images.length ? message.images : undefined) || controller.current !== chat) return
        sent = true
        scrollToBottom()
        setDraft((current) => {
          const remaining = removeChatAttachments(current, attachments)
          return current.text === value && !remaining.attachments.length ? { text: '', attachments: [] } : remaining
        })
      }, t('终端输入发送失败'))
      return sent
    } finally {
      submitting.current = false
    }
  }

  return (
    <div ref={pane} inert={!visible}
      className={cn('qn-scroll absolute inset-x-0 bottom-0 flex min-h-0 min-w-0 flex-col overflow-y-auto bg-qn-bg [container-type:size]', inline ? 'top-[55%]' : 'top-0', !visible && 'invisible pointer-events-none')}>
      <div className="relative min-h-12 flex-1">
        <div ref={scroll} tabIndex={0} aria-label={t('聊天记录')} className="qn-scroll h-full overflow-y-auto px-6"
          onScroll={(event) => {
            if (!visible) return
            const box = event.currentTarget
            pinned.current = box.scrollHeight - box.scrollTop - box.clientHeight < 24
            setShowJump(!pinned.current)
          }}>
          <div ref={content} className={cn('mx-auto min-w-0 space-y-3 py-2', width)}>
            {state?.hasEarlier && <ChatHistoryButton disabled={!ready || state.loading} onClick={() => {
              pinned.current = false
              void run((chat) => chat.earlier(), t('读取聊天记录失败'))
            }}>{t('加载更早的消息')}</ChatHistoryButton>}
            <MessageFileContext.Provider value={context}>
              {state?.items.map((item) => <div key={item.id} className="min-w-0">
                <MessageItem item={item} attachmentContext={context} />
              </div>)}
            </MessageFileContext.Provider>
            {(state === null || state.loading) && ready && <Spinner label={t('正在读取聊天记录…')} />}
            {state?.working && !state.blocked && <TurnProgress />}
          </div>
        </div>
        {showJump && <ChatJumpToBottom onClick={scrollToBottom} />}
      </div>
      <div ref={bottom} className="shrink-0">
        <div className="qn-scroll max-h-24 overflow-y-auto px-6">
          <div className={cn('mx-auto space-y-1', width)}>
            {state?.error && <ErrorNote message={state.error} />}
            {state?.notice && <p role="status" className="whitespace-pre-wrap break-words text-ui-xs text-qn-muted">{state.notice}</p>}
            {(state?.blocked || unsupported) && <div className="flex flex-wrap items-center gap-2 text-ui-sm text-qn-warn" role="status">
              <span>{state?.blocked ? t('终端正在等待审批或回答。') : t('请在终端中输入命令。')}</span>
              <button type="button" className="qn-button-subtle" onClick={onShowTerminal}>{t('前往终端')}</button>
            </div>}
          </div>
        </div>
        <Composer
          agent={agent} terminalScope={{ targetId, cwd, canStop: writable, inputRef: textarea }}
          contentWidthClassName={width} suggestionBoundaryRef={scroll}
          value={draft} onChange={(text) => setDraft((previous) => ({
            text, attachments: retainDraftAttachments(previous.text, text, previous.attachments),
          }))}
          running={!!state?.working} sending={!!state?.sending}
          error={actionError} onClearError={() => setActionError(null)}
          onSend={send} onInterrupt={() => run((chat) => chat.stop(), t('停止失败'))}
          slash={{
            items: CLAUDE_TERMINAL_COMMANDS.map((name) => ({ id: name, kind: 'native', name, description: descriptions[name] })),
            skills: [], knownSkills: [], onSkillsChange: () => {}, onCommand: () => {},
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
          leading={<><button type="button" className="qn-composer-control inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-ui"
            onClick={onShowTerminal} data-qn-tip={t('前往终端')}>
            <AgentIcon agent={agent} size={14} />{agentLabel(agent)}<SquareTerminal size={14} aria-hidden />
          </button>
          <button type="button" className="qn-composer-control inline-flex size-8 items-center justify-center rounded-lg"
            aria-label={t('权限设置')} data-qn-tip={t('权限设置')} disabled={!canCommand} onClick={() => void sendCommand('/permissions')}>
            <Shield size={16} aria-hidden />
          </button>
          <TerminalModelMenu targetId={targetId} disabled={!canCommand} model={state?.model}
            modelIds={!!state?.modelIds} sendCommand={sendCommand} /></>}
          trailing={state?.sending && <Spinner label={t('正在发送…')} />}
          footer={status}
        />
      </div>
    </div>
  )
}

function TerminalModelMenu({ targetId, disabled, model, modelIds, sendCommand }: {
  targetId: string
  disabled: boolean
  model?: string
  modelIds: boolean
  sendCommand: (text: string) => Promise<boolean>
}) {
  const key = sessionKey(targetId, 'claude')
  const list = useModels((s) => s.lists[key])
  const hidden = useSetting((settings) => settings.general.hiddenModels?.claude)
  const models = list?.models ?? []
  const selected = models.find((item) => item.model === model) ??
    models.find((item) => item.model !== 'default' && model && item.resolvedModel === model)
  const showModel = model && !selected?.hidden && !hidden?.includes(model) && !(selected && hidden?.includes(selected.model))
  const label = showModel ? translateMessage(selected?.displayName ?? model) : t('模型')
  const options = models.filter((item) => !item.hidden && !hidden?.includes(item.model) &&
    isTerminalChatCommand('/model ' + item.model, modelIds))

  // 复用目标连接预取的列表。首次打开或读取失败时补查元数据，不创建 SDK 对话。
  const load = async () => {
    if (list?.loading || (models.length && !list?.error)) return
    if (!await useCodex.getState().ensureOpen(targetId, 'claude')) return
    const session = useCodex.getState().sessions[key]
    const store = useModels.getState()
    if (session?.opened && !store.lists[key]?.loading) await store.load(targetId, 'claude', session.rpc, true)
  }

  return (
    <Menu onOpenChange={(open) => { if (open) void load() }}>
      <MenuTrigger asChild>
        <button type="button" className="qn-composer-control inline-flex h-8 min-w-0 max-w-[16rem] items-center gap-1 rounded-lg px-2.5 text-ui"
          aria-label={t('切换模型')} data-qn-tip={showModel ? model : undefined} disabled={disabled}>
          <span className="truncate">{label}</span><ChevronDown className="shrink-0" size={14} aria-hidden />
        </button>
      </MenuTrigger>
      <MenuContent side="top" align="start" className="qn-chat-float qn-scroll max-h-[min(24rem,var(--radix-dropdown-menu-content-available-height))] max-w-xs overflow-y-auto">
        {!models.length && list?.loading && <MenuLabel>{t('正在加载模型…')}</MenuLabel>}
        {list?.error && <MenuLabel>{t('加载模型列表失败')}</MenuLabel>}
        {options.length > 0 && <>
          {modelIds && <MenuLabel>{options[0]?.aliasFallback ? t('模型别名') : t('目标机模型缓存')}</MenuLabel>}
          {options.map((item) => (
            <MenuItem key={item.model} hint={selected === item && <Check size={14} aria-hidden />}
              data-qn-tip={item.resolvedModel ?? item.model} onSelect={() => void sendCommand('/model ' + item.model)}>
              {translateMessage(item.displayName)}
            </MenuItem>
          ))}
          <MenuSeparator />
        </>}
        <MenuItem onSelect={() => void sendCommand('/model')}>{t('在终端中选择模型')}</MenuItem>
      </MenuContent>
    </Menu>
  )
}
