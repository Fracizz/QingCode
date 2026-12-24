import '@xterm/xterm/css/xterm.css'
import type { TermInfo } from '@qn/protocol'
import { ArrowDownToLine, Check, ChevronDown, ChevronUp, ClipboardPaste, Columns2, Copy, CornerDownLeft, Eraser, FileDown, GitBranch, MessageSquarePlus, MessagesSquare, ScanText, Search, SquarePen, SquareTerminal, Workflow, X } from 'lucide-react'
import { ContextMenu } from 'radix-ui'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AGENT_CAPABILITIES, preferredTerminalView, t, terminalClaudeQuota, terminalRewindStep, type ClaudeRateLimitSnapshot, type FileLocation } from '@qn/codex-client'
import { ContextMenuContent, ContextMenuItem, ContextMenuSeparator, Menu, MenuContent, MenuItem, MenuTrigger } from '../../components/primitives'
import { LocalServiceButton } from '../../components/LocalServiceButton'
import { ResizeHandle } from '../../components/ResizeHandle'
import { SearchField } from '../../components/SearchField'
import type { WelcomeActions } from '../../components/shell/WelcomePane'
import { showChat, showWorkspaceDock } from '../../components/shell/rightPanelActions'
import { ErrorNote, IconButton, Modal } from '../../components/ui'
import { cn } from '../../lib/cn'
import { useDock } from '../../store/dock'
import { useTargets } from '../../store/targets'
import { addProjectTerminalQuote, receiveTerminalProjectInput } from '../composer/projectMention'
import { agentPrefs } from '../settings/settingsModel'
import { useSetting, useSettings } from '../settings/settingsStore'
import { openFile } from '../workspace/openers'
import { collapseTerminal, isTerminalDockExpanded, useTerminalDock, useTerminalLaunch } from './dockState'
import { useAgentTerminals } from './agentTerminals'
import { TerminalChatPane, type TerminalChatHeader } from './TerminalChatPane'
import { TerminalLaunchOverlay } from './TerminalLaunchOverlay'
import { resolveTerminalGpuAcceleration } from './terminalGpu'
import { initialTerminalStatus, mountTerminalSession, type LargePasteChoice } from './terminalSession'
import { registerTerminalScreen } from './terminalQueueRunner'
import { TerminalComposer, type ComposerSeed } from './TerminalComposer'
import { TerminalShortcutBar, TerminalShortcutBarExpand } from './TerminalShortcutBar'
import { terminalKeyForEvent, useTerminalShortcutBar } from './terminalShortcutBarState'
import { formatTerminalPaths, terminalExportName, terminalShell } from './terminalAttachments'
import { prepareTerminalAttachments, TerminalAttachmentError } from './terminalAttachmentUpload'
import { terminalAttachmentKey, useTerminalAttachments } from './terminalAttachmentHistory'
import { TerminalAttachmentsButton } from './TerminalAttachmentsButton'
import { TerminalFileLinkCard, useFileLinkHover } from './TerminalFileLinkCard'
import { isHtmlPreviewLink, systemFileLinkAction, terminalFileLinkActions, type TerminalFileLinkAction } from './terminalFileLinkActions'
import { runTerminalFileLinkAction } from './terminalFileLinkRun'
import type { TerminalSideSeed } from './terminalSideChats'
import { useTerminalRewindClose } from './useTerminalRewindClose'
import { isOnThisComputer } from '../../lib/webWorkbench'

type TerminalViewMode = 'terminal' | 'chat' | 'split'

function useChatSplit(enabled: boolean) {
  const container = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [fraction, setFraction] = useState(0.5)
  useLayoutEffect(() => {
    const box = container.current
    if (!enabled || !box || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return
      const { width, height } = entry.contentRect
      setSize({ width, height })
    })
    observer.observe(box)
    return () => observer.disconnect()
  }, [enabled])

  // 按当前标签实际可用的空间排布，兼容右侧面板和已有的多终端分屏。
  const stacked = size.width < 720 && size.height >= 460
  const total = stacked ? size.height : size.width
  const min = Math.min(stacked ? 200 : 300, Math.floor(total * 0.4))
  const value = Math.max(min, Math.min(total - min, fraction * total))
  const offset = total ? value / total : 0.5
  const boundary = `${offset * 100}%`
  const remainder = `${(1 - offset) * 100}%`
  return {
    container,
    terminalStyle: enabled ? (stacked ? { top: boundary } : { left: boundary }) : undefined,
    chatStyle: enabled ? (stacked ? { bottom: remainder } : { right: remainder }) : undefined,
    divider: enabled && (
      <div className={cn('absolute z-20 flex', stacked ? 'inset-x-0 -translate-y-1/2 flex-col' : 'inset-y-0 -translate-x-1/2')}
        style={stacked ? { top: boundary } : { left: boundary }}>
        <ResizeHandle orientation={stacked ? 'horizontal' : 'vertical'} label={t('调整分屏大小')}
          value={value} min={min} max={total - min}
          onChange={(next) => { if (total) setFraction(next / total) }}
          onReset={() => setFraction(0.5)} />
      </div>
    ),
    border: enabled && (stacked ? 'border-t border-qn-border' : 'border-l border-qn-border'),
  }
}

