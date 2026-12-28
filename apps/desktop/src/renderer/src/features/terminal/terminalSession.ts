import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal, type ITheme } from '@xterm/xterm'
import type { TermActivityEvt, TermDataEvt, TermErrorEvt, TermExitEvt, TermExitInfo, TermInfo, TermOutputChunk, TermResizedEvt } from '@qn/protocol'
import { parseOsc52, TERMINAL_CHAT_MIN_ROWS, terminalChatScreen, t, translateMessage, type FileLocation } from '@qn/codex-client'
import { SerializeAddon } from '../../../../../../../vendor/xterm-addon-serialize/serialize.mjs'
import type { TerminalGpuAcceleration } from '../../../../shared/backendApi'
import { DEFAULT_FONT_SIZES } from '../../../../shared/fontSizes'
import { fontFamilyStack } from '../../../../shared/fontFamilies'
import { TERMINAL_KEY_ENTER_DELAY_MS } from '../../../../shared/terminalShortcuts'
import { copyText } from '../../lib/clipboard'
import { friendlyError } from '../../lib/errors'
import { THEME_CHANGE_EVENT } from '../../lib/theme'
import { onServerEvt, serverCall } from '../workspace/serverCall'
import { planTerminalReplay } from './terminalModel'
import { createTerminalPathExistence } from './terminalPathExistence'
import { terminalFileLinkGesture } from './terminalFileLinkActions'
import { terminalBufferText, terminalFileLinks, terminalOscFileLocation, visibleTerminalOutput } from './terminalOutput'
import { formatTerminalPaths, isLargePaste, pasteBatchName, terminalShell } from './terminalAttachments'
import { isTerminalAgentForeground, terminalKeyAction, terminalNewlineSequence } from './terminalKeys'
import { prepareTerminalAttachments, TerminalAttachmentError, type TerminalAttachmentSource } from './terminalAttachmentUpload'
import { terminalMinimumContrast, withAlpha } from './terminalAppearance'
import { createTerminalWebgl } from './terminalWebgl'
import { createTerminalKeySender, type TerminalKeyInput } from './terminalKeySender'
import { terminalSnapshotModeTail } from './terminalSnapshotModes'

export type LargePasteChoice = 'paste' | 'file' | 'cancel'

export type TerminalSessionHooks = {
  /** 大段文本粘贴前询问用户；缺省直接粘贴。 */
  confirmLargePaste?: (text: string) => Promise<LargePasteChoice>
  /** 快捷键清屏后通知界面重置查找状态。 */
  onClearOutput?: () => void
  /** Linux 图形会话类型，自动 GPU 模式在 Wayland 下回退 DOM；缺省视为未知。 */
  displayServer?: () => 'wayland' | 'x11' | undefined
  /** 终端内快捷键命中的自定义键；返回非空时由会话发送并吞掉这次按键。 */
  customKey?: (event: KeyboardEvent) => TerminalKeyInput | null
  /** 附件路径成功粘贴进终端后通知界面记入附件列表。 */
  onAttachmentsPasted?: (items: Array<{ path: string; pasted: boolean }>, sessionId: string | undefined) => void
  /**
   * 鼠标移入终端里的文件链接时给出位置（视口坐标），移出时为 null；界面据此显示链接操作卡片。
   * 单击链接时带 pinned，卡片立即出现并保持到点击别处、按 Esc 或滚动。
   */
  onFileLinkHover?: (hover: TerminalFileLinkHover | null) => void
  /** Shift+Ctrl（macOS Shift+⌘）单击文件链接：交给运行 QingCode 的电脑上的默认程序。 */
  onFileLinkSystemOpen?: (location: FileLocation) => void
  /** 屏幕上第一次出现可见字符（不只是控制序列）时通知一次，界面据此结束启动动效。 */
  onFirstContent?: () => void
  onScreenParsed?: () => void
}

export type TerminalFileLinkHover = { location: FileLocation; x: number; y: number; pinned?: boolean }

export type { TerminalKeyInput } from './terminalKeySender'

export type TerminalStatus = {
  writable: boolean
  attaching: boolean
  attachFailed: boolean
  historyLost: boolean
  supportsResize: boolean
  exit: TermExitInfo | undefined
  error: string | null
}

const ANSI_NAMES = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
] as const

function readCssVars(host: HTMLElement) {
  const style = getComputedStyle(host)
  return (name: string) => style.getPropertyValue(name).trim() || undefined
}

/** 终端配色取自当前主题的 CSS 变量，与运行输出共用同一套 16 色。 */
function terminalTheme(host: HTMLElement): ITheme {
  const read = readCssVars(host)
  const foreground = read('--color-qn-text')
  const theme: ITheme = {
    background: read('--color-qn-bg'),
    foreground,
    cursor: read('--color-qn-brand'),
    // 选区用带色调的半透明蓝，与 Codex 的灰色指令块、Claude 的灰色输入条区分开。
    selectionBackground: read('--qn-term-selection'),
    // 滚动条静止时与应用其他滚动条同色；悬停、拖动时用前景色加深，浅色主题下也看得见。
    scrollbarSliderBackground: read('--qn-scrollbar'),
    scrollbarSliderHoverBackground: withAlpha(foreground, 0.45),
    scrollbarSliderActiveBackground: withAlpha(foreground, 0.6),
    // 概览标尺只用来标搜索结果，不要它左侧那条亮边。
    overviewRulerBorder: 'rgba(0, 0, 0, 0)',
  }
  ANSI_NAMES.forEach((name, index) => {
    theme[name] = read(`--qn-ansi-${index}`)
  })
  return theme
}

