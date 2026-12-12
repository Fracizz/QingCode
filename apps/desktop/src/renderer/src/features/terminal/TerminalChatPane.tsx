import type { TermInfo } from '@qn/protocol'
import { basename, createTerminalChat, isImagePath, t, translateMessage, type TerminalChatController, type TerminalChatRpc, type TerminalChatState } from '@qn/codex-client'
import { ArrowUp, Paperclip, Square, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChatHistoryButton } from '../../components/ChatTranscript'
import { MessageItem, TurnProgress } from '../../components/MessageItem'
import { ErrorNote, IconButton, Spinner } from '../../components/ui'
import { MessageFileContext } from '../../components/useMessageFileContext'
import { call } from '../../lib/backend'
import { cn } from '../../lib/cn'
import { friendlyError } from '../../lib/errors'
import { formatMention } from '../composer/mentions'
import { receiveTerminalProjectInput } from '../composer/projectMention'
import { SEND_KEY_BINDINGS } from '../settings/settingsModel'
import { useSetting } from '../settings/settingsStore'
import { isTerminalDockExpanded } from './dockState'
import { terminalAttachmentKey, useTerminalAttachments } from './terminalAttachmentHistory'
import { prepareTerminalAttachments } from './terminalAttachmentUpload'
import { appendComposerSeed } from './terminalComposerModel'

type Props = {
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
  status?: ReactNode
}

type DraftAttachment = { path: string; pasted: boolean }

