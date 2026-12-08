import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal, type ITheme } from '@xterm/xterm'
import type { TermDataEvt, TermErrorEvt, TermExitEvt, TermExitInfo, TermInfo, TermOutputChunk, TermResizedEvt } from '@qn/protocol'
import { t, translateMessage, type FileLocation } from '@qn/codex-client'
import { SerializeAddon } from '../../../../../../../vendor/xterm-addon-serialize/serialize.mjs'
import { DEFAULT_FONT_SIZES } from '../../../../shared/fontSizes'
import { fontFamilyStack } from '../../../../shared/fontFamilies'
import { copyText } from '../../lib/clipboard'
import { friendlyError } from '../../lib/errors'
import { THEME_CHANGE_EVENT } from '../../lib/theme'
import { onServerEvt, serverCall } from '../workspace/serverCall'
import { planTerminalReplay } from './terminalModel'
import { terminalBufferText, terminalFileLinks, terminalOscFileLocation, visibleTerminalOutput } from './terminalOutput'
import { agentShiftEnterSequence, formatTerminalPaths, isLargePaste, pasteBatchName, terminalShell } from './terminalAttachments'
import { prepareTerminalAttachments, TerminalAttachmentError, type TerminalAttachmentSource } from './terminalAttachmentUpload'

export type LargePasteChoice = 'paste' | 'file' | 'cancel'

export type TerminalSessionHooks = {
  /** 大段文本粘贴前询问用户；缺省直接粘贴。 */
  confirmLargePaste?: (text: string) => Promise<LargePasteChoice>
}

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

