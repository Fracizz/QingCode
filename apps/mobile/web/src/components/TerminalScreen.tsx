import { AGENT_CAPABILITIES, agentLabel, inputHistory, readTerminalConversationMarkdown, t, terminalRewindStep } from '@qn/codex-client'
import type { TerminalQueueNewChat } from '../../../../desktop/src/renderer/src/features/terminal/TerminalQueue'
import { useTerminalRewindClose } from '../../../../desktop/src/renderer/src/features/terminal/useTerminalRewindClose'
import { ArrowDownToLine, ArrowUp, ArrowUpToLine, BookOpen, ChevronDown, ChevronUp, ClipboardPaste, Copy, CornerDownLeft, Ellipsis, FileText, GitBranch, History, ImagePlus, Keyboard, Minus, Paperclip, Pencil, Plus, Search, SquareTerminal, TextCursorInput, Type, X } from 'lucide-react'
import type { TermExitInfo, TerminalChatReadResult, TermInfo } from '@qn/protocol'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { browserBuild } from '../browserGateway'
import { prepareBrowserImages } from '../browserImages'
import { callDevice } from '../client'
import { copyWithFeedback } from '../clipboard'
import { fileTransferHandlers } from '../fileTransfer'
import { isDraftImage, MAX_IMAGES } from '../composerLogic'
import { isAbsolutePath } from '../fileLinks'
import { useMobilePreferences } from '../mobilePreferences'
import { projectRpc } from '../projectApi'
import { friendlyError } from '../state'
import { MOBILE_TERMINAL_UPLOAD_BYTES, terminalPastePath, terminalRelativePath, useTerminalLaunch } from '../terminalLaunch'
import { appendSharedText, useTerminalShareReceiver, type TerminalShareReceiver } from '../shareDraft'
import { useApp } from '../store'
import { addTerminalUploads, terminalUploadNames, type TerminalChatDraft, type TerminalChatImage } from '../terminalChatDraft'
import type { MobileTerminalKey } from '../agents'
import { MAX_TERMINAL_FONT, MIN_TERMINAL_FONT, readTerminalComposer, readTerminalFont, readTerminalQuickKeys, saveTerminalComposer, saveTerminalFont, saveTerminalQuickKeys } from '../terminalPreferences'
import type { Project } from '../types'
import { registerBackHandler } from '../workspace'
import { mobileHistoryScope } from './InputHistoryDialog'
import { SearchField } from './SearchField'
import { TerminalChat } from './TerminalChat'
import { TerminalProgramScroll } from './TerminalProgramScroll'
import { mountTerminal, type TerminalControls, type TerminalScrollState, type TerminalStatus } from './terminalSession'
import { Button, Dialog, Loading, LoadingIcon, Note, SheetAction } from './ui'
import { useTerminalDraftInput } from './useTerminalDraftInput'
import { toast } from '../toast'

const quickKeys = () => [
  ['Esc', '\x1b', 'Esc'], ['Tab', '\t', 'Tab'], ['^C', '\x03', 'Ctrl+C'], ['⇧Tab', '\x1b[Z', 'Shift+Tab'],
  ['↑', '\x1b[A', t('上方向键')], ['↓', '\x1b[B', t('下方向键')], ['⌫', '\x7f', t('退格')],
  ['←', '\x1b[D', t('左方向键')], ['→', '\x1b[C', t('右方向键')],
] as const
const extraKeys = [
  ['Enter', '\r'], ['Home', '\x1b[H'], ['End', '\x1b[F'], ['PgUp', '\x1b[5~'], ['PgDn', '\x1b[6~'],
  ['Ctrl+D', '\x04'], ['Ctrl+L', '\x0c'], ['Ctrl+U', '\x15'], ['Ctrl+Z', '\x1a'], ['Shift+←', '\x1b[1;2D'],
] as const

/** 一次从相册上传的图片数；压缩后合计不超过网关单个上传上限，保证每张都能通过。 */
const TERMINAL_MAX_IMAGES = 4

type UploadItem = { name: string; data: string; image: boolean; preview?: string }

type ChatView = {
  sessionId: string
  visible: boolean
  draft?: TerminalChatDraft
  setDraft: (update: (current: TerminalChatDraft) => TerminalChatDraft) => void
  onTerminal: () => void
  onUnsupported: () => void
  onContinueInNewChat?: (forkAt?: string) => void
  /** 排队消息「新对话开始 / 新对话继续」。 */
  queueNewChat?: TerminalQueueNewChat
  onStartupSettled?: () => void
}