/** 搜索高亮：全部匹配淡底，当前匹配实底加描边，并在滚动条旁的概览标尺上标出位置。xterm 要求 #RRGGBB。 */
function terminalSearchDecorations(host: HTMLElement): ISearchOptions['decorations'] {
  const read = readCssVars(host)
  const match = read('--qn-term-match')
  const active = read('--qn-term-match-active')
  const border = read('--qn-term-match-border')
  const ruler = read('--qn-term-match-ruler')
  if (!match || !active || !border || !ruler) return undefined
  return {
    matchBackground: match,
    matchOverviewRuler: ruler,
    activeMatchBackground: active,
    activeMatchBorder: border,
    activeMatchColorOverviewRuler: border,
  }
}

export function initialTerminalStatus(info: TermInfo): TerminalStatus {
  return {
    writable: false,
    attaching: false,
    attachFailed: false,
    historyLost: false,
    supportsResize: info.supportsResize,
    exit: info.exit,
    error: null,
  }
}

const MAX_INPUT_BYTES = 1024 * 1024
/** 悬停一行时最多探测的未知路径数，避免长列表输出一次发出大量 fs.stat。 */
const MAX_LINK_PROBES_PER_ROW = 8
const MAX_SNAPSHOT_BYTES = 512 * 1024
const SNAPSHOT_INTERVAL_MS = 500
/** 重绘时临时缩窄一列的停留时间：太短时 Windows 控制台可能把两次尺寸变化合并成一次“无变化”。 */
const REPAINT_NUDGE_MS = 120
/** 鼠标松开后多久内收到的 OSC 52 视为程序内拖选的结果；远程目标留出往返延迟。 */
const APP_SELECTION_WINDOW_MS = 3000
const DEFAULT_TERMINAL_FONT = '"Cascadia Mono", Consolas, "Courier New", monospace'
const encoder = new TextEncoder()
const rawBytes = (data: string): Uint8Array => Uint8Array.from(data, (character) => character.charCodeAt(0))

function encodeBytes(data: Uint8Array): string {
  const parts: string[] = []
  for (let start = 0; start < data.length; start += 8192) {
    parts.push(String.fromCharCode(...data.subarray(start, start + 8192)))
  }
  return btoa(parts.join(''))
}

function openLink(event: MouseEvent, url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false
  event.preventDefault()
  window.open(url, '_blank', 'noopener,noreferrer')
  return true
}

function canSerializeTerminal(terminal: Terminal): boolean {
  const input = (terminal as Terminal & { _core?: { _inputHandler?: {
    _parser?: { currentState: number }
    _utf8Decoder?: { interim: Uint8Array }
  } } })._core?._inputHandler
  // 与序列化插件一同校验 xterm 6 的解析边界。未完成的转义序列和 UTF-8 字节不在快照内。
  return input?._parser?.currentState === 0 && input._utf8Decoder?.interim?.[0] === 0
}