/** 终端配色取自当前主题的 CSS 变量，与运行输出共用同一套 16 色。 */
function terminalTheme(host: HTMLElement): ITheme {
  const style = getComputedStyle(host)
  const read = (name: string) => style.getPropertyValue(name).trim() || undefined
  const theme: ITheme = {
    background: read('--color-qn-bg'),
    foreground: read('--color-qn-text'),
    cursor: read('--color-qn-brand'),
    // 只有浅色主题定义了这个变量；深色沿用 xterm 默认的半透明白。
    selectionBackground: read('--qn-term-selection'),
  }
  ANSI_NAMES.forEach((name, index) => {
    theme[name] = read(`--qn-ansi-${index}`)
  })
  return theme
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
const MAX_SNAPSHOT_BYTES = 512 * 1024
const SNAPSHOT_INTERVAL_MS = 500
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
  const terminal = new Terminal({
    cols: info.cols,
    rows: info.rows,
    cursorBlink: true,
    disableStdin: true,
    rightClickSelectsWord: false,
    allowProposedApi: true,
    fontFamily: DEFAULT_TERMINAL_FONT,
    fontSize: DEFAULT_FONT_SIZES.terminalFontSize,
    scrollback: 3000,
    theme: terminalTheme(host),
    // OSC 8 超链接：网址照旧打开；file: 目标（如 Claude Code 的 `[Image #1]`）交给文件查看面板。
    linkHandler: {
      activate: (event, uri) => {
        if (!openLink(event, uri)) openOscFileLink(event, uri)
      },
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
  }
  globalThis.addEventListener?.(THEME_CHANGE_EVENT, onThemeChange)

  let status = initialTerminalStatus(info)
  let lastSeq = 0
  let renderedSeq = 0
  let savedSnapshot = { seq: 0, cols: 0, rows: 0 }
  let snapshotTimer: ReturnType<typeof setTimeout> | undefined
  let snapshotInFlight = false
  let snapshotUnsupported = false
  let starting = info.created === true
  let visible = false
  let visibilityVersion = 0
  let ready = false
  let disposed = false
  let activeConnection = 0
  let off: Array<() => void> = []
  let fitTimer: ReturnType<typeof setTimeout> | undefined

  const publishSnapshot = () => {
    clearTimeout(snapshotTimer)
    snapshotTimer = undefined
    const { cols, rows } = terminal
    if (!ready || snapshotUnsupported || snapshotInFlight || status.attaching || status.attachFailed || status.historyLost ||
      renderedSeq <= 0 || renderedSeq !== lastSeq || !canSerializeTerminal(terminal) ||
      (renderedSeq === savedSnapshot.seq && cols === savedSnapshot.cols && rows === savedSnapshot.rows)) return
    const point = { seq: renderedSeq, cols, rows }
    let bytes: Uint8Array
    try {
      bytes = encoder.encode(serialize.serialize({ scrollback: 120 }))
      if (bytes.length > MAX_SNAPSHOT_BYTES) bytes = encoder.encode(serialize.serialize({ scrollback: 0 }))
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
  /** Ctrl/Cmd+单击打开终端里的文件；与正文路径识别共用同一手势与目录检查。 */
  const openTerminalFile = (event: MouseEvent, location: FileLocation) => {
    if (!onOpenFile) return
    const modifier = window.qn?.platform === 'darwin' ? event.metaKey : event.ctrlKey
    if (!visible || event.button !== 0 || !modifier || terminal.hasSelection()) return
    event.preventDefault()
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

  function openOscFileLink(event: MouseEvent, uri: string) {
    const location = terminalOscFileLocation(uri, info.cwd)
    if (location) openTerminalFile(event, location)
  }

  if (onOpenFile) {
    terminal.registerLinkProvider({
      provideLinks: (row, callback) => callback(terminalFileLinks(terminal, row, info.cwd, openTerminalFile)),
    })
  }

  const write = (bytes: Uint8Array) => {
    if (!status.writable || bytes.length === 0) return
    if (bytes.length > MAX_INPUT_BYTES) {
      update({ error: t('单次终端输入不能超过 1 MiB') })
      return
    }
    const connection = activeConnection
    void serverCall(targetId, 'term.write', { termId, data: encodeBytes(bytes) }).catch((err: unknown) => {
      if (connection === activeConnection) reportError(err, t('终端输入发送失败'))
    })
  }

  const resize = (cols: number, rows: number) => {
    if (terminal.cols === cols && terminal.rows === rows) return
    terminal.resize(cols, rows)
    scheduleSnapshot()
  }

  const scheduleFit = () => {
    clearTimeout(fitTimer)
    if (!visible || !status.writable || !status.supportsResize) return
    fitTimer = setTimeout(() => {
      const dimensions = fit.proposeDimensions()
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

  const stopListening = () => {
    activeConnection += 1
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
    let drawingSnapshot = false

    const writeOutput = (chunk: TermOutputChunk) => {
      if (chunk.seq <= lastSeq) return
      lastSeq = chunk.seq
      terminal.write(rawBytes(atob(chunk.data)), () => {
        if (!current()) return
        renderedSeq = chunk.seq
        scheduleSnapshot()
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
      onTerminalEvent<TermExitEvt>('term.exit', ({ code, signal }) => {
        if (pending) exitDuringAttach = { code, signal }
        update({ writable: false, exit: { code, signal } })
      }),
      onTerminalEvent<TermResizedEvt>('term.resized', (dimensions) => {
        resizeDuringAttach = dimensions
        if (!pending && !drawingSnapshot) resize(dimensions.cols, dimensions.rows)
      }),
      onTerminalEvent<TermErrorEvt>('term.error', ({ message }) => update({ error: translateMessage(message) })),
    ]
    void serverCall(targetId, 'term.attach', { termId, sinceSeq }).then((result) => {
      if (!current()) return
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
            update({ attaching: false, writable: result.alive && !status.exit })
            scheduleFit()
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

  const copy = async (selection = terminal.getSelection()) => {
    if (selection && !await copyText(selection)) update({ error: t('无法复制终端选中的内容') })
  }

  const canClearOutput = () => !status.attaching && terminal.buffer.active.type === 'normal'

  const pasteGuard = () => {
    const connection = activeConnection
    const version = visibilityVersion
    return () => !disposed && connection === activeConnection && version === visibilityVersion && status.writable
  }

  /** 把附件换成目标机路径后按终端类型转义，经 bracketed paste 填入；不会附带回车。 */
  const pasteAttachments = async (sources: TerminalAttachmentSource[], current = pasteGuard()) => {
    if (!sources.length || !status.writable) return false
    try {
      const { paths, skipped } = await prepareTerminalAttachments(targetId, info, sources)
      if (!current()) return false
      if (skipped.length) update({ error: t('已跳过无法上传的项目（如文件夹）：{names}', { names: skipped.join(', ') }) })
      if (!paths.length) return false
      const text = formatTerminalPaths(paths, terminalShell(info))
      if (text === null) {
        update({ error: t('附件路径包含无法安全粘贴的字符') })
        return false
      }
      terminal.paste(text)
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
    if (!visible || !status.writable) return
    const current = pasteGuard()
    terminal.focus()
    try {
      if (!window.qn.readTerminalClipboardPayload) {
        const text = await window.qn.readTerminalClipboard()
        if (text && current()) terminal.paste(text)
        return
      }
      const payload = await window.qn.readTerminalClipboardPayload()
      if (!current()) return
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

  /** 长文本面板填入：只在终端开着 bracketed paste 或文本只有一行时直接填入，避免多行在 Shell 里被逐行执行。 */
  const fillText = (text: string) => {
    if (!status.writable || !text) return false
    if (!terminal.modes.bracketedPasteMode && /[\r\n]/.test(text)) return false
    terminal.focus()
    terminal.paste(text)
    return true
  }

  terminal.onData((data) => write(encoder.encode(data)))
  terminal.onBinary((data) => write(rawBytes(data)))
  terminal.onSelectionChange(() => onSelection(terminal.hasSelection()))
  terminal.attachCustomKeyEventHandler((event) => {
    // Agent 终端里 Shift+Enter 换行不提交；普通 Shell 保持原样。
    if (info.agent && event.key === 'Enter' && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing) {
      if (event.type === 'keydown') write(encoder.encode(agentShiftEnterSequence(info.agent.kind)))
      event.preventDefault()
      return false
    }
    if (event.type !== 'keydown' || event.isComposing || event.altKey || !(event.ctrlKey || event.metaKey)) return true
    const key = event.key.toLowerCase()
    const platformModifier = window.qn?.platform === 'darwin' ? event.metaKey : event.ctrlKey
    if (key === 'v' && (platformModifier || event.shiftKey)) void paste()
    else if (event.shiftKey && key === 'c') void copy()
    else if (event.shiftKey && key === 'f') onSearch()
    else return true
    event.preventDefault()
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
      if (visible && focus) terminal.focus()
      scheduleFit()
    },
    copy,
    async copyVisibleOutput() {
      const text = visibleTerminalOutput(terminal)
      return text ? copyText(text) : undefined
    },
    paste,
    pasteAttachments: (sources: TerminalAttachmentSource[]) => pasteAttachments(sources),
    fillText,
    canFillMultiline: () => terminal.modes.bracketedPasteMode,
    exportText: () => terminalBufferText(terminal),
    focus: () => terminal.focus(),
    selection: () => terminal.getSelection(),
    selectAll: () => terminal.selectAll(),
    scrollToBottom: () => terminal.scrollToBottom(),
    canClearOutput,
    clearOutput() {
      // 保留当前输入行，备用屏交给正在运行的全屏程序管理。
      if (!canClearOutput()) return false
      terminal.clearSelection()
      search.clearDecorations()
      terminal.clear()
      return true
    },
    find(query: string, backward: boolean, incremental: boolean) {
      if (!query) {
        search.clearDecorations()
        return false
      }
      return backward ? search.findPrevious(query) : search.findNext(query, { incremental })
    },
    clearSearch() {
      search.clearDecorations()
      terminal.focus()
    },
    attach,
    dismissError: () => update({ error: null }),
    dispose() {
      publishSnapshot()
      disposed = true
      globalThis.removeEventListener?.(THEME_CHANGE_EVENT, onThemeChange)
      observer.disconnect()
      stopListening()
      if (ready) void serverCall(targetId, 'term.detach', { termId }).catch(() => {})
      terminal.dispose()
    },
  }
}