export function TerminalScreen({ desktopId, project, info, menu, onCloseMenu, onCloseTerminal, onRename, onFork, onExit, busy, draft, setDraft, chat,
  chatHeader, onClosePage, shareRequestId }: {
  desktopId: string
  project: Project
  info: TermInfo
  menu: boolean
  onCloseMenu: () => void
  onCloseTerminal: () => void
  onRename: () => void
  onFork?: () => void
  onExit: (termId: string, exit: TermExitInfo) => void
  busy: boolean
  draft: string
  setDraft: Dispatch<SetStateAction<string>>
  chat?: ChatView
  chatHeader?: ReactNode
  onClosePage?: () => void
  shareRequestId?: number
}) {
  const host = useRef<HTMLDivElement>(null)
  const rawView = useRef<HTMLDivElement>(null)
  const projectRef = useRef(project)
  const infoRef = useRef(info)
  const controls = useRef<TerminalControls | null>(null)
  const [copying, setCopying] = useState(false)
  const connected = useApp((s) => s.eventsConnected)
  const targetState = useApp((s) => s.targetStates[project.targetId]?.state)
  const requestConnect = useApp((s) => s.requestConnect)
  const ready = connected && (targetState === undefined || targetState === 'ready')
  const [status, setStatus] = useState<TerminalStatus>({ attaching: false, writable: false, historyLost: false, exit: info.exit, error: null })
  const [font, setFont] = useState(readTerminalFont)
  const [extra, setExtra] = useState<'keys' | 'font' | 'keySettings' | null>(null)
  const [preferredKeys, setPreferredKeys] = useState(() => readTerminalQuickKeys() ?? quickKeys().map(([name]) => name))
  const [scroll, setScroll] = useState<TerminalScrollState>({ reading: false, revealed: false, atTop: false, program: null, canJump: false })
  const [historyNoticeClosed, setHistoryNoticeClosed] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const openChatFind = useRef<(() => void) | null>(null)
  const [query, setQuery] = useState('')
  const [found, setFound] = useState(true)
  const [selectableText, setSelectableText] = useState<string | null>(null)
  const [writing, setWriting] = useState(false)
  const [uploading, setUploading] = useState(false)
  const uploadDestination = useRef<ChatView | undefined>(undefined)
  const chatInput = useRef<HTMLTextAreaElement>(null)
  const chatSession = useRef(chat?.sessionId)
  chatSession.current = chat?.sessionId
  const picker = useRef<HTMLInputElement>(null)
  const imagePicker = useRef<HTMLInputElement>(null)
  const imageCompression = useMobilePreferences((state) => state.imageCompression)
  const enterSends = useMobilePreferences((state) => state.terminalSendKey) === 'send'
  const chatEnterSends = useMobilePreferences((state) => state.sendKey) === 'send'
  const updatePreferences = useMobilePreferences((state) => state.update)
  const [composerPreferred, setComposerPreferred] = useState(readTerminalComposer)
  // 有未发送草稿（含刚上传的附件路径）时始终展开，避免内容被藏起来。
  const composerOpen = composerPreferred || draft !== ''
  const focusDraft = useRef(false)
  const focusAfterUpload = useRef(false)
  const canUpload = useApp((s) => !!s.agentSettings?.agentTerminals)
  const desktopKeys = useApp((s) => s.agentSettings?.terminalKeys) ?? []
  const chatVisible = chat?.visible === true
  const onStartupSettled = chat?.onStartupSettled
  useEffect(() => {
    if (!chatVisible || status.exit || status.error) onStartupSettled?.()
  }, [chatVisible, status.exit, status.error, onStartupSettled])
  // 临时面板只改变原 xterm 的布局。按会话绑定，切换、断线后不自动交还键盘。
  const [inlineSession, setInlineSession] = useState<string>()
  const inline = chatVisible && inlineSession === chat.sessionId && ready && status.writable
  const chatActive = chatVisible && !inline
  useLayoutEffect(() => {
    if (!inline) {
      setInlineSession(undefined)
      return
    }
    return registerBackHandler(() => setInlineSession(undefined))
  }, [inline])
  const fingerprint = useApp((s) => s.connections.find((connection) => connection.id === desktopId)?.fp)
  const historyScope = mobileHistoryScope(desktopId, fingerprint, project.targetId, project.id)
  const historyEntries = useSyncExternalStore(inputHistory.subscribe, () => inputHistory.getEntries(chatVisible ? historyScope : null))
  const [forkableSession, setForkableSession] = useState<string>()
  const [historySession, setHistorySession] = useState<string>()
  useEffect(() => setHistorySession(undefined), [chatActive, chat?.sessionId, historyScope])
  const [lastChat, setLastChat] = useState<string>()
  const screenParsed = useRef<(() => void) | null>(null)
  const subscribeScreen = useCallback((listener: () => void) => {
    screenParsed.current = listener
    return () => { if (screenParsed.current === listener) screenParsed.current = null }
  }, [])

  useEffect(() => {
    if (!host.current) return
    const mounted = mountTerminal(host.current, desktopId, projectRef.current, infoRef.current,
      setStatus, setScroll, () => screenParsed.current?.())
    controls.current = mounted.api
    mounted.api.setInteractive(!rawView.current?.hasAttribute('inert'))
    return () => { controls.current = null; mounted.dispose() }
  }, [desktopId])
  useEffect(() => controls.current?.online(ready), [ready])
  useEffect(() => {
    if (chatVisible) setLastChat(chat?.sessionId)
  }, [chatVisible, chat?.sessionId])
  useLayoutEffect(() => {
    controls.current?.setInteractive(!chatActive)
    const focused = document.activeElement
    if (chatActive && focused instanceof HTMLElement && rawView.current?.contains(focused)) focused.blur()
  }, [chatActive])
  useEffect(() => {
    if (status.exit) onExit(info.termId, status.exit)
  }, [info.termId, onExit, status.exit])
  useEffect(() => {
    if (!searchOpen || chatVisible) return
    return registerBackHandler(() => {
      controls.current?.search('')
      setQuery('')
      setSearchOpen(false)
    })
  }, [searchOpen, chatVisible])

  const submit = async () => {
    if (chatVisible || writing || !status.writable) return
    setWriting(true)
    const text = draft
    const accepted = await controls.current?.write(text + '\r')
    if (accepted) setDraft((current) => current === text ? '' : current)
    setWriting(false)
  }
  /**
   * 上传到项目 .qingcode/terminal-paste/ 后把路径追加到草稿，由用户确认后再发送。
   * 每项在需要时才读取内容，图片先在手机上压缩，避免超过网关单个 700 KB 的上限。
   */
  const uploadAll = async (read: () => Promise<UploadItem[]>, destination?: ChatView) => {
    if (uploading) return
    setUploading(true)
    // 上传完成后展开草稿框，让用户看到填入的路径。
    if (!destination) setComposerPreferred(true)
    const paths: string[] = []
    const images: Omit<TerminalChatImage, 'name'>[] = []
    const imageName = terminalUploadNames(destination?.draft)
    try {
      for (const { name: original, data, image, preview } of await read()) {
        const name = destination && image ? imageName(original) : original
        const { path } = await projectRpc<{ path: string }>(project, 'mobile.term.upload', { name, data }, desktopId)
        if (destination) {
          // 图片交给共用控制器处理，保留上传返回的绝对路径与原始分隔符。
          if (typeof path === 'string' && isAbsolutePath(path) && !/[\x00-\x1f\x7f]/.test(path)) {
            if (image) images.push({ path, preview })
            else paths.push(path)
          } else toast(t('附件路径包含无法安全粘贴的字符'), { tone: 'error' })
        } else {
          const text = terminalPastePath(info.agent ? terminalRelativePath(path, info.cwd) : path, info.backend)
          if (text) paths.push(text)
          else toast(t('附件路径包含无法安全粘贴的字符'), { tone: 'error' })
        }
      }
    } catch (error) {
      toast(friendlyError(error, t('附件上传失败')), { tone: 'error' })
    } finally {
      if (destination && (paths.length || images.length)) {
        // 上传期间可能切到别的会话，那时输入框已不是这份草稿的，标签加在末尾。
        const input = chatSession.current === destination.sessionId ? chatInput.current : null
        const selection = input ? { value: input.value, start: input.selectionStart, end: input.selectionEnd } : undefined
        let caret = 0
        destination.setDraft((current) => {
          const next = addTerminalUploads(current, paths, images, selection)
          caret = next.caret
          return next.draft
        })
        requestAnimationFrame(() => { if (input?.isConnected) input.setSelectionRange(caret, caret) })
      } else if (paths.length) {
        setDraft((current) => `${current}${current && !/\s$/.test(current) ? ' ' : ''}${paths.join(' ')}`)
        focusAfterUpload.current = true
      }
      setUploading(false)
    }
  }
  const readFiles = async (files: File[], destination?: ChatView) => {
    const items: UploadItem[] = []
    for (const file of files) {
      if (file.size > MOBILE_TERMINAL_UPLOAD_BYTES) {
        toast(t('{name} 超过 700 KB，无法从手机上传', { name: file.name }), { tone: 'error' })
        continue
      }
      const data = await readBase64(file)
      const candidate = { name: file.name, mime: file.type, dataUrl: `data:${file.type};base64,${data}` }
      items.push({ name: file.name, data, image: file.type.startsWith('image/'),
        preview: destination && isDraftImage(candidate) ? candidate.dataUrl : undefined })
    }
    return items
  }
  const upload = (files: File[], destination?: ChatView) => {
    if (files.length) void uploadAll(() => readFiles(files, destination), destination)
  }
  /** 图片与对话输入框同一套选图与压缩：浏览器用系统选图，App 用原生相册（WebView 不支持文件选择框）。 */
  const readImages = async (files?: File[]): Promise<UploadItem[]> => {
    const options = { maxCount: TERMINAL_MAX_IMAGES, maxBytes: MOBILE_TERMINAL_UPLOAD_BYTES, compression: imageCompression }
    const result = files
      ? await prepareBrowserImages(files, { ...options, signal: new AbortController().signal })
      : await callDevice<{ images?: unknown[]; skipped?: number; overLimit?: number; heifUnsupported?: number }>('images.pick', options, 300_000)
    const images = Array.isArray(result?.images) ? result.images.filter(isDraftImage) : []
    if (result?.overLimit) toast(t('一次最多上传 {max} 张图片，已忽略多出的 {count} 张', { max: TERMINAL_MAX_IMAGES, count: result.overLimit }), { tone: 'warn' })
    if (result?.heifUnsupported) toast(t('有 {count} 张 HEIF 照片无法添加，请选择 JPEG 或 PNG', { count: result.heifUnsupported }), { tone: 'warn' })
    if (result?.skipped) toast(t('有 {count} 张图片无法添加，请检查图片格式或选择较小的图片', { count: result.skipped }), { tone: 'warn' })
    return images.map((image) => ({ name: image.name, data: image.dataUrl.replace(/^data:[^,]*,/, ''), image: true, preview: image.dataUrl }))
  }
  const uploadImages = (files?: File[], destination?: ChatView) => {
    if (!files || files.length) void uploadAll(() => readImages(files), destination)
  }
  /** 粘贴或拖入的内容可能混有图片和其他文件，图片先压缩，一并上传。 */
  const uploadTransferred = (files: File[], destination?: ChatView) => {
    const isImage = (file: File) => file.type.startsWith('image/') || /\.hei[cf]$/i.test(file.name)
    const images = files.filter(isImage)
    void uploadAll(async () => [
      ...images.length ? await readImages(images) : [],
      ...await readFiles(files.filter((file) => !isImage(file)), destination),
    ], destination)
  }
  /** 历史图片可能超过手机网关的单个上限，超出时先压缩。返回数量不足由调用方按失败处理。 */
  const uploadHistoryImages = async (files: File[]) => {
    const paths: string[] = []
    for (const file of files) {
      let { name } = file
      let data: string | undefined
      if (file.size <= MOBILE_TERMINAL_UPLOAD_BYTES) data = await readBase64(file)
      else {
        const { images } = await prepareBrowserImages([file], { maxCount: 1, maxBytes: MOBILE_TERMINAL_UPLOAD_BYTES,
          compression: imageCompression, signal: new AbortController().signal })
        const image = images.find(isDraftImage)
        if (image) ({ name, data } = { name: image.name, data: image.dataUrl.replace(/^data:[^,]*,/, '') })
      }
      if (!data) break
      const { path } = await projectRpc<{ path: string }>(project, 'mobile.term.upload', { name, data }, desktopId)
      if (typeof path !== 'string' || !isAbsolutePath(path) || /[\x00-\x1f\x7f]/.test(path)) break
      paths.push(path)
    }
    return paths
  }
  useLayoutEffect(() => {
    if (shareRequestId === undefined || !ready || !status.writable || uploading || writing) return
    const sessionId = info.agent?.sessionId
    const destination = chatVisible ? chat : undefined
    const stillSelected = () => useTerminalLaunch.getState().request?.id === shareRequestId &&
      useTerminalShareReceiver.getState().requestId === shareRequestId &&
      useApp.getState().activeId === desktopId && useApp.getState().eventsConnected &&
      infoRef.current.agent?.sessionId === sessionId
    const receiver: TerminalShareReceiver = {
      requestId: shareRequestId,
      images: !!destination && canUpload,
      imageCount: destination?.draft?.images.length ?? 0,
      maxUpload: TERMINAL_MAX_IMAGES,
      append: async (payload) => {
        if (!stillSelected()) return false
        if (!destination) {
          if (payload.images.length) return false
          setDraft((current) => appendSharedText(current, payload.text))
          return true
        }
        const added: Omit<TerminalChatImage, 'name'>[] = []
        if (payload.images.length) {
          if (!canUpload || payload.images.length > TERMINAL_MAX_IMAGES ||
              payload.images.length + (destination.draft?.images.length ?? 0) > MAX_IMAGES) return false
          setUploading(true)
          try {
            const nextName = terminalUploadNames(destination.draft)
            for (const image of payload.images) {
              if (!stillSelected()) return false
              const name = nextName(image.name)
              const { path } = await projectRpc<{ path: string }>(project, 'mobile.term.upload',
                { name, data: image.dataUrl.slice(image.dataUrl.indexOf(',') + 1) }, desktopId)
              if (typeof path !== 'string' || !isAbsolutePath(path) || /[\x00-\x1f\x7f]/.test(path)) return false
              added.push({ path, preview: image.dataUrl })
            }
          } finally {
            setUploading(false)
          }
        }
        if (!stillSelected() || chatSession.current !== destination.sessionId) return false
        destination.setDraft((current) => addTerminalUploads(
          { ...current, text: appendSharedText(current.text, payload.text) }, [], added,
        ).draft)
        return true
      },
    }
    useTerminalShareReceiver.setState({ receiver })
    return () => {
      if (useTerminalShareReceiver.getState().receiver === receiver) useTerminalShareReceiver.setState({ receiver: null })
    }
  })
  const pickImages = (destination?: ChatView) => {
    // Safari 要求系统选图在用户点击产生的激活期间打开。
    if (browserBuild) {
      uploadDestination.current = destination
      imagePicker.current?.click()
    } else uploadImages(undefined, destination)
  }
  const pickFiles = (destination?: ChatView) => {
    uploadDestination.current = destination
    picker.current?.click()
  }
  const paste = () => {
    void controls.current?.paste().catch((error: unknown) => toast(friendlyError(error, t('无法粘贴剪贴板')), { tone: 'error' }))
  }
  const copy = () => {
    const text = controls.current?.selectedText()
    onCloseMenu()
    if (text) void copyWithFeedback(text, { failure: t('无法复制选区') })
    else toast(t('请先选中要复制的终端文本'), { tone: 'info' })
  }
  const { input: draftInput, onKeyDown: sendWithKeyboard } = useTerminalDraftInput(draft, composerOpen, enterSends, submit)
  const toggleComposer = () => {
    const next = !composerOpen
    // 收起时草稿仍在，需先清空草稿才会真正隐藏；这里只记偏好，避免误删用户输入。
    setComposerPreferred(next)
    saveTerminalComposer(next)
    focusDraft.current = next
    if (!next) controls.current?.focus()
  }
  useLayoutEffect(() => {
    if (chatVisible || !composerOpen || !focusDraft.current) return
    focusDraft.current = false
    draftInput.current?.focus()
  }, [chatVisible, composerOpen])
  // 上传完成、路径填进草稿后把光标放到末尾并弹出输入法，方便接着写说明。
  useEffect(() => {
    const input = draftInput.current
    if (!focusAfterUpload.current || !input || uploading) return
    focusAfterUpload.current = false
    if (chatVisible) return
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
    // 上传结束时已没有用户手势，App 里需由原生层弹出键盘；旧版 App 不支持时忽略。
    if (!browserBuild) void callDevice('keyboard.show').catch(() => undefined)
  }, [chatVisible, draft, uploading, composerOpen])
  const find = (value: string, backwards = false) => setFound(controls.current?.search(value, backwards) ?? false)
  const changeFont = (size: number) => {
    setFont(size)
    saveTerminalFont(size)
    controls.current?.setFont(size)
  }
  const changeKeys = (keys: string[]) => {
    setPreferredKeys(keys)
    saveTerminalQuickKeys(keys)
  }
  const keys = [...quickKeys(), ...extraKeys]
  // 处理原生面板时优先显示方向键、确认和取消，不依赖个人常用键设置。
  const visibleKeys = inline ? [
    ['Esc', '\x1b'], ['↑', '\x1b[A', t('上方向键')], ['↓', '\x1b[B', t('下方向键')], ['Enter', '\r'],
    ['←', '\x1b[D', t('左方向键')], ['→', '\x1b[C', t('右方向键')], [t('空格'), ' '], ['Tab', '\t'],
  ] as const : keys.filter(([name]) => preferredKeys.includes(name))
  /** 电脑自定义键：先发文本，需要回车时隔 250ms 再发，与电脑端一致，避免 TUI 把回车并入同一次输入。 */
  const sendDesktopKey = (key: MobileTerminalKey) => {
    const current = controls.current
    if (!current) return
    current.sendKey(key.text)
    if (key.enter) setTimeout(() => { if (controls.current === current) current.sendKey('\r') }, 250)
  }
  const desktopKeyLabel = (key: MobileTerminalKey) => key.name || key.text
  const scrollProgram = useCallback((lines: number) => controls.current?.scrollProgram(lines), [])
  const pageProgram = (direction: -1 | 1) => controls.current?.pageProgram(direction)
  const screenSeq = useCallback(() => controls.current?.screenSeq?.() ?? 0, [])
  const readScreen = useCallback(() => controls.current?.readScreen() ?? null, [])
  const repaintScreen = useCallback(() => controls.current?.repaint?.(), [])
  const pressEscape = useCallback(() => { void controls.current?.write('\x1b') }, [])
  useTerminalRewindClose({
    terminal: JSON.stringify([desktopId, project.targetId, info.termId, info.startedAt]), inPlace: inline,
    chatOnly: chatActive && ready && status.writable, screen: readScreen, pressEscape,
  })
  const connectionFeedback = <>
    {connected && !ready && (
      <Note message={t('目标连接已中断。')} tone="warn"
        actionLabel={targetState !== 'connecting' && targetState !== 'deploying' ? t('连接目标') : undefined}
        onAction={() => requestConnect(project.targetId)} />
    )}
    {status.attaching && !onStartupSettled && <Loading text={t('正在接回终端…')} />}
    {status.exit?.reason === 'hibernated' ? <Note message={t('终端已因空闲休眠，对话记录已保存。')} />
      : status.exit && <Note message={`${t('终端已退出')}${status.exit.signal ? ` · ${status.exit.signal}`
      : status.exit.code !== null ? ` · ${t('退出码 {code}', { code: status.exit.code })}` : ''}`} />}
    {/* 聊天从会话记录读取历史，原终端的回放提示留在终端视图。 */}
    {status.historyLost && !chatVisible && !historyNoticeClosed && <Note tone="warn"
      message={t('部分历史超出目标的输出缓冲，已显示剩余记录。')}
      actionLabel={t('知道了')} onAction={() => setHistoryNoticeClosed(true)} />}
    {status.error && <Note message={status.error} tone="error" actionLabel={ready ? t('重试接回') : undefined}
      onAction={() => controls.current?.attach()} />}
  </>

  // 与主聊「对话操作」一致：从会话记录导出，不依赖当前屏幕。
  async function copyConversation(format: 'markdown' | 'storagePath') {
    const agent = info.agent?.kind
    if (!chat || !agent || copying) return
    onCloseMenu()
    setCopying(true)
    try {
      const content = format === 'storagePath'
        ? await useApp.getState().readStoragePath(project.targetId, { id: chat.sessionId, agent })
        : await readTerminalConversationMarkdown({
          read: (params) => projectRpc<TerminalChatReadResult>(project, 'mobile.term.chatRead', params, desktopId),
          termId: info.termId, sessionId: chat.sessionId, title: t('未命名对话'), agent: agentLabel(agent),
        })
      if (!content) {
        toast(format === 'storagePath' ? t('当前对话没有可用的存储路径') : t('当前对话没有可复制的消息'), { tone: 'warn' })
        return
      }
      await copyWithFeedback(content, { showSuccessInApp: true,
        success: format === 'storagePath' ? t('已复制对话存储路径') : t('已复制完整对话 Markdown') })
    } catch (error) {
      toast(friendlyError(error, t('复制失败')), { tone: 'error' })
    } finally {
      setCopying(false)
    }
  }

  return (
    <>
      {!chatVisible && connectionFeedback}

      {menu && <Dialog title={t('终端操作')} onClose={onCloseMenu}>
        <div className="qn-sheet-actions">
          {chatVisible && <SheetAction icon={SquareTerminal} onClick={() => { onCloseMenu(); chat.onTerminal() }}>{t('转到终端')}</SheetAction>}
          <SheetAction icon={Pencil} onClick={onRename}>{t('重命名终端')}</SheetAction>
          {chatActive && <SheetAction icon={Search} onClick={() => { onCloseMenu(); openChatFind.current?.() }}>{t('查找对话正文')}</SheetAction>}
          {onFork && (!chatVisible || forkableSession === chat.sessionId) && <SheetAction icon={GitBranch} disabled={uploading || writing}
            onClick={() => { onCloseMenu(); onFork() }}>{t('创建分支对话')}</SheetAction>}
          {chatVisible && <SheetAction icon={Copy} disabled={copying} onClick={() => void copyConversation('markdown')}>{t('复制完整对话为 Markdown')}</SheetAction>}
          {chatVisible && info.agent && AGENT_CAPABILITIES[info.agent.kind].sessionStoragePath && <SheetAction icon={FileText} disabled={copying}
            onClick={() => void copyConversation('storagePath')}>{t('复制对话存储路径')}</SheetAction>}
          {chatActive && historyEntries.length > 0 && <SheetAction icon={History} disabled={uploading}
            onClick={() => { onCloseMenu(); setHistorySession(chat.sessionId) }}>{t('输入历史')}</SheetAction>}
          {!chatVisible && <SheetAction icon={ClipboardPaste} disabled={!status.writable} onClick={() => { onCloseMenu(); paste() }}>{t('粘贴到终端')}</SheetAction>}
          {!chatVisible && <SheetAction icon={Copy} onClick={copy}>{t('复制选区')}</SheetAction>}
          {canUpload && <SheetAction icon={ImagePlus} disabled={!status.writable || uploading}
            onClick={() => { onCloseMenu(); pickImages(chatVisible ? chat : undefined) }}>{uploading ? t('正在上传附件…') : t('上传图片')}</SheetAction>}
          {canUpload && browserBuild && <SheetAction icon={Paperclip} disabled={!status.writable || uploading}
            onClick={() => { onCloseMenu(); pickFiles(chatVisible ? chat : undefined) }}>{t('上传文件')}</SheetAction>}
          {!chatVisible && <>
            <SheetAction icon={Search} onClick={() => { onCloseMenu(); setSearchOpen(true) }}>{t('搜索输出')}</SheetAction>
            <SheetAction icon={BookOpen} onClick={() => { onCloseMenu(); setSelectableText(controls.current?.readText() ?? '') }}>{t('阅读输出')}</SheetAction>
            <SheetAction icon={Type} onClick={() => { onCloseMenu(); setExtra('font') }}>{t('终端字号')}</SheetAction>
            <SheetAction icon={Keyboard} onClick={() => { onCloseMenu(); setExtra('keySettings') }}>{t('设置常用快捷键')}</SheetAction>
          </>}
          <SheetAction icon={CornerDownLeft} onClick={() => {
            onCloseMenu()
            const next = (chatVisible ? chatEnterSends : enterSends) ? 'newline' : 'send'
            if (!updatePreferences(chatVisible ? { sendKey: next } : { terminalSendKey: next })) toast(t('无法保存到本机存储，重启后可能恢复到上次保存值。'), { tone: 'warn' })
            else toast(next === 'send' ? t('草稿框回车直接发送，Shift+Enter 换行') : t('草稿框回车换行，Ctrl 或 ⌘+Enter 发送'))
          }}>{(chatVisible ? chatEnterSends : enterSends) ? t('草稿回车改为换行') : t('草稿回车直接发送')}</SheetAction>
          {onClosePage && <SheetAction icon={X} onClick={onClosePage}>{t('返回')}</SheetAction>}
          <SheetAction icon={X} danger disabled={!connected || busy} onClick={onCloseTerminal}>{t('关闭终端')}</SheetAction>
        </div>
      </Dialog>}
      <input ref={picker} type="file" multiple hidden onChange={(event) => {
        const files = Array.from(event.target.files ?? [])
        event.target.value = ''
        upload(files, uploadDestination.current)
      }} />
      {browserBuild && <input ref={imagePicker} type="file" accept="image/*,.heic,.heif" multiple hidden onChange={(event) => {
        const files = Array.from(event.target.files ?? [])
        event.target.value = ''
        uploadImages(files, uploadDestination.current)
      }} />}
      <div className="qn-terminal-stage" data-chat={chatVisible ? '' : undefined} onClick={(event) => {
        // 临时终端上方的聊天区不可交互，点击落在容器上。回退菜单还开着时视为放弃回退并收起终端。
        if (inline && event.target === event.currentTarget && terminalRewindStep(readScreen())) setInlineSession(undefined)
      }}>
        <div ref={rawView} className="qn-terminal-raw" inert={chatActive} data-covered={chatActive ? '' : undefined}
          data-inline={inline ? '' : undefined}>
          {inline && <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold">{t('终端操作')}</span>
            <Button variant="ghost" className="min-h-11" onClick={() => setInlineSession(undefined)}>
              <ChevronDown size={17} aria-hidden />{t('收起终端')}
            </Button>
          </div>}
          {!inline && searchOpen && (
            <div>
              <div className="flex items-center gap-1">
                <SearchField className="min-w-0 flex-1" label={t('搜索终端输出')} query={query}
                  onChange={(value) => { setQuery(value); find(value) }} />
                <div className="qn-header-island">
                  <Button variant="ghost" className="qn-header-icon size-[44px]" aria-label={t('上一个匹配')} disabled={!query} onClick={() => find(query, true)}><ChevronUp size={18} aria-hidden /></Button>
                  <Button variant="ghost" className="qn-header-icon size-[44px]" aria-label={t('下一个匹配')} disabled={!query} onClick={() => find(query)}><ChevronDown size={18} aria-hidden /></Button>
                  <Button variant="ghost" className="qn-header-icon size-[44px]" aria-label={t('关闭')} onClick={() => { setQuery(''); find(''); setSearchOpen(false) }}><X size={18} aria-hidden /></Button>
                </div>
              </div>
              {query && !found && <p role="status" className="mt-1 text-xs text-qn-muted">{t('无匹配')}</p>}
            </div>
          )}
          <div className="qn-terminal-surface">
            <div ref={host} className="qn-terminal-host" aria-label={t('终端输出')} />
            {scroll.program && <TerminalProgramScroll key={scroll.program} mode={scroll.program} scroll={scrollProgram} page={pageProgram} />}
            {(scroll.reading || scroll.revealed) && <div className="qn-terminal-jump" role="group" aria-label={t('滚动终端输出')}>
              <Button className="size-[40px]" aria-label={t('滚动到最早输出')} disabled={scroll.atTop}
                onClick={() => controls.current?.scrollToTop()}><ArrowUpToLine size={18} aria-hidden /></Button>
              <Button className="size-[40px]" aria-label={t('回到最新输出')} disabled={!scroll.reading}
                onClick={() => controls.current?.scrollToBottom()}><ArrowDownToLine size={18} aria-hidden /></Button>
            </div>}
          </div>
          {!chatVisible && selectableText !== null && <Dialog title={t('阅读终端输出')} placement="full" className="qn-terminal-page" onClose={() => setSelectableText(null)}>
            <pre className="qn-terminal-readable" tabIndex={0}>{selectableText || t('暂无终端输出')}</pre>
          </Dialog>}
          <footer className="qn-terminal-footer">
            <div className="qn-terminal-keys" role="group" aria-label={t('终端快捷键')}>
              <Button className="qn-terminal-key-icon" aria-label={t('终端键盘')} disabled={!status.writable}
                onMouseDown={(event) => event.preventDefault()} onClick={() => controls.current?.focus()}>
                <Keyboard size={18} strokeWidth={1.75} aria-hidden />
              </Button>
              <div className="qn-terminal-quick-keys">
                {visibleKeys.map(([name, value, label = name]) => (
                  <Button key={name} aria-label={t('发送 {key}', { key: label })} onMouseDown={(event) => event.preventDefault()}
                    onClick={() => controls.current?.sendKey(value)} disabled={!status.writable}>{name}</Button>
                ))}
                {!inline && desktopKeys.map((key, index) => (
                  <Button key={`desktop-${index}`} className="max-w-40 truncate"
                    aria-label={t('发送 {key}', { key: key.enter ? `${key.text} ↵` : key.text })}
                    onMouseDown={(event) => event.preventDefault()} onClick={() => sendDesktopKey(key)}
                    disabled={!status.writable}>{desktopKeyLabel(key)}</Button>
                ))}
              </div>
              {!inline && <Button className="qn-terminal-key-icon" aria-label={t('草稿输入框')} aria-pressed={composerOpen}
                disabled={!status.writable && !composerOpen} onClick={toggleComposer}>
                <TextCursorInput size={18} strokeWidth={1.75} aria-hidden />
              </Button>}
              <Button className="qn-terminal-key-icon" aria-label={t('更多终端快捷键')} aria-haspopup="dialog" disabled={!status.writable}
                onClick={() => setExtra('keys')}><Ellipsis size={18} aria-hidden /></Button>
            </div>
            {/* 单行起步，按钮与书写区同排，草稿增高时按钮留在右下角。 */}
            {!inline && composerOpen && <div className="qn-composer qn-terminal-composer" {...fileTransferHandlers(canUpload && status.writable ? (files) => uploadTransferred(files) : undefined)}>
              <textarea ref={draftInput} className="qn-textarea" rows={1} aria-label={t('终端草稿')} value={draft} enterKeyHint={enterSends ? 'send' : 'enter'}
                onChange={(event) => setDraft(event.target.value)} onKeyDown={sendWithKeyboard} placeholder={t('输入命令后发送')} />
              <div className="qn-composer-actions">
                {canUpload && <Button variant="ghost" className="qn-icon-button" aria-label={uploading ? t('正在上传附件…') : t('上传图片')}
                  aria-busy={uploading} disabled={!status.writable || uploading} onClick={() => pickImages()}>
                  {uploading ? <LoadingIcon size={16} /> : <ImagePlus size={20} strokeWidth={1.75} absoluteStrokeWidth aria-hidden />}
                </Button>}
                <Button variant="primary" className="qn-send-button" aria-label={writing ? t('发送中') : t('发送命令')} aria-busy={writing}
                  onClick={() => void submit()} disabled={!status.writable || writing}>
                  {writing ? <LoadingIcon size={16} /> : <ArrowUp size={18} strokeWidth={2.5} aria-hidden />}
                </Button>
              </div>
            </div>}
          </footer>
          {!chatActive && extra === 'keys' && <Dialog title={t('更多终端快捷键')} onClose={() => setExtra(null)}>
            {scroll.canJump && <div className="qn-terminal-jump-keys">
              <Button disabled={!scroll.program && scroll.atTop} onClick={() => { controls.current?.scrollToTop(); setExtra(null) }}>
                <ArrowUpToLine size={17} aria-hidden />{t('一键到顶')}
              </Button>
              <Button disabled={!scroll.program && !scroll.reading} onClick={() => { controls.current?.scrollToBottom(); setExtra(null) }}>
                <ArrowDownToLine size={17} aria-hidden />{t('一键到底')}
              </Button>
            </div>}
            <div className="qn-terminal-extra-keys">
              {keys.map(([name, value, label = name]) => (
                <Button key={name} aria-label={t('发送 {key}', { key: label })} disabled={!status.writable}
                  onClick={() => { controls.current?.sendKey(value); setExtra(null) }}>{name}</Button>
              ))}
            </div>
            {!inline && desktopKeys.length > 0 && <>
              <p className="mt-3 mb-1 text-xs text-qn-muted">{t('电脑终端快捷键')}</p>
              <div className="qn-terminal-extra-keys">
                {desktopKeys.map((key, index) => (
                  <Button key={`desktop-${index}`} className="truncate"
                    aria-label={t('发送 {key}', { key: key.enter ? `${key.text} ↵` : key.text })} disabled={!status.writable}
                    onClick={() => { sendDesktopKey(key); setExtra(null) }}>{desktopKeyLabel(key)}</Button>
                ))}
              </div>
            </>}
          </Dialog>}
          {!chatVisible && extra === 'font' && <Dialog title={t('终端字号')} onClose={() => setExtra(null)}>
            <div className="flex items-center justify-center gap-4">
              <Button className="size-[44px]" aria-label={t('缩小终端字号')} disabled={font <= MIN_TERMINAL_FONT} onClick={() => changeFont(font - 1)}>
                <Minus size={18} aria-hidden />
              </Button>
              <output className="min-w-16 text-center tabular-nums" aria-label={t('终端字号')}>{font} px</output>
              <Button className="size-[44px]" aria-label={t('放大终端字号')} disabled={font >= MAX_TERMINAL_FONT} onClick={() => changeFont(font + 1)}>
                <Plus size={18} aria-hidden />
              </Button>
            </div>
          </Dialog>}
          {!chatVisible && extra === 'keySettings' && <Dialog title={t('设置常用快捷键')} onClose={() => setExtra(null)}>
            <div className="qn-sheet-options grid-cols-2 gap-1">
              {keys.map(([name, , label = name]) => (
                <label key={name} className="flex min-h-[44px] items-center gap-2 px-2 text-sm">
                  <input className="size-4 accent-qn-accent" type="checkbox" checked={preferredKeys.includes(name)}
                    aria-label={label} onChange={(event) => changeKeys(event.target.checked
                      ? [...preferredKeys, name] : preferredKeys.filter((key) => key !== name))} />
                  {name}
                </label>
              ))}
            </div>
            <div className="mt-2 flex justify-end">
              <Button onClick={() => changeKeys(quickKeys().map(([name]) => name))}>{t('恢复默认快捷键')}</Button>
            </div>
          </Dialog>}
        </div>
        {chatVisible && chatHeader}
        {chatVisible && connectionFeedback}
        {chat && (chatVisible || lastChat === chat.sessionId) && <TerminalChat key={chat.sessionId} desktopId={desktopId}
          project={project} info={info} sessionId={chat.sessionId} visible={chatActive} ready={ready}
          inline={inline} onInline={() => setInlineSession(chat.sessionId)}
          historyScope={historyScope} openFind={openChatFind}
          closeHistory={chatActive && historySession === chat.sessionId ? () => setHistorySession(undefined) : undefined}
          terminalWritable={status.writable} attaching={status.attaching} readScreen={readScreen} screenSeq={screenSeq} subscribeScreen={subscribeScreen} repaintScreen={repaintScreen}
          draft={chat.draft} setDraft={chat.setDraft} input={chatInput}
          onTerminal={chat.onTerminal} onUnsupported={chat.onUnsupported} onHistoryReady={setForkableSession} uploading={uploading}
          onContinueInNewChat={chat.onContinueInNewChat} queueNewChat={chat.queueNewChat}
          onStartupSettled={onStartupSettled}
          pickImages={canUpload ? () => pickImages(chat) : undefined}
          onFiles={canUpload ? (files) => uploadTransferred(files, chat) : undefined}
          uploadImages={canUpload ? uploadHistoryImages : undefined} />}
      </div>
    </>
  )
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''))
    reader.onerror = () => reject(reader.error ?? new Error(t('读取文件失败')))
    reader.readAsDataURL(file)
  })
}