export default function TerminalView({
  targetId,
  cwd,
  info,
  ready,
  visible,
  focused = visible,
  onQuota,
  onFocusPane,
  onFork,
  actionsHost,
  chatHeader,
  status: statusSlot,
  welcome,
  initialView,
  chatSeed,
  sideChat = true,
  compactChat = false,
  chatToolsHost,
}: {
  targetId: string
  cwd: string
  info: TermInfo
  ready: boolean
  visible: boolean
  /** 分屏时同时显示多块，只有当前块挂出操作按钮并获得键盘焦点 */
  focused?: boolean
  onQuota?: (quota: ClaudeRateLimitSnapshot | undefined) => void
  /** 用户点进这一块时通知面板切换当前块 */
  onFocusPane?: () => void
  onFork?: () => void
  actionsHost: HTMLDivElement | null
  chatHeader?: Omit<TerminalChatHeader, 'viewActions'>
  welcome?: WelcomeActions
  /** 单块显示时只在当前视图挂载一份目标状态，避免重复采样。 */
  status?: (placement: 'chat' | 'shortcut' | 'bar') => ReactNode
  /** 未手动切换时的视图；侧边对话固定先显示聊天。 */
  initialView?: TerminalViewMode
  /** 填入聊天输入框的内容，按 id 消费一次。 */
  chatSeed?: TerminalSideSeed
  /** 侧边对话里不再嵌套侧聊。 */
  sideChat?: boolean
  compactChat?: boolean
  chatToolsHost?: HTMLDivElement | null
}) {
  const host = useRef<HTMLDivElement>(null)
  const rawPane = useRef<HTMLDivElement>(null)
  const session = useRef<ReturnType<typeof mountTerminalSession> | null>(null)
  const infoRef = useRef(info)
  infoRef.current = info
  const { agent, termId } = info
  const serviceUrls = useAgentTerminals((state) => state.urls[targetId]?.[termId])
  // /clear 和 /resume 的会话更新通过 term.activity 到达，早于下一次刷新终端列表。
  const liveAgent = useAgentTerminals((state) => agent
    ? state.entries[targetId]?.find((entry) => entry.termId === termId && entry.startedAt === info.startedAt && entry.kind === agent.kind)
    : undefined)
  const sessionId = liveAgent ? liveAgent.sessionId : agent?.sessionId
  const chatKey = info.terminalChat && agent && sessionId && AGENT_CAPABILITIES[agent.kind].terminalChat
    ? JSON.stringify([targetId, termId, sessionId]) : null
  const settingsLoaded = useSettings((state) => state.loaded)
  const preferredView = useSetting((settings) => agent ? preferredTerminalView(agent.kind, agentPrefs(settings, targetId, agent.kind).terminalView) : 'terminal')
  const [selection, setSelection] = useState<{ key: string | null; view?: TerminalViewMode; visited?: boolean; temporary?: boolean }>({ key: chatKey })
  if (selection.key !== chatKey) setSelection({ key: chatKey })
  const selectedView = !chatKey ? 'terminal' : selection.view ?? initialView ?? (preferredView === 'chat' ? 'chat' : 'terminal')
  const launch = useTerminalLaunch(termId)
  const finishLaunch = useCallback(() => finishLaunchOf(termId), [termId])
  const waitForNewChat = useRef(false)
  waitForNewChat.current = !!launch?.newChat && selectedView === 'chat'
  const [chatActionsHost, setChatActionsHost] = useState<HTMLDivElement | null>(null)
  const fullChat = visible && focused && selectedView === 'chat' ? chatHeader : undefined
  const actionsTarget = fullChat ? chatActionsHost : actionsHost
  const split = selectedView === 'split'
  const layout = useChatSplit(split)
  const chatVisible = visible && selectedView !== 'terminal'
  const terminalVisible = visible && selectedView !== 'chat'
  const terminalStatus = terminalVisible && focused && !split ? statusSlot : undefined
  // 双窗共用一个 PTY，只有焦点所在的输入框接收项目引用和批注。
  const [terminalActive, setTerminalActive] = useState(false)
  const terminalFocused = focused && terminalVisible && (!split || terminalActive)
  const chatFocused = focused && chatVisible && (!split || !terminalActive)
  const showView = (view: TerminalViewMode) => {
    if (view !== 'chat' && waitForNewChat.current) finishLaunch()
    if (view === 'split') setTerminalActive(false)
    setSelection({ key: chatKey, view, visited: selection.visited || view !== 'terminal' })
  }
  useEffect(() => {
    if (chatVisible && !selection.visited) setSelection((current) => ({ ...current, visited: true }))
  }, [chatVisible, selection.visited])
  const screenSeq = useCallback(() => session.current?.screenSeq?.() ?? 0, [])
  const readChatScreen = useCallback(() => session.current?.chatScreen() ?? null, [])
  const repaintScreen = useCallback(() => session.current?.repaint?.(), [])
  const screenParsed = useRef<(() => void) | null>(null)
  const subscribeScreen = useCallback((listener: () => void) => {
    screenParsed.current = listener
    return () => { if (screenParsed.current === listener) screenParsed.current = null }
  }, [])
  const fontSize = useSetting((settings) => settings.general.terminalFontSize)
  const fontFamily = useSetting((settings) => settings.general.terminalFontFamily)
  const gpuAcceleration = useSetting((settings) => resolveTerminalGpuAcceleration(settings.general.terminalGpuAcceleration))
  const [status, setStatus] = useState(() => initialTerminalStatus(info))
  useEffect(() => {
    if (!onQuota) return
    if (!ready || !status.writable || status.exit) {
      onQuota(undefined)
      return
    }
    const sample = () => {
      if (document.hidden) return
      const lines = readChatScreen()
      if (lines) onQuota(terminalClaudeQuota(lines))
    }
    // 只读当前前台终端已绘制的屏幕，不为额度查询增加目标机请求。
    sample()
    const timer = setInterval(sample, 1_000)
    return () => clearInterval(timer)
  }, [onQuota, readChatScreen, ready, status.writable, status.exit, sessionId])
  const pressEscape = useCallback(() => session.current?.pressEscape(), [])
  useTerminalRewindClose({
    terminal: JSON.stringify([targetId, termId, info.startedAt]), inPlace: !!selection.temporary,
    chatOnly: chatVisible && !terminalVisible && ready && status.writable && !status.attaching,
    screen: readChatScreen, pressEscape,
  })
  const statusRef = useRef(status)
  statusRef.current = status
  const [searchOpen, setSearchOpen] = useState(false)
  const [hasSelection, setHasSelection] = useState(false)
  const [menu, setMenu] = useState<{ selection: string; canClear: boolean } | null>(null)
  const [query, setQuery] = useState('')
  const [found, setFound] = useState(true)
  const searchInput = useRef<HTMLInputElement>(null)
  const keepActionFocus = useRef(false)
  const [composerOpen, setComposerOpen] = useState(false)
  const [composerSeed, setComposerSeed] = useState<(ComposerSeed & { scope: string }) | null>(null)
  const [dropActive, setDropActive] = useState(false)
  const [largePaste, setLargePaste] = useState<{ lines: number; size: string; resolve: (choice: LargePasteChoice) => void } | null>(null)
  const shortcutBarCollapsed = useTerminalShortcutBar().collapsed
  const isMac = window.qn?.platform === 'darwin'
  const pasteShortcut = isMac ? '⌘V' : 'Ctrl+V'

  const openSearch = () => {
    setSearchOpen(true)
    searchInput.current?.focus()
  }

  const fileLink = useFileLinkHover()
  const attachmentKey = terminalAttachmentKey(targetId, termId, sessionId)
  /**
   * 在文件查看面板打开目标机上的文件；附件预览与 Ctrl+单击终端链接共用。
   * 终端最大化（终端对话）时文件在终端旁的文件区打开，不还原终端，避免露出主聊页抢占窗口、误触发对话。
   */
  const previewFile = (location: { path: string; line?: number; column?: number }) => {
    const { view } = useDock.getState()
    if (isTerminalDockExpanded()) {
      if (view !== 'chat') showWorkspaceDock()
    } else if (view !== 'chat' && view !== 'files') showChat()
    // HTML 链接默认在文件面板预览，带行号时由文件面板改为定位源码。
    openFile({ targetId, ...location, ...(isHtmlPreviewLink(location) ? { preview: true } : {}) })
  }
  const cwdRef = useRef(cwd)
  cwdRef.current = cwd
  const runFileLinkAction = (action: TerminalFileLinkAction, location: FileLocation) => {
    runTerminalFileLinkAction(action, location, {
      targetId,
      cwd: cwdRef.current,
      openInPane: (target) => session.current?.openFileLocation(target),
    })
  }

  useLayoutEffect(() => {
    if (!host.current) return
    const initial = infoRef.current
    setStatus(initialTerminalStatus(initial))
    const mounted = mountTerminalSession(host.current, targetId, initial, setStatus, openSearch, setHasSelection, previewFile, {
      onAttachmentsPasted: (items, id) => useTerminalAttachments.getState().record(terminalAttachmentKey(targetId, termId, id), items),
      confirmLargePaste: (text) => new Promise<LargePasteChoice>((resolve) => {
        const bytes = new TextEncoder().encode(text).length
        setLargePaste({
          lines: text.split(/\r?\n/).length,
          size: bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`,
          resolve,
        })
      }),
      onClearOutput: () => setQuery(''),
      displayServer: () => useSettings.getState().appInfo?.displayServer,
      customKey: (event) => terminalKeyForEvent(event),
      onFileLinkHover: fileLink.onLinkHover,
      onFileLinkSystemOpen: (location) => runFileLinkAction(systemFileLinkAction(isOnThisComputer(targetId)), location),
      onFirstContent: () => { if (!waitForNewChat.current) finishLaunch() },
      onScreenParsed: () => screenParsed.current?.(),
    })
    session.current = mounted
    // 聊天面板卸载后，排队消息的后台代发借用这块已接回的画面，不在同一连接上重复接回。
    const release = registerTerminalScreen(targetId, termId, { screen: readChatScreen, screenSeq, subscribeScreen })
    return () => {
      release()
      session.current = null
      mounted.dispose()
    }
  }, [targetId, termId])
  useLayoutEffect(() => session.current?.setReady(ready), [ready, targetId, termId])
  // 启动中的 Agent 终端在出现第一屏内容前显示启动动效；退出或出错时立即结束，露出原因。
  const launchFailed = Boolean(status.exit || status.error || status.attachFailed)
  // 单独显示聊天时由聊天自己决定是否盖住：续接的会话先显示已有记录，不等 CLI 画出第一屏。
  const chatLaunch = launch && !launchFailed && chatKey && agent && sessionId && selectedView === 'chat' ? launch : undefined
  useEffect(() => {
    if (launch && launchFailed) finishLaunchOf(info.termId)
  }, [launch, launchFailed, info.termId])
  useLayoutEffect(() => {
    session.current?.setVisible(visible, false)
  }, [visible, targetId, termId])
  useLayoutEffect(() => {
    session.current?.setInteractive(terminalVisible)
    if (!terminalVisible) {
      setMenu(null)
      setDropActive(false)
      fileLink.close()
      setLargePaste(null)
    }
  }, [terminalVisible, targetId, termId])
  // 分屏里切换当前块（键盘切换标签或点选）时把焦点交给它。
  useEffect(() => {
    if (!terminalFocused || rawPane.current?.contains(document.activeElement)) return
    if (searchInput.current) searchInput.current.focus()
    else session.current?.focus?.()
  }, [terminalFocused, targetId, termId])
  // 卸载或切走时未回答的大段粘贴按取消处理。
  useEffect(() => () => largePaste?.resolve('cancel'), [largePaste])
  useEffect(() => session.current?.setFont(fontSize, fontFamily), [fontSize, fontFamily, targetId, termId])
  useEffect(() => session.current?.setGpuAcceleration(gpuAcceleration), [gpuAcceleration, targetId, termId])

  const find = (value: string, backward = false, incremental = false) =>
    setFound(session.current?.find(value, backward, incremental) ?? false)
  const closeSearch = () => {
    setSearchOpen(false)
    setQuery('')
    session.current?.clearSearch()
  }
  const handleInPlace = () => {
    // 只展开已挂载的原终端。用户自行选择审批、回答或回退范围。
    if (searchOpen) closeSearch()
    setTerminalActive(true)
    setSelection({ key: chatKey, view: 'split', visited: true, temporary: true })
  }
  const copyVisibleOutput = async () => {
    const current = session.current
    if (!current) return
    const copied = await current.copyVisibleOutput()
    if (session.current === current) {
      useTargets.setState({ notice: copied === undefined ? t('当前屏幕没有可复制的输出') : copied ? t('已复制') : t('复制失败') })
    }
  }
  /** 填入 Agent CLI 的输入框（不回车）；失败时提示原因。 */
  const fillAgentInput = (text: string): boolean => {
    if (session.current?.fillText(text)) {
      session.current.focus?.()
      return true
    }
    useTargets.setState({ notice: statusRef.current.writable
      ? t('终端当前程序未开启括号粘贴，多行内容会被逐行执行。请复制后在终端中手动粘贴。')
      : t('终端当前无法输入') })
    return false
  }
  const fillAgentInputRef = useRef(fillAgentInput)
  fillAgentInputRef.current = fillAgentInput
  // 当前显示的 Agent 终端接管工作区的“添加到对话”、引用与批注：终端最大化时优先填进 CLI，
  // 不写进被盖住的主对话草稿。
  useEffect(() => {
    if (!info.agent || !terminalFocused) return
    return receiveTerminalProjectInput(targetId, cwd, {
      preferred: isTerminalDockExpanded,
      fill: (text) => fillAgentInputRef.current(text),
    })
  }, [info.agent, terminalFocused, targetId, cwd])

  const quoteSelection = (selection = session.current?.selection()) => {
    const selected = selection?.trim()
    if (!selected) return false
    if (selected.length > 16000) {
      useTargets.setState({ notice: t('所选终端输出超过 16000 字符，请缩小选区。') })
      return false
    }
    // Agent 终端本身就是对话：选区填入该 CLI 的输入框，不附带回车，由用户决定是否发送。
    if (info.agent) return fillAgentInput(selected)
    if (addProjectTerminalQuote(targetId, cwd, selected)) {
      collapseTerminal()
      return true
    }
    useTargets.setState({ notice: t('请先打开当前项目的对话') })
    return false
  }
  const answerLargePaste = (choice: LargePasteChoice) => {
    largePaste?.resolve(choice)
    setLargePaste(null)
  }
  const exportOutput = async () => {
    const text = session.current?.exportText()
    if (!text) {
      useTargets.setState({ notice: t('终端没有可导出的内容') })
      return
    }
    try {
      if (await window.qn.saveTerminalText?.(terminalExportName(info, new Date()), `${text}\n`)) useTargets.setState({ notice: t('已导出终端内容') })
    } catch {
      useTargets.setState({ notice: t('导出终端内容失败') })
    }
  }
  const attachForComposer = async (files: File[]) => {
    try {
      const { paths, skipped, pasted } = await prepareTerminalAttachments(targetId, info, files.map((file) => ({ kind: 'file', file })))
      if (skipped.length) useTargets.setState({ notice: t('已跳过无法上传的项目（如文件夹）：{names}', { names: skipped.join(', ') }) })
      const text = paths.length ? formatTerminalPaths(paths, terminalShell(info)) : null
      if (paths.length && text === null) useTargets.setState({ notice: t('附件路径包含无法安全粘贴的字符') })
      if (text) useTerminalAttachments.getState().record(attachmentKey, paths.map((path, index) => ({ path, pasted: pasted[index] === true })))
      return text
    } catch (err) {
      useTargets.setState({ notice: err instanceof TerminalAttachmentError ? err.message : t('附件上传失败') })
      return null
    }
  }
  const remote = targetId !== 'local'
  const exitLabel = status.exit && (
    status.exit.reason === 'hibernated' ? t('已休眠：空闲超过设定时长，对话记录已保存。可从对话列表打开，在终端中继续。')
      : status.exit.signal ? t('终端已退出（{signal}）', { signal: status.exit.signal })
      : status.exit.code !== null ? t('终端已退出（退出码 {code}）', { code: status.exit.code }) : t('终端已退出')
  )

  return (
    <div className={cn('absolute inset-0 flex min-h-0 flex-col', !visible && 'invisible pointer-events-none')} aria-hidden={!visible} inert={!visible} data-terminal-input
      onFocusCapture={() => { if (visible && !focused) onFocusPane?.() }}>
      {launch && !launchFailed && !chatLaunch && <TerminalLaunchOverlay agent={launch.agent} startedAt={launch.startedAt} newChat={launch.newChat} phase="booting" className="z-20" />}
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 text-ui-xs text-qn-muted not-empty:px-2 not-empty:py-0.5" aria-live="polite">
        {exitLabel && <span>{exitLabel}</span>}
        {status.attaching && !launch?.newChat && <span>{t('正在接回终端…')}</span>}
        {terminalVisible && status.historyLost && <span className="text-qn-warn">{t('部分历史输出已丢失')}</span>}
        {terminalVisible && !status.supportsResize && <span>{t('当前终端尺寸固定')}</span>}
      </div>
      {/* 标题栏只放针对终端内容的操作；复制、粘贴有快捷键和右键菜单，不再占工具栏位置。 */}
      {visible && focused && actionsTarget && createPortal(<>
        {/* 与视图切换同处一组，终端、聊天和双窗之间切换时入口位置不变。 */}
        <LocalServiceButton urls={serviceUrls} source={{ targetId, cwd }} size={compactChat ? 'icon' : fullChat ? 'auto' : 'full'}
          className={fullChat && 'mr-1'} />
        {chatKey && agent && (compactChat ? <Menu>
          <MenuTrigger asChild><IconButton label={t('终端视图')} tooltipSide="bottom">
            <SquareTerminal size={15} aria-hidden />
          </IconButton></MenuTrigger>
          <MenuContent align="end" className="qn-chat-float">
            {([
              ['chat', MessagesSquare, t('聊天')],
              ['terminal', SquareTerminal, t('终端')],
              ['split', Columns2, t('双窗')],
            ] as const).map(([view, Icon, label]) => <MenuItem key={view} icon={<Icon size={14} aria-hidden />}
              aria-current={view === selectedView || undefined} hint={view === selectedView ? <Check size={14} aria-hidden /> : undefined}
              onSelect={() => showView(view)}>{label}</MenuItem>)}
          </MenuContent>
        </Menu> : <ContextMenu.Root>
          <ContextMenu.Trigger asChild>
            <div className="qn-segment flex shrink-0 items-center gap-0.5 rounded-lg p-0.5" role="group"
              aria-label={t('终端视图')} data-qn-tip={t('右键设置此目标机的默认视图')}>
              {([
                ['chat', MessagesSquare, t('聊天')],
                ['terminal', SquareTerminal, t('终端')],
                ['split', Columns2, t('双窗')],
              ] as const).map(([view, Icon, label]) => (
                <button key={view} type="button" aria-pressed={selectedView === view}
                  aria-label={label}
                  onMouseDown={(event) => event.preventDefault()} onClick={() => showView(view)}
                  className="inline-flex min-h-6 items-center gap-1 whitespace-nowrap rounded-md px-1.5 text-ui-xs hover:bg-qn-hover focus-visible:outline-qn-outline-hover">
                  <Icon size={13} aria-hidden /><span className={fullChat ? '@max-[40rem]:sr-only' : undefined}>{label}</span>
                </button>
              ))}
            </div>
          </ContextMenu.Trigger>
          <ContextMenuContent aria-label={t('Claude 对话模式')} collisionPadding={8} onCloseAutoFocus={(event) => event.preventDefault()}>
            {(['terminal', 'chat', 'sdk'] as const).map((view) => (
              <ContextMenuItem key={view} disabled={!settingsLoaded || view === preferredView}
                icon={view === 'terminal' ? <SquareTerminal size={16} /> : view === 'chat' ? <MessagesSquare size={16} /> : <Workflow size={16} />}
                aria-current={view === preferredView || undefined}
                hint={view === preferredView && <Check size={14} aria-hidden className="text-qn-accent" />}
                onSelect={() => void useSettings.getState().update({ agents: { [targetId]: { [agent.kind]: { terminalView: view } } } })}>
                {view === 'sdk' ? t('默认使用 SDK 对话') : view === 'chat' ? t('默认打开聊天视图') : t('默认打开终端视图')}
              </ContextMenuItem>
            ))}
          </ContextMenuContent>
        </ContextMenu.Root>)}
        {terminalVisible && <>
          <TerminalAttachmentsButton key={attachmentKey} targetId={targetId} termKey={attachmentKey} canPaste={status.writable}
            onPreview={(path) => previewFile({ path })}
            onPaste={(path) => session.current?.pastePaths([path]) ?? false} />
          <IconButton size="sm" label={t('将选中的终端输出添加到对话')} disabled={!hasSelection}
            onMouseDown={(event) => event.preventDefault()} onClick={() => quoteSelection()}>
            <MessageSquarePlus size={13} />
          </IconButton>
          <IconButton size="sm" label={t('编辑长文本')} aria-expanded={composerOpen} onClick={() => setComposerOpen((open) => !open)}>
            <SquarePen size={13} />
          </IconButton>
          <IconButton size="sm" label={t('搜索终端（Ctrl Shift F）')} aria-expanded={searchOpen} onClick={openSearch}>
            <Search size={13} />
          </IconButton>
        </>}
      </>, actionsTarget)}
      {status.error && (
        <div className="shrink-0 px-2">
          <ErrorNote
            message={status.error}
            onRetry={ready && status.attachFailed ? () => session.current?.attach() : undefined}
            onClose={() => session.current?.dismissError()}
          />
        </div>
      )}
      <div ref={layout.container} className="relative min-h-0 flex-1">
        {/* 切换布局只改变尺寸，保留 xterm 的屏幕和聊天阅读位置。 */}
        <div ref={rawPane} inert={!terminalVisible} style={layout.terminalStyle}
          onFocusCapture={() => { if (split) setTerminalActive(true) }}
          className={cn('absolute inset-0 flex min-h-0 flex-col', layout.border, !terminalVisible && 'invisible pointer-events-none')}>
          {selection.temporary && <div className="flex shrink-0 justify-end border-b border-qn-border px-2 py-1">
            <button type="button" className="qn-button-subtle qn-button-sm inline-flex items-center gap-1" onClick={() => showView('chat')}>
              <X size={14} aria-hidden />{t('收起终端')}
            </button>
          </div>}
          {searchOpen && (
            <div className="flex shrink-0 items-center gap-1.5 border-b border-qn-border px-2 pb-1">
              <SearchField
                ref={searchInput}
                autoFocus
                boxed
                label={t('搜索终端输出')}
                type="search"
                value={query}
                placeholder={t('搜索终端输出')}
                className="flex-1"
                inputClassName="h-7 rounded bg-qn-bg py-0 text-ui-sm"
                onChange={(event) => {
                  const value = event.target.value
                  setQuery(value)
                  find(value, false, true)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    closeSearch()
                  } else if (event.key === 'Enter') {
                    event.preventDefault()
                    find(query, event.shiftKey)
                  }
                }}
              />
              {query && !found && <span className="text-ui-xs text-qn-muted" role="status">{t('无匹配')}</span>}
              <IconButton size="sm" label={t('上一个匹配')} disabled={!query} onClick={() => find(query, true)}><ChevronUp size={14} /></IconButton>
              <IconButton size="sm" label={t('下一个匹配')} disabled={!query} onClick={() => find(query)}><ChevronDown size={14} /></IconButton>
              <IconButton size="sm" label={t('关闭终端搜索')} onClick={closeSearch}><X size={14} /></IconButton>
            </div>
          )}
          <div
            className="relative min-h-0 flex-1 overflow-hidden"
            onDragOver={(event) => {
              if (!terminalVisible || !status.writable || !event.dataTransfer.types.includes('Files')) return
              event.preventDefault()
              event.dataTransfer.dropEffect = 'copy'
              setDropActive(true)
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropActive(false)
            }}
            onDrop={(event) => {
              setDropActive(false)
              if (!terminalVisible || !status.writable || !event.dataTransfer.files.length) return
              event.preventDefault()
              const files = Array.from(event.dataTransfer.files)
              void session.current?.pasteAttachments(files.map((file) => ({ kind: 'file', file })))
            }}
          >
            <ContextMenu.Root open={terminalVisible && menu !== null} modal={false} onOpenChange={(open) => {
              const current = session.current
              if (open && current) {
                keepActionFocus.current = false
                // 菜单拿到焦点前记住选区，即使后续输出挤走了选中的行也能复制。
                setMenu({ selection: current.selection(), canClear: current.canClearOutput() })
              } else setMenu(null)
            }}>
              <ContextMenu.Trigger asChild disabled={!terminalVisible}>
                <div ref={host} className="absolute inset-x-2 inset-y-1" onMouseDownCapture={(event) => {
                  // 右键用于打开界面菜单，避免鼠标跟踪模式把这次点击同时交给终端程序。
                  if (event.button === 2 || (isMac && event.button === 0 && event.ctrlKey)) {
                    event.preventDefault()
                    event.stopPropagation()
                  }
                }} />
              </ContextMenu.Trigger>
              <ContextMenuContent aria-label={t('终端操作')} data-terminal-input collisionPadding={8}
                className="qn-scroll max-h-(--radix-context-menu-content-available-height) overflow-y-auto"
                onCloseAutoFocus={(event) => {
                  if (!terminalVisible || keepActionFocus.current) event.preventDefault()
                }}>
                <ContextMenuItem icon={<Copy size={14} />} hint={isMac ? '⌘C' : 'Ctrl+C'} disabled={!menu?.selection}
                  onSelect={() => { if (menu) void session.current?.copy(menu.selection) }}>{t('复制')}</ContextMenuItem>
                <ContextMenuItem icon={<Copy size={14} />} onSelect={() => void copyVisibleOutput()}>{t('复制可见输出')}</ContextMenuItem>
                <ContextMenuItem icon={<ClipboardPaste size={14} />} hint={pasteShortcut} disabled={!status.writable}
                  onSelect={() => void session.current?.paste()}>{t('粘贴')}</ContextMenuItem>
                <ContextMenuItem icon={<CornerDownLeft size={14} />} hint={isMac ? '⌘↵' : 'Ctrl+Enter'} disabled={!status.writable}
                  onSelect={() => session.current?.insertNewline()}>{t('换行')}</ContextMenuItem>
                <ContextMenuItem icon={<ScanText size={14} />} onSelect={() => session.current?.selectAll()}>{t('全选')}</ContextMenuItem>
                <ContextMenuItem icon={<MessageSquarePlus size={14} />} disabled={!menu?.selection.trim()}
                  onSelect={() => { if (menu) keepActionFocus.current = quoteSelection(menu.selection) }}>{t('添加到对话')}</ContextMenuItem>
                {onFork && <ContextMenuItem icon={<GitBranch size={14} />} onSelect={onFork}>{t('创建分支对话')}</ContextMenuItem>}
                <ContextMenuItem icon={<SquarePen size={14} />} onSelect={() => {
                  keepActionFocus.current = true
                  // 有选中文字时一并带进长文本草稿，方便引用终端输出后补充说明。
                  if (menu?.selection.trim()) setComposerSeed({ id: Date.now(), text: menu.selection, scope: attachmentKey })
                  setComposerOpen(true)
                }}>{t('编辑长文本')}</ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem icon={<Search size={14} />} hint={isMac ? '⌘F' : 'Ctrl+F'} onSelect={() => {
                  keepActionFocus.current = true
                  openSearch()
                }}>{t('搜索终端输出')}</ContextMenuItem>
                <ContextMenuItem icon={<ArrowDownToLine size={14} />}
                  onSelect={() => session.current?.scrollToBottom()}>{t('回到最新输出')}</ContextMenuItem>
                <ContextMenuItem icon={<Eraser size={14} />} hint={isMac ? '⌘⇧K' : 'Ctrl+Shift+K'} disabled={!menu?.canClear || status.attaching}
                  onSelect={() => { if (session.current?.clearOutput()) setQuery('') }}>{t('清屏')}</ContextMenuItem>
                <ContextMenuItem icon={<FileDown size={14} />} onSelect={() => void exportOutput()}>{t('导出终端内容…')}</ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu.Root>
            {dropActive && (
              <div className="pointer-events-none absolute inset-1 z-10 grid place-items-center rounded-md border-2 border-dashed border-qn-brand bg-qn-bg/70 text-ui-sm text-qn-text" role="status">
                {remote ? t('松开以上传文件并粘贴路径') : t('松开以粘贴文件路径')}
              </div>
            )}
            {shortcutBarCollapsed && <TerminalShortcutBarExpand />}
            {composerOpen && terminalVisible && focused && (
              <TerminalComposer
                key={attachmentKey}
                draftKey={attachmentKey}
                seed={composerSeed?.scope === attachmentKey ? composerSeed : null}
                onClose={() => {
                  setComposerOpen(false)
                  session.current?.focus()
                }}
                onFill={(text) => session.current?.fillText(text) ?? false}
                canFillMultiline={() => session.current?.canFillMultiline() ?? false}
                onAttach={attachForComposer}
              />
            )}
          </div>
          {!shortcutBarCollapsed && (
            <TerminalShortcutBar disabled={!terminalVisible || !status.writable} status={terminalStatus?.('shortcut')} onKey={(item) => {
              if (session.current?.sendKey(item)) session.current.focus()
            }} />
          )}
        </div>
        {chatKey && agent && sessionId && (chatVisible || (selection.key === chatKey && selection.visited)) && (
          <div className={cn('absolute inset-0', !chatVisible && 'invisible pointer-events-none')} style={layout.chatStyle}
            onFocusCapture={() => { if (split) setTerminalActive(false) }}
            onClick={(event) => {
              // 回退菜单还开着时点聊天区，视为放弃回退并收起终端。按钮、弹层和选取文字照常操作。
              if (!selection.temporary || !(event.target instanceof Element) || !event.currentTarget.contains(event.target) ||
                event.target.closest('button, a, summary, [role="button"]') || window.getSelection()?.toString() ||
                !terminalRewindStep(readChatScreen())) return
              showView('chat')
            }}>
            <TerminalChatPane key={chatKey} agent={agent.kind} targetId={targetId} info={info} sessionId={sessionId} projectCwd={cwd}
              visible={chatVisible} focused={chatFocused} welcome={chatVisible && !split ? welcome : undefined}
              header={fullChat && { ...fullChat, viewActions: <div ref={setChatActionsHost} className="flex shrink-0 items-center empty:hidden" /> }}
              seed={chatSeed} sideChat={sideChat && !split} launch={chatLaunch} onLaunchSettled={finishLaunch} compact={compactChat} toolsHost={chatToolsHost}
              ready={ready} ptyWritable={status.writable && !status.attaching} attaching={status.attaching}
              screen={readChatScreen} screenSeq={screenSeq} subscribeScreen={subscribeScreen} repaintScreen={repaintScreen}
              onShowTerminal={() => split ? session.current?.focus() : showView('terminal')}
              temporaryTerminal={selection.temporary} onHandleHere={selectedView === 'chat' ? handleInPlace : undefined}
              status={chatVisible && focused ? statusSlot?.('chat') : undefined} />
          </div>
        )}
        {layout.divider}
      </div>
      {shortcutBarCollapsed && terminalStatus?.('bar')}
      {largePaste && terminalVisible && (
        <Modal
          title={t('粘贴大段文本？')}
          description={t('将粘贴 {lines} 行（{size}）。也可以存为文件，只把文件路径粘贴到终端。', { lines: largePaste.lines, size: largePaste.size })}
          onClose={() => answerLargePaste('cancel')}
          width="max-w-md"
          bodyClassName="hidden"
          footer={(
            <div className="flex justify-end gap-2">
              <button type="button" className="qn-button-subtle" onClick={() => answerLargePaste('cancel')}>{t('取消')}</button>
              <button type="button" className="qn-button-subtle" onClick={() => answerLargePaste('file')}>{t('存为文件后粘贴路径')}</button>
              <button type="button" className="qn-button" onClick={() => answerLargePaste('paste')}>{t('直接粘贴')}</button>
            </div>
          )}
        >
          {null}
        </Modal>
      )}
      {fileLink.hover && terminalVisible && (
        <TerminalFileLinkCard hover={fileLink.hover} cardProps={fileLink.cardProps} onClose={fileLink.close}
          actions={terminalFileLinkActions(fileLink.hover.location,
            { local: isOnThisComputer(targetId), browserPreview: Boolean(window.qn?.browserPreview) })}
          onAction={(action) => { if (fileLink.hover) runFileLinkAction(action, fileLink.hover.location) }} />
      )}
    </div>
  )
}

function finishLaunchOf(termId: string): void {
  const dock = useTerminalDock.getState()
  dock.finishLaunch(dock.launches.find((launch) => launch.termId === termId)?.id)
}