export function mountTerminalSession(
  host: HTMLElement,
  targetId: string,
  info: TermInfo & { created?: boolean },
  onStatus: (status: TerminalStatus) => void,
  onSearch: () => void,
  onSelection: (selected: boolean) => void = () => {},
  onOpenFile?: (location: FileLocation) => void,
  hooks: TerminalSessionHooks = {},
) {
  const { termId } = info
  // 解析输出里相对路径的目录：跟随 Agent 在 CLI 里的 /cd（daemon 经 Hook 得知），否则用终端启动目录。
  let linkCwd = info.agentCwd ?? info.cwd
  const terminal = new Terminal({
    cols: info.cols,
    rows: info.rows,
    // 光标常亮，与 VS Code 终端默认一致：xterm 的闪烁周期固定（WebGL 600ms、DOM 500ms）不可调，
    // 品牌色块状光标在 Claude Code 等 TUI 的输入行上闪得刺眼。
    cursorBlink: false,
    disableStdin: true,
    rightClickSelectsWord: false,
    allowProposedApi: true,
    fontFamily: DEFAULT_TERMINAL_FONT,
    fontSize: DEFAULT_FONT_SIZES.terminalFontSize,
    scrollback: 3000,
    // 滚轮每格多滚一点，补偿行距较紧时翻阅长输出偏慢。
    scrollSensitivity: 1.15,
    theme: terminalTheme(host),
    minimumContrastRatio: terminalMinimumContrast(readCssVars(host)('--color-qn-bg')),
    // 开启概览标尺才能在滚动条旁标出搜索结果；宽度同时决定滚动条宽度（默认 14px），取窄一些。
    overviewRuler: { width: 10 },
    // OSC 8 超链接：网址照旧打开；file: 目标（如 Claude Code 的 `[Image #1]`）交给文件查看面板。
    // xterm 默认丢弃非 http(s) 的 OSC 8 链接，需显式放开；其他协议在 openOscFileLink 里忽略。
    linkHandler: {
      allowNonHttpProtocols: true,
      activate: (event, uri) => {
        if (!openLink(event, uri)) openOscFileLink(event, uri)
      },
      hover: (event, uri) => {
        const location = terminalOscFileLocation(uri, linkCwd)
        if (location) hoverFileLink(event, location)
      },
      leave: (event) => hoverFileLink(event, null),
    },
  })
  const fit = new FitAddon()
  const search = new SearchAddon()
  const serialize = new SerializeAddon()
  terminal.loadAddon(fit)
  terminal.loadAddon(search)
  terminal.loadAddon(serialize)
  terminal.loadAddon(new Unicode11Addon())
  terminal.unicode.activeVersion = '11'
  terminal.loadAddon(new WebLinksAddon(openLink))
  terminal.open(host)
  // xterm 用具体色值绘制，主题切换时要重新取一次 CSS 变量。
  const onThemeChange = () => {
    terminal.options.theme = terminalTheme(host)
    terminal.options.minimumContrastRatio = terminalMinimumContrast(readCssVars(host)('--color-qn-bg'))
  }
  globalThis.addEventListener?.(THEME_CHANGE_EVENT, onThemeChange)
  // 标注当前渲染器，便于排查与界面验收。
  const markRenderer = (renderer: 'webgl' | 'dom') => {
    if (host.dataset) host.dataset.renderer = renderer
  }
  markRenderer('dom')
  // GPU 渲染在 open 之后按设置挂载；切换渲染器后单元格尺寸不同，需要重新适配行列。
  const webgl = createTerminalWebgl(terminal, {
    platform: globalThis.window?.qn?.platform,
    displayServer: () => hooks.displayServer?.(),
    onRendererChange: (renderer) => {
      markRenderer(renderer)
      scheduleFit()
    },
  })

  let status = initialTerminalStatus(info)
  // 开启鼠标跟踪的 TUI（如 Claude Code）自己绘制选区，xterm 没有选区；拖选结束后程序经 OSC 52 送来选中文字。
  // 记住这段文字当作“程序内选区”，供右键菜单与工具栏的复制、添加到对话使用；下次点击或按键即作废。
  let appSelection = ''
  let lastPointerUp = 0
  const reportSelection = () => onSelection(terminal.hasSelection() || appSelection !== '')
  const clearAppSelection = () => {
    if (!appSelection) return
    appSelection = ''
    reportSelection()
  }
  // 记下左键按下位置，抬起时移动过就算拖选，不弹出链接卡片。
  let pointerDownAt: { x: number; y: number } | null = null
  const onPointerDown = (event: MouseEvent) => {
    if (event.button !== 0) return
    pointerDownAt = { x: event.clientX, y: event.clientY }
    clearAppSelection()
  }
  const onPointerUp = (event: MouseEvent) => {
    if (event.button === 0) lastPointerUp = Date.now()
  }
  host.addEventListener?.('mousedown', onPointerDown, true)
  host.addEventListener?.('mouseup', onPointerUp, true)
  // OSC 52：CLI（如 Claude Code 选中即复制）请求写剪贴板。接回时回放的历史不重复写入，xterm 默认不处理该序列。
  terminal.parser.registerOscHandler(52, (body) => {
    if (status.attaching) return true
    const text = parseOsc52(body)
    if (!text) return true
    void copyText(text).then((ok) => { if (!ok) update({ error: t('无法复制终端选中的内容') }) })
    // 只把紧跟鼠标拖选的写入当作选区；/copy 等命令触发的写入不算，避免菜单出现看不见的选区。
    if (Date.now() - lastPointerUp <= APP_SELECTION_WINDOW_MS) {
      appSelection = text
      reportSelection()
    }
    return true
  })
  let lastSeq = 0
  let renderedSeq = 0
  // 只在有人关心时逐次检查可见区域，找到第一个可见字符后不再检查。
  let contentSeen = !hooks.onFirstContent
  const checkContent = () => {
    if (contentSeen || disposed) return
    const buffer = terminal.buffer.active
    for (let row = 0; row < terminal.rows; row++) {
      if (!buffer.getLine(buffer.viewportY + row)?.translateToString(true).trim()) continue
      contentSeen = true
      hooks.onFirstContent?.()
      return
    }
  }
  let savedSnapshot = { seq: 0, cols: 0, rows: 0 }
  let snapshotTimer: ReturnType<typeof setTimeout> | undefined
  let snapshotInFlight = false
  let snapshotUnsupported = false
  let starting = info.created === true
  let visible = false
  let interactive = true
  let visibilityVersion = 0
  let pasteSessionId = info.agent?.sessionId
  let ready = false
  let disposed = false
  let activeConnection = 0
  let off: Array<() => void> = []
  let fitTimer: ReturnType<typeof setTimeout> | undefined

  const publishSnapshot = () => {
    clearTimeout(snapshotTimer)
    snapshotTimer = undefined
    const { cols, rows } = terminal
    // 历史丢失后仍要继续上传快照：否则之后每次接回都只能再次 resync，屏幕永远恢复不了。
    if (!ready || snapshotUnsupported || snapshotInFlight || status.attaching || status.attachFailed ||
      renderedSeq <= 0 || renderedSeq !== lastSeq || !canSerializeTerminal(terminal) ||
      (renderedSeq === savedSnapshot.seq && cols === savedSnapshot.cols && rows === savedSnapshot.rows)) return
    const point = { seq: renderedSeq, cols, rows }
    let bytes: Uint8Array
    try {
      // 序列化插件漏掉的鼠标编码与光标隐藏补在末尾，全屏 TUI 接回后滚轮和点击才能照常上报。
      const tail = terminalSnapshotModeTail(terminal)
      bytes = encoder.encode(serialize.serialize({ scrollback: 120 }) + tail)
      if (bytes.length > MAX_SNAPSHOT_BYTES) bytes = encoder.encode(serialize.serialize({ scrollback: 0 }) + tail)
      if (bytes.length > MAX_SNAPSHOT_BYTES) return
    } catch {
      // 快照失败时仍按现有的输出环形缓冲接回。
      snapshotUnsupported = true
      return
    }
    const connection = activeConnection
    snapshotInFlight = true
    void serverCall(targetId, 'term.snapshot', { termId, ...point, data: encodeBytes(bytes) }).then(() => {
      if (connection === activeConnection) savedSnapshot = point
    }).catch((error: unknown) => {
      if (connection === activeConnection && (error as { code?: unknown } | null)?.code === 'method') snapshotUnsupported = true
    }).finally(() => {
      snapshotInFlight = false
      // 持续输出时，仅在接收到了新一批内容后再排一次快照。
      if (!disposed && (connection !== activeConnection || point.seq !== renderedSeq || cols !== terminal.cols || rows !== terminal.rows)) {
        scheduleSnapshot()
      }
    })
  }

  function scheduleSnapshot() {
    if (ready && !snapshotUnsupported && !snapshotInFlight && snapshotTimer === undefined) {
      snapshotTimer = setTimeout(publishSnapshot, SNAPSHOT_INTERVAL_MS)
    }
  }

  const update = (patch: Partial<TerminalStatus>) => {
    if (disposed) return
    status = { ...status, ...patch }
    terminal.options.disableStdin = !status.writable
    onStatus(status)
  }

  const reportError = (err: unknown, fallback: string) => update({ error: translateMessage(friendlyError(err, fallback)) })

  let latestClick = 0
  /** 先确认目标不是目录再交给文件查看面板；链接卡片里的「打开文件」也走这里。 */
  const openFileLocation = (location: FileLocation) => {
    if (!onOpenFile || !visible) return
    const click = ++latestClick
    const version = visibilityVersion
    const current = () => !disposed && visible && click === latestClick && version === visibilityVersion
    void serverCall(targetId, 'fs.stat', { path: location.path }).then(({ kind }) => {
      if (!current()) return
      if (kind === 'dir') update({ error: t('终端路径指向目录：{path}', { path: location.path }) })
      else onOpenFile(location)
    }).catch((err: unknown) => {
      if (current()) reportError(err, t('无法打开终端中的文件：{path}', { path: location.path }))
    })
  }

  /**
   * 终端里的文件链接（OSC 8 与正文路径共用）：单击弹出操作卡片，Ctrl/Cmd+单击在应用内打开，
   * Shift+Ctrl/Cmd+单击用默认程序打开。有选区或拖选时不响应。
   */
  const openTerminalFile = (event: MouseEvent, location: FileLocation) => {
    if (!onOpenFile || !visible || terminal.hasSelection()) return
    const gesture = terminalFileLinkGesture(event, window.qn?.platform === 'darwin', pointerDownAt)
    if (!gesture) return
    event.preventDefault()
    if (gesture === 'open') openFileLocation(location)
    else if (gesture === 'system') hooks.onFileLinkSystemOpen?.(location)
    else hooks.onFileLinkHover?.({ location, x: event.clientX, y: event.clientY, pinned: true })
  }

  function hoverFileLink(event: MouseEvent, location: FileLocation | null) {
    if (!onOpenFile || !hooks.onFileLinkHover) return
    hooks.onFileLinkHover(location && visible ? { location, x: event.clientX, y: event.clientY } : null)
  }

  function openOscFileLink(event: MouseEvent, uri: string) {
    const location = terminalOscFileLocation(uri, linkCwd)
    if (location) openTerminalFile(event, location)
  }

  if (onOpenFile) {
    const existence = createTerminalPathExistence((path) => serverCall(targetId, 'fs.stat', { path }))
    terminal.registerLinkProvider({
      provideLinks: (row, callback) => {
        const unknown: string[] = []
        const links = terminalFileLinks(terminal, row, linkCwd, openTerminalFile, hoverFileLink, (path) => {
          const known = existence.read(path)
          if (known === undefined) unknown.push(path)
          return known === true
        })
        // 一行里的路径先探测（每行最多几个），确认后再给出完整链接；只带行号的路径不必等待。
        if (!unknown.length) {
          callback(links)
          return
        }
        void existence.probe(unknown.slice(0, MAX_LINK_PROBES_PER_ROW)).then(() => {
          callback(disposed ? undefined : terminalFileLinks(terminal, row, linkCwd, openTerminalFile, hoverFileLink,
            (path) => existence.read(path) === true))
        })
      },
    })
  }

  const write = async (bytes: Uint8Array, shortcut = false): Promise<boolean> => {
    if (!status.writable || bytes.length === 0) return false
    if (bytes.length > MAX_INPUT_BYTES) {
      update({ error: t('单次终端输入不能超过 1 MiB') })
      return false
    }
    const connection = activeConnection
    try {
      const result = await serverCall(targetId, 'term.write', { termId, data: encodeBytes(bytes), shortcut })
      return connection === activeConnection && result.acceptedBytes === bytes.length
    } catch (err) {
      if (connection === activeConnection) reportError(err, t('终端输入发送失败'))
      return false
    }
  }

  const resize = (cols: number, rows: number) => {
    if (terminal.cols === cols && terminal.rows === rows) return
    terminal.resize(cols, rows)
    scheduleSnapshot()
  }

  const proposeSize = () => {
    const next = fit.proposeDimensions()
    // 聊天盖住终端且面板很矮时，CLI 画不全输入框，聊天便无法核对。
    return next && !interactive ? { ...next, rows: Math.max(next.rows, TERMINAL_CHAT_MIN_ROWS) } : next
  }

  const scheduleFit = () => {
    clearTimeout(fitTimer)
    if (!visible || !status.writable || !status.supportsResize) return
    fitTimer = setTimeout(() => {
      const dimensions = proposeSize()
      if (!dimensions || !host.clientWidth || !host.clientHeight) return
      const cols = Math.min(1000, dimensions.cols)
      const rows = Math.min(1000, dimensions.rows)
      if (terminal.cols === cols && terminal.rows === rows) return
      const connection = activeConnection
      void serverCall(targetId, 'term.resize', { termId, cols, rows }).then((result) => {
        if (connection === activeConnection) resize(result.cols, result.rows)
      }).catch((err: unknown) => {
        if (connection === activeConnection) reportError(err, t('调整终端尺寸失败'))
      })
    }, 80)
  }

  /**
   * 历史输出被截断（resync）后屏幕上只剩零散的差量绘制，Claude Code 等差量渲染的 TUI 不会自行补画。
   * 改一次列数再改回，让前台程序收到窗口变化后整屏重绘；目标尺寸本就不同时只需调整一次。
   */
  const repaint = () => {
    const connection = activeConnection
    const current = () => !disposed && connection === activeConnection
    const proposed = visible && host.clientWidth && host.clientHeight ? proposeSize() : undefined
    const cols = Math.min(1000, proposed?.cols ?? terminal.cols)
    const rows = Math.min(1000, proposed?.rows ?? terminal.rows)
    const apply = (nextCols: number, nextRows: number) =>
      serverCall(targetId, 'term.resize', { termId, cols: nextCols, rows: nextRows }).then((result) => {
        if (current()) resize(result.cols, result.rows)
      })
    const unchanged = cols === terminal.cols && rows === terminal.rows
    const steps = unchanged && cols > 1
      ? apply(cols - 1, rows)
        .then(() => new Promise<void>((resolve) => setTimeout(resolve, REPAINT_NUDGE_MS)))
        .then(() => (current() ? apply(cols, rows) : undefined))
      : apply(cols, rows)
    void steps.then(() => {
      if (current()) scheduleFit()
    }).catch((err: unknown) => {
      if (current()) reportError(err, t('调整终端尺寸失败'))
    })
  }

  /** 快捷键栏发送：按键盘输入写入（不走粘贴），回车单独延迟发送并按顺序排队，避免 TUI 把它当作同一次粘贴。 */
  const keySender = createTerminalKeySender({
    write: (text) => write(encoder.encode(text), true),
    canWrite: () => !disposed && interactive && status.writable,
    enterDelayMs: TERMINAL_KEY_ENTER_DELAY_MS,
  })
  const sendKey = (input: TerminalKeyInput) => keySender.send(input)

  const stopListening = () => {
    activeConnection += 1
    keySender.cancel()
    for (const unsubscribe of off) unsubscribe()
    off = []
    clearTimeout(fitTimer)
    clearTimeout(snapshotTimer)
    snapshotTimer = undefined
  }

  const attach = () => {
    if (!ready) return
    stopListening()
    const connection = activeConnection
    const current = () => connection === activeConnection
    const sinceSeq = lastSeq
    let pending: TermOutputChunk[] | null = []
    let exitDuringAttach: TermExitInfo | undefined
    let resizeDuringAttach: TermResizedEvt | undefined
    let agentDuringAttach: TermActivityEvt['agent']
    let drawingSnapshot = false

    const writeOutput = (chunk: TermOutputChunk) => {
      if (chunk.seq <= lastSeq) return
      lastSeq = chunk.seq
      terminal.write(rawBytes(atob(chunk.data)), () => {
        if (!current()) return
        renderedSeq = chunk.seq
        scheduleSnapshot()
        checkContent()
        if (!status.attaching && renderedSeq === lastSeq) hooks.onScreenParsed?.()
      })
    }
    const onTerminalEvent = <T extends { termId: string }>(name: string, event: (payload: T) => void) =>
      onServerEvt<T>(name, (eventTargetId, payload) => {
        if (eventTargetId === targetId && payload.termId === termId) event(payload)
      })
    const onAttachError = (err: unknown) => {
      if (!current()) return
      stopListening()
      update({ attaching: false, attachFailed: true })
      reportError(err, t('接回终端失败'))
    }

    update({ writable: false, attaching: true, attachFailed: false, error: null })
    off = [
      onTerminalEvent<TermDataEvt>('term.data', (chunk) => {
        if (pending) pending.push(chunk)
        else if (chunk.seq > lastSeq + 1) attach()
        else writeOutput(chunk)
      }),
      onTerminalEvent<TermExitEvt>('term.exit', ({ code, signal, reason }) => {
        const exit: TermExitInfo = { code, signal, ...(reason ? { reason } : {}) }
        if (pending) exitDuringAttach = exit
        update({ writable: false, exit })
      }),
      onTerminalEvent<TermResizedEvt>('term.resized', (dimensions) => {
        resizeDuringAttach = dimensions
        if (!pending && !drawingSnapshot) resize(dimensions.cols, dimensions.rows)
      }),
      onTerminalEvent<TermErrorEvt>('term.error', ({ message }) => update({ error: translateMessage(message) })),
      onTerminalEvent<TermActivityEvt>('term.activity', ({ agentCwd, agent }) => {
        if (agentCwd) linkCwd = agentCwd
        // 同一 PTY 可以直接切换会话。即使很快切回，也要取消原先未完成的粘贴。
        if (pending && agent) agentDuringAttach = agent
        if (agent && agent.sessionId !== pasteSessionId) {
          pasteSessionId = agent.sessionId
          visibilityVersion += 1
        }
      }),
    ]
    void serverCall(targetId, 'term.attach', { termId, sinceSeq }).then((result) => {
      if (!current()) return
      // 断线期间可能又 /cd 过：以接回时的目录为准。
      linkCwd = result.agentCwd ?? result.cwd
      // 接回期间收到的会话切换优先于早先生成的终端快照。
      pasteSessionId = (agentDuringAttach ?? result.agent)?.sessionId
      const applyReplay = () => {
        if (!current()) return
        try {
          const replay = planTerminalReplay(sinceSeq, result, pending ?? [])
          pending = null
          lastSeq = replay.baseSeq
          if (replay.reset) {
            terminal.reset()
            savedSnapshot = { seq: 0, cols: 0, rows: 0 }
          }
          const dimensions = resizeDuringAttach ?? result
          if (replay.snapshot) {
            drawingSnapshot = true
            resize(replay.snapshot.cols, replay.snapshot.rows)
            terminal.write(rawBytes(atob(replay.snapshot.data)), () => {
              if (!current()) return
              drawingSnapshot = false
              const latest = resizeDuringAttach ?? result
              resize(latest.cols, latest.rows)
            })
          } else {
            resize(dimensions.cols, dimensions.rows)
          }
          const exit = exitDuringAttach ?? result.exit
          // 新 shell 的启动输出可能含等待应答的查询；已存在会话的回放保持只读。
          const startupInput = starting && !replay.reset && result.alive && !exit
          starting = false
          update({
            exit,
            writable: startupInput,
            supportsResize: result.supportsResize,
            historyLost: replay.reset ? replay.historyLost : status.historyLost,
          })
          for (const chunk of replay.chunks) writeOutput(chunk)

          // 旧会话等历史写入解析完成后才恢复输入，避免重复应答终端查询。
          const replayedThrough = lastSeq
          terminal.write('', () => {
            if (!current()) return
            renderedSeq = replayedThrough
            checkContent()
            update({ attaching: false, writable: result.alive && !status.exit })
            if (renderedSeq === lastSeq) hooks.onScreenParsed?.()
            if (replay.historyLost && status.writable && status.supportsResize) repaint()
            else scheduleFit()
            scheduleSnapshot()
          })
        } catch (err) {
          onAttachError(err)
        }
      }
      // 先处理已排队的写入，再清理 xterm 的解析状态与屏幕。
      if (result.mode === 'replay') applyReplay()
      else terminal.write('', applyReplay)
    }).catch(onAttachError)
  }

  const currentSelection = () => terminal.getSelection() || appSelection

  const copy = async (selection = currentSelection()) => {
    if (selection && !await copyText(selection)) update({ error: t('无法复制终端选中的内容') })
  }

  const canClearOutput = () => !status.attaching && terminal.buffer.active.type === 'normal'

  const clearOutput = () => {
    // 保留当前输入行，备用屏交给正在运行的全屏程序管理。
    if (!canClearOutput()) return false
    terminal.clearSelection()
    search.clearDecorations()
    terminal.clear()
    return true
  }

  const pasteGuard = () => {
    const connection = activeConnection
    const version = visibilityVersion
    return () => !disposed && interactive && connection === activeConnection && version === visibilityVersion && status.writable
  }

  /** 把附件换成目标机路径后按终端类型转义，经 bracketed paste 填入；不会附带回车。 */
  const pasteAttachments = async (sources: TerminalAttachmentSource[], current = pasteGuard()) => {
    if (!sources.length || !interactive || !status.writable) return false
    try {
      const { paths, skipped, pasted } = await prepareTerminalAttachments(targetId, info, sources)
      if (!current()) return false
      if (skipped.length) update({ error: t('已跳过无法上传的项目（如文件夹）：{names}', { names: skipped.join(', ') }) })
      if (!paths.length) return false
      const text = formatTerminalPaths(paths, terminalShell(info))
      if (text === null) {
        update({ error: t('附件路径包含无法安全粘贴的字符') })
        return false
      }
      terminal.paste(text)
      hooks.onAttachmentsPasted?.(paths.map((path, index) => ({ path, pasted: pasted[index] === true })), pasteSessionId)
      return true
    } catch (err) {
      if (current()) {
        if (err instanceof TerminalAttachmentError) update({ error: err.message })
        else reportError(err, t('附件上传失败'))
      }
      return false
    }
  }

  const pasteLargeText = async (text: string, current: () => boolean) => {
    const choice = await (hooks.confirmLargePaste?.(text) ?? Promise.resolve<LargePasteChoice>('paste'))
    if (!current() || choice === 'cancel') return
    if (choice === 'paste') {
      terminal.paste(text)
      return
    }
    const bytes = encoder.encode(text)
    await pasteAttachments([{ kind: 'bytes', name: `pasted-${pasteBatchName(new Date())}.txt`, data: encodeBytes(bytes) }], current)
  }

  const paste = async () => {
    if (!visible || !interactive || !status.writable) return
    const current = pasteGuard()
    terminal.focus()
    const readSucceeded = () => {
      if (!current()) return false
      // 重试只撤销剪贴板的旧提示，保留连接或终端本身的错误。
      if (status.error === t('无法读取系统剪贴板') || status.error === t('剪贴板图片过大，无法作为终端附件')) {
        update({ error: null })
      }
      return true
    }
    try {
      if (!window.qn.readTerminalClipboardPayload) {
        const text = await window.qn.readTerminalClipboard()
        if (readSucceeded() && text) terminal.paste(text)
        return
      }
      const payload = await window.qn.readTerminalClipboardPayload()
      if (!readSucceeded()) return
      if (payload.kind === 'files') await pasteAttachments(payload.paths.map((path) => ({ kind: 'path', path })), current)
      else if (payload.kind === 'image') await pasteAttachments([{ kind: 'bytes', name: payload.name, data: payload.data }], current)
      else if (payload.kind === 'tooLarge') update({ error: t('剪贴板图片过大，无法作为终端附件') })
      else if (payload.kind === 'text') {
        if (isLargePaste(payload.text)) await pasteLargeText(payload.text, current)
        else terminal.paste(payload.text)
      }
    } catch {
      if (current()) update({ error: t('无法读取系统剪贴板') })
    }
  }

  const focus = () => { if (interactive && visible) terminal.focus() }
  /** 长文本面板填入：只在终端开着 bracketed paste 或文本只有一行时直接填入，避免多行在 Shell 里被逐行执行。 */
  const fillText = (text: string) => {
    if (!interactive || !status.writable || !text) return false
    if (!terminal.modes.bracketedPasteMode && /[\r\n]/.test(text)) return false
    terminal.focus()
    terminal.paste(text)
    return true
  }

  terminal.onData((data) => write(encoder.encode(data)))
  terminal.onBinary((data) => write(rawBytes(data)))
  terminal.onSelectionChange(reportSelection)
  let title = ''
  terminal.onTitleChange((next) => { title = next })
  const agentForeground = () => info.agent !== undefined || isTerminalAgentForeground({
    alternateBuffer: terminal.buffer.active.type === 'alternate',
    mouseTracking: terminal.modes.mouseTrackingMode !== 'none',
    focusReporting: terminal.modes.sendFocusMode,
    title,
  })
  const insertNewline = () => {
    if (interactive && status.writable) write(encoder.encode(terminalNewlineSequence(info.agent)))
  }
  terminal.attachCustomKeyEventHandler((event) => {
    if (!interactive) return false
    // 按键（复制快捷键除外）多半会让程序取消选区或改写屏幕，程序内选区随之作废。
    if (event.type === 'keydown' && !['Control', 'Shift', 'Alt', 'Meta'].includes(event.key) &&
      !(event.key.toLowerCase() === 'c' && (event.ctrlKey || event.metaKey))) clearAppSelection()
    // 自定义键的组合只在终端内生效，优先于终端自身处理；按住不放不重复发送。
    const custom = hooks.customKey?.(event)
    if (custom) {
      if (event.type === 'keydown' && !event.repeat) sendKey(custom)
      event.preventDefault()
      return false
    }
    const action = terminalKeyAction(event, {
      mac: window.qn?.platform === 'darwin',
      hasSelection: terminal.hasSelection(),
      // 只有 Shift+Enter 依赖前台判定，其余按键不必读终端模式。
      agentForeground: event.key === 'Enter' && agentForeground(),
    })
    if (!action) return true
    // keyup 等事件也一并拦下，避免 xterm 或浏览器再处理一次；长按不重复执行。
    event.preventDefault()
    if (event.type !== 'keydown' || event.repeat) return false
    if (action === 'newline') insertNewline()
    else if (action === 'copy') void copy()
    else if (action === 'paste') void paste()
    else if (action === 'search') onSearch()
    else if (clearOutput()) hooks.onClearOutput?.()
    return false
  })

  const observer = new ResizeObserver(scheduleFit)
  observer.observe(host)

  return {
    setFont(fontSize: number, fontFamily: string) {
      terminal.options.fontSize = fontSize
      terminal.options.fontFamily = fontFamilyStack(fontFamily, DEFAULT_TERMINAL_FONT)
      scheduleFit()
    },
    setGpuAcceleration(mode: TerminalGpuAcceleration) {
      webgl.setMode(mode)
    },
    renderer: () => webgl.renderer(),
    setReady(next: boolean) {
      if (ready === next) return
      ready = next
      if (ready) {
        snapshotUnsupported = false
        attach()
      }
      else {
        stopListening()
        update({ writable: false, attaching: false })
      }
    },
    /** focus 为 false 时只显示不抢焦点：分屏里同时显示多块，只有当前块获得键盘焦点。 */
    setVisible(next: boolean, focus = true) {
      if (visible && !next) {
        visibilityVersion += 1
        publishSnapshot()
      }
      visible = next
      if (visible && focus && interactive) terminal.focus()
      scheduleFit()
    },
    setInteractive(next: boolean) {
      if (interactive === next) return
      interactive = next
      if (!interactive) {
        // 保留解析与应答终端查询，取消来自隐藏界面的输入和还在等待的粘贴。
        visibilityVersion += 1
        keySender.cancel()
        terminal.textarea?.blur()
      }
      scheduleFit()
    },
    /** 聊天读不到输入框时，让 CLI 按当前窗口大小整屏重绘。 */
    repaint() {
      if (!disposed && ready && status.writable && !status.attaching && status.supportsResize) repaint()
    },
    screenSeq: () => renderedSeq,
    chatScreen(): string[] | null {
      if (disposed || !ready || !status.writable || status.attaching || renderedSeq !== lastSeq) return null
      return terminalChatScreen(terminal.buffer.active, terminal.rows)
    },
    copy,
    async copyVisibleOutput() {
      const text = visibleTerminalOutput(terminal)
      return text ? copyText(text) : undefined
    },
    paste,
    pasteAttachments: (sources: TerminalAttachmentSource[]) => pasteAttachments(sources),
    /** 把目标机上已有的路径按终端类型转义后粘贴，不附带回车。 */
    pastePaths(paths: string[]) {
      if (!interactive || !status.writable || !paths.length) return false
      const text = formatTerminalPaths(paths, terminalShell(info))
      if (text === null) {
        update({ error: t('附件路径包含无法安全粘贴的字符') })
        return false
      }
      terminal.focus()
      terminal.paste(text)
      return true
    },
    fillText,
    canFillMultiline: () => terminal.modes.bracketedPasteMode,
    exportText: () => terminalBufferText(terminal),
    focus,
    selection: currentSelection,
    selectAll: () => terminal.selectAll(),
    scrollToBottom: () => terminal.scrollToBottom(),
    canClearOutput,
    clearOutput,
    insertNewline,
    sendKey,
    /** 收回用户在聊天中放弃的原生菜单。此时终端已隐藏，不受 interactive 限制。 */
    pressEscape() {
      if (!disposed && status.writable) write(encoder.encode('\x1b'))
    },
    find(query: string, backward: boolean, incremental: boolean) {
      if (!query) {
        search.clearDecorations()
        return false
      }
      // 每次查找时读取高亮色，主题切换后下一次查找即生效。
      const decorations = terminalSearchDecorations(host)
      return backward ? search.findPrevious(query, { decorations }) : search.findNext(query, { incremental, decorations })
    },
    clearSearch() {
      search.clearDecorations()
      focus()
    },
    attach,
    openFileLocation,
    dismissError: () => update({ error: null }),
    dispose() {
      publishSnapshot()
      disposed = true
      globalThis.removeEventListener?.(THEME_CHANGE_EVENT, onThemeChange)
      host.removeEventListener?.('mousedown', onPointerDown, true)
      host.removeEventListener?.('mouseup', onPointerUp, true)
      observer.disconnect()
      stopListening()
      if (ready) void serverCall(targetId, 'term.detach', { termId }).catch(() => {})
      webgl.dispose()
      terminal.dispose()
    },
  }
}