export function TerminalChatPane({
  targetId, info, sessionId, projectCwd, visible, focused, ready, ptyWritable, screen, onShowTerminal, status,
}: Props) {
  const { termId } = info
  const cwd = info.agentCwd ?? info.cwd
  const [state, setState] = useState<TerminalChatState | null>(null)
  const [draft, setDraft] = useState('')
  const [attachments, setAttachments] = useState<DraftAttachment[]>([])
  const [uploading, setUploading] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const controller = useRef<TerminalChatController | null>(null)
  const submitting = useRef(false)
  const uploadInProgress = useRef(false)
  const pane = useRef<HTMLDivElement>(null)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const sendKey = useSetting((settings) => settings.general.sendKey)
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
      termId,
      preferred: isTerminalDockExpanded,
      fill: (text) => {
        setDraft((previous) => appendComposerSeed(previous, text))
        textarea.current?.focus()
        return true
      },
    })
  }, [targetId, projectCwd, termId, visible, focused])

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

  const canSend = Boolean(visible && ready && ptyWritable && state?.writable
    && !state.blocked && !state.working && !state.sending && !uploading && (draft.trim() || attachments.length))
  const addFiles = async (files: File[]) => {
    const chat = controller.current
    if (!chat || !ready || !files.length || uploadInProgress.current) return
    uploadInProgress.current = true
    setUploading(true)
    setActionError(null)
    try {
      const result = await prepareTerminalAttachments(targetId, info, files.map((file) => ({ kind: 'file', file })))
      if (controller.current !== chat) return
      const added = result.paths.map((path, index) => ({ path, pasted: result.pasted[index] === true }))
      useTerminalAttachments.getState().record(terminalAttachmentKey(targetId, termId), added)
      setAttachments((previous) => [...new Map([...previous, ...added].map((item) => [item.path, item])).values()])
      if (result.skipped.length) {
        setActionError(t('已跳过无法上传的项目（如文件夹）：{names}', { names: result.skipped.join(', ') }))
      }
    } catch (error) {
      if (controller.current === chat) setActionError(translateMessage(friendlyError(error, t('附件上传失败'))))
    } finally {
      uploadInProgress.current = false
      if (controller.current === chat) setUploading(false)
    }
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

  const send = async () => {
    if (!canSend || submitting.current || uploadInProgress.current) return
    submitting.current = true
    const images = attachments.filter(({ path }) => isImagePath(path)).map(({ path }) => path)
    const files = attachments.filter(({ path }) => !isImagePath(path)).map(({ path }) => formatMention(path))
    const text = [draft.trim() ? draft : '', ...files].filter(Boolean).join('\n')
    try {
      await run(async (chat) => {
        if (!await chat.send(text, images.length ? images : undefined) || controller.current !== chat) return
        pinned.current = true
        if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
        setDraft((current) => current === draft ? '' : current)
        setAttachments((current) => current.filter((item) => !attachments.includes(item)))
      }, t('终端输入发送失败'))
    } finally {
      submitting.current = false
    }
  }

  return (
    <div ref={pane} inert={!visible}
      className={cn('@container absolute inset-0 flex min-h-0 min-w-0 flex-col overflow-hidden bg-qn-bg', !visible && 'invisible pointer-events-none')}>
      <div ref={scroll} tabIndex={0} aria-label={t('聊天记录')} className="qn-scroll min-h-0 flex-1 overflow-y-auto"
        onScroll={(event) => {
          if (!visible) return
          const box = event.currentTarget
          pinned.current = box.scrollHeight - box.scrollTop - box.clientHeight < 24
        }}>
        <div ref={content} className="mx-auto max-w-3xl min-w-0 space-y-3 px-3 py-2">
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
      <form className="qn-scroll max-h-3/4 shrink-0 overflow-y-auto px-2 pb-2" onSubmit={(event) => { event.preventDefault(); void send() }}
        onDragOver={(event) => {
          if (ready && event.dataTransfer.types.includes('Files')) event.preventDefault()
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.files.length) return
          event.preventDefault()
          void addFiles(Array.from(event.dataTransfer.files))
        }}>
        <div className="mx-auto max-w-3xl space-y-1">
          {(state?.error || actionError) && <ErrorNote message={actionError || state?.error || ''} />}
          {state?.notice && <p role="status" className="whitespace-pre-wrap break-words text-ui-xs text-qn-muted">{state.notice}</p>}
          {state?.blocked && <div className="flex flex-wrap items-center gap-2 text-ui-sm text-qn-warn" role="status">
            <span>{t('终端正在等待审批或回答。')}</span>
            <button type="button" className="qn-button-subtle" onClick={onShowTerminal}>{t('前往终端')}</button>
          </div>}
          <div className="rounded-xl border border-qn-outline bg-qn-panel focus-within:border-qn-outline-hover">
            {attachments.length > 0 && <ul className="qn-scroll flex max-h-16 flex-wrap gap-1 overflow-y-auto px-2 pt-2">
              {attachments.map((item) => (
                <li key={item.path} className="flex max-w-full items-center gap-1 rounded-md bg-qn-hover px-1.5 text-ui-xs text-qn-muted">
                  <span className="min-w-0 truncate" data-qn-tip={item.path}>{basename(item.path) || item.path}</span>
                  <IconButton size="sm" label={t('移除附件 {name}', { name: basename(item.path) || item.path })}
                    onClick={() => setAttachments((previous) => previous.filter((entry) => entry !== item))}><X size={13} /></IconButton>
                </li>
              ))}
            </ul>}
            <textarea ref={textarea} rows={2} value={draft} onChange={(event) => setDraft(event.target.value)}
              aria-label={t('聊天输入')} placeholder={t('输入消息…')}
              className="qn-scroll block w-full resize-none bg-transparent px-2 pt-2 text-ui-sm text-qn-text outline-none placeholder:text-qn-muted"
              onPaste={(event) => {
                if (!event.clipboardData.files.length) return
                event.preventDefault()
                void addFiles(Array.from(event.clipboardData.files))
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.altKey || event.nativeEvent.isComposing || event.keyCode === 229) return
                const shortcut = `${event.ctrlKey || event.metaKey ? 'Ctrl+' : ''}${event.shiftKey ? 'Shift+' : ''}Enter`
                const { send: sendShortcut, newline } = SEND_KEY_BINDINGS[sendKey]
                if (shortcut === sendShortcut) {
                  event.preventDefault()
                  if (!event.repeat) void send()
                } else if (shortcut === newline && newline === 'Ctrl+Enter') {
                  event.preventDefault()
                  const area = event.currentTarget
                  area.setRangeText('\n', area.selectionStart, area.selectionEnd, 'end')
                  setDraft(area.value)
                }
              }} />
            <div className="flex items-center gap-1 p-1">
              <input ref={fileInput} hidden type="file" multiple onChange={(event) => {
                const files = Array.from(event.currentTarget.files ?? [])
                event.currentTarget.value = ''
                void addFiles(files)
              }} />
              <IconButton size="sm" label={t('添加附件')} disabled={!ready || uploading} onClick={() => fileInput.current?.click()}>
                <Paperclip size={15} />
              </IconButton>
              {uploading && <Spinner label={t('正在上传附件…')} />}
              <div className="flex-1" />
              {state?.sending && <Spinner label={t('正在发送…')} />}
              {state?.working
                ? <IconButton size="sm" label={t('停止')} disabled={!ready || !ptyWritable || state.blocked}
                    onClick={() => void run((chat) => chat.stop(), t('停止失败'))}><Square size={14} fill="currentColor" /></IconButton>
                : <IconButton size="sm" label={t('发送')} disabled={!canSend} onClick={() => void send()}><ArrowUp size={16} /></IconButton>}
            </div>
          </div>
          {status && <div className="flex flex-wrap items-baseline justify-end gap-x-3 text-ui-xs text-qn-muted">{status}</div>}
        </div>
      </form>
    </div>
  )
}
