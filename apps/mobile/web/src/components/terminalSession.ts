import { parseOsc52, TERMINAL_CHAT_MIN_ROWS, terminalChatScreen, t } from '@qn/codex-client'
import '@xterm/xterm/css/xterm.css'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { Terminal } from '@xterm/xterm'
import type { TermAttachResult, TermExitInfo, TermInfo, TermOutputChunk } from '@qn/protocol'
import { createTerminalKeySender, type TerminalKeyInput } from '../../../../desktop/src/renderer/src/features/terminal/terminalKeySender'
import { TERMINAL_KEY_ENTER_DELAY_MS } from '../../../../desktop/src/shared/terminalShortcuts'
import { copyText, getGateway } from '../client'
import { useMobilePreferences } from '../mobilePreferences'
import { projectRpc } from '../projectApi'
import { friendlyError } from '../state'
import { subscribeTerminalEvents } from '../terminalEvents'
import { createTerminalWebgl } from '../terminalGpu'
import { readTerminalFont } from '../terminalPreferences'
import { decodeTerminalOutput, encodeTerminalInput, planMobileTerminalReplay } from '../terminalReplay'
import { attachTerminalScrollbar } from './terminalScrollbar'
import { TERMINAL_SYMBOLS_FAMILY, TERMINAL_SYMBOLS_RANGE, TERMINAL_SYMBOLS_WOFF } from './terminalSymbolsFont'
import { attachTerminalTouchScroll, dispatchTerminalWheel, programJumpKeys, programScrollMode, type ProgramScrollMode } from './terminalScrollInput'
import type { Project } from '../types'

const encoder = new TextEncoder()
const MAX_INPUT = 128 * 1024
const MAX_PENDING = 1_024
/** 重绘时临时缩窄一列的停留时间，避免两次尺寸变化被目标控制台合并 */
const REPAINT_NUDGE_MS = 120
/** 手指滑动后滚动条与到顶 / 到底按钮的停留时间；在最新输出处停下后到时收起。 */
const SCROLL_REVEAL_MS = 1500

export type TerminalStatus = {
  attaching: boolean
  writable: boolean
  historyLost: boolean
  exit?: TermExitInfo
  error: string | null
}

/** reading：正在翻看历史（不在底部）；revealed：刚手动滑动过；atTop：已到最早的输出。 */
export type TerminalScrollState = { reading: boolean; revealed: boolean; atTop: boolean; program: ProgramScrollMode | null; canJump: boolean }

export type TerminalControls = {
  focus: () => void
  selectedText: () => string
  paste: () => Promise<void>
  search: (query: string, backwards?: boolean) => boolean
  readText: () => string
  screenSeq: () => number
  readScreen: () => string[] | null
  repaint: () => void
  setInteractive: (interactive: boolean) => void
  write: (text: string) => Promise<boolean>
  sendKey: (value: string) => void
  sendShortcut: (key: TerminalKeyInput) => boolean
  setFont: (size: number) => void
  scrollToBottom: () => void
  scrollToTop: () => void
  scrollProgram: (lines: number) => void
  pageProgram: (direction: -1 | 1) => void
  attach: () => void
  online: (connected: boolean) => void
}

function terminalTheme(host: HTMLElement) {
  const { backgroundColor, color, caretColor } = getComputedStyle(host)
  // xterm 使用实际色值绘制，避免画布与手机版主题的颜色脱节。
  return { background: backgroundColor, foreground: color, cursor: caretColor, cursorAccent: backgroundColor, selectionBackground: caretColor }
}

let symbolsFont: Promise<boolean> | undefined

/** 安卓缺 Claude Code 状态栏的 ⏵⏵ 等字形，用内置的小字体补齐；只注册一次。 */
function loadTerminalSymbols(): Promise<boolean> {
  symbolsFont ??= (async () => {
    if (typeof FontFace === 'undefined' || !document.fonts) return false
    // 安卓应用和网关页面的 CSP 只放行同源字体，data: 地址会被拦截，须直接传入字节。
    const bytes = Uint8Array.from(atob(TERMINAL_SYMBOLS_WOFF), (char) => char.charCodeAt(0))
    const face = new FontFace(TERMINAL_SYMBOLS_FAMILY, bytes, { unicodeRange: TERMINAL_SYMBOLS_RANGE })
    document.fonts.add(await face.load())
    return true
  })().catch(() => false)
  return symbolsFont
}

export function mountTerminal(
  host: HTMLDivElement,
  desktopId: string,
  project: Project,
  info: TermInfo,
  onStatus: (status: TerminalStatus) => void,
  onScroll: (state: TerminalScrollState) => void,
  onScreenParsed?: () => void,
) {
  const terminal = new Terminal({
    cols: info.cols,
    rows: info.rows,
    // 光标常亮，与 VS Code 终端默认一致：xterm 的闪烁周期固定（WebGL 600ms、DOM 500ms）不可调，
    // 品牌色块状光标在 Claude Code 等 TUI 的输入行上闪得刺眼。
    cursorBlink: false,
    disableStdin: true,
    allowProposedApi: true,
    fontSize: readTerminalFont(),
    // 补字字体只覆盖 U+23F4–23FA，其余字符照常落到等宽字体。
    fontFamily: `"${TERMINAL_SYMBOLS_FAMILY}", ui-monospace, Consolas, monospace`,
    scrollback: 2500,
    minimumContrastRatio: 4.5,
    theme: terminalTheme(host),
    linkHandler: {
      activate: (event, uri) => {
        if (!/^https?:\/\//i.test(uri)) return
        event.preventDefault()
        window.open(uri, '_blank', 'noopener,noreferrer')
      },
    },
  })
  const fit = new FitAddon()
  const search = new SearchAddon()
  terminal.loadAddon(fit)
  terminal.loadAddon(search)
  terminal.loadAddon(new Unicode11Addon())
  terminal.unicode.activeVersion = '11'
  terminal.open(host)
  // 字体异步载入；之前已画进字形图集的方框要清掉重画。
  void loadTerminalSymbols().then((loaded) => {
    if (!loaded || disposed) return
    terminal.clearTextureAtlas()
    terminal.refresh(0, terminal.rows - 1)
  })
  // WebGL 在 open 之后加载；单元格尺寸随渲染器变化，切换后重新适配行列数。
  const webgl = createTerminalWebgl(terminal, { onRendererChange: () => scheduleFit() })
  webgl.setMode(useMobilePreferences.getState().terminalGpu)
  // 设置页改动对已打开的终端立即生效。
  const unsubscribeGpu = useMobilePreferences.subscribe((state, previous) => {
    if (state.terminalGpu !== previous.terminalGpu) webgl.setMode(state.terminalGpu)
  })
  const themeObserver = new MutationObserver(() => { terminal.options.theme = terminalTheme(host) })
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })

  const { termId } = info
  let status: TerminalStatus = { attaching: false, writable: false, historyLost: false, exit: info.exit, error: null }
  let online = false
  let disposed = false
  let generation = 0
  let pending: TermOutputChunk[] | null = null
  let overflow = false
  let lastSeq = 0
  let dimensions = { cols: info.cols, rows: info.rows }
  let pendingDimensions: typeof dimensions | undefined
  let drawingSnapshot = false
  let screenWrites = 0
  /** 接回时回放的历史里可能有旧的 OSC 52，回放解析完之前不写剪贴板 */
  let replaying = false
  let interactive = true
  // OSC 52：CLI 请求写剪贴板；xterm 默认不处理，查询不应答。
  terminal.parser.registerOscHandler(52, (body) => {
    const text = replaying ? null : parseOsc52(body)
    if (text) void copyText(text).catch(() => update({ error: t('复制失败') }))
    return true
  })
  let inputQueue: Promise<unknown> = Promise.resolve()
  let fitTimer: ReturnType<typeof setTimeout> | undefined

  const update = (patch: Partial<TerminalStatus>) => {
    if (disposed) return
    const writableChanged = patch.writable !== undefined && patch.writable !== status.writable
    status = { ...status, ...patch }
    terminal.options.disableStdin = !status.writable
    onStatus(status)
    if (writableChanged) updateScroll()
  }
  const rpc = <T,>(method: 'attach' | 'write' | 'resize' | 'detach', params: Record<string, unknown> = {}) =>
    projectRpc<T>(project, `mobile.term.${method}`, { termId, ...params }, desktopId)
  const hasCurrentGeneration = (id: number) => !disposed && online && id === generation

  const applyDimensions = (size: { cols: number; rows: number }) => {
    if (size.cols !== terminal.cols || size.rows !== terminal.rows) terminal.resize(size.cols, size.rows)
  }
  const proposeSize = () => {
    const next = fit.proposeDimensions()
    // 聊天盖住终端时，键盘弹出会把终端压得很矮，CLI 画不全输入框，聊天便无法核对。
    return next && !interactive ? { ...next, rows: Math.max(next.rows, TERMINAL_CHAT_MIN_ROWS) } : next
  }
  const scheduleFit = () => {
    clearTimeout(fitTimer)
    if (!status.writable || !info.supportsResize) return
    fitTimer = setTimeout(() => {
      const next = proposeSize()
      if (!next || next.cols < 1 || next.rows < 1 || (next.cols === dimensions.cols && next.rows === dimensions.rows)) return
      const current = generation
      void rpc<{ cols: number; rows: number }>('resize', { cols: next.cols, rows: next.rows }).then((result) => {
        if (!hasCurrentGeneration(current)) return
        dimensions = { cols: result.cols, rows: result.rows }
        applyDimensions(dimensions)
      }).catch((error: unknown) => {
        if (hasCurrentGeneration(current)) update({ error: friendlyError(error, t('调整终端尺寸失败')) })
      })
    }, 100)
  }
  /**
   * 历史输出被截断后屏幕只剩零散的差量绘制，Claude Code 等 TUI 不会自行补画；
   * 缩窄一列再还原，让前台程序收到窗口变化后整屏重绘。与桌面端同一做法。
   */
  const repaint = (current: number) => {
    const { cols, rows } = dimensions
    const apply = (nextCols: number) => rpc<{ cols: number; rows: number }>('resize', { cols: nextCols, rows }).then((result) => {
      if (!hasCurrentGeneration(current)) return false
      dimensions = { cols: result.cols, rows: result.rows }
      applyDimensions(dimensions)
      return true
    })
    if (cols < 2) return scheduleFit()
    void apply(cols - 1)
      .then((ok) => ok && new Promise<boolean>((resolve) => setTimeout(() => resolve(true), REPAINT_NUDGE_MS)))
      .then((ok) => (ok && hasCurrentGeneration(current) ? apply(cols) : false))
      .then((ok) => { if (ok) scheduleFit() })
      .catch((error: unknown) => {
        if (hasCurrentGeneration(current)) update({ error: friendlyError(error, t('调整终端尺寸失败')) })
      })
  }
  const writeScreen = (data: string, done?: () => void) => {
    const decoded = decodeTerminalOutput(data)
    screenWrites++
    try {
      terminal.write(decoded, () => {
        screenWrites--
        done?.()
        if (!disposed && !replaying && !screenWrites) onScreenParsed?.()
      })
    } catch (error) {
      screenWrites--
      throw error
    }
  }
  const output = (chunk: TermOutputChunk) => {
    writeScreen(chunk.data)
    lastSeq = chunk.seq
  }
  const write = (bytes: Uint8Array, shortcut = false): Promise<boolean> => {
    if (!status.writable || !bytes.length) return Promise.resolve(false)
    if (bytes.length > MAX_INPUT) {
      update({ error: t('单次终端输入最多 128 KiB。') })
      return Promise.resolve(false)
    }
    const current = generation
    const transfer = inputQueue.then(async () => {
      if (!hasCurrentGeneration(current) || !status.writable) return false
      const result = await rpc<{ acceptedBytes: number }>('write', { data: encodeTerminalInput(bytes), shortcut })
      if (result.acceptedBytes !== bytes.length) throw new Error(t('目标只接收了部分输入'))
      return hasCurrentGeneration(current)
    }).catch((error: unknown) => {
      if (hasCurrentGeneration(current)) update({ error: friendlyError(error, t('无法发送终端输入')) })
      return false
    })
    inputQueue = transfer
    return transfer
  }
  const keySender = createTerminalKeySender({
    write: (text) => write(encoder.encode(text), true),
    canWrite: () => !disposed && online && interactive && status.writable,
    enterDelayMs: TERMINAL_KEY_ENTER_DELAY_MS,
  })

  function attach() {
    if (!online || disposed || status.attaching) return
    keySender.cancel()
    const current = ++generation
    const sinceSeq = lastSeq
    pending = []
    pendingDimensions = undefined
    drawingSnapshot = false
    overflow = false
    update({ attaching: true, writable: false, error: null })
    void rpc<TermAttachResult>('attach', { sinceSeq }).then((result) => {
      if (!hasCurrentGeneration(current)) return
      const replay = planMobileTerminalReplay(sinceSeq, result, pending ?? [])
      pending = null
      lastSeq = replay.baseSeq
      if (replay.reset) terminal.reset()
      dimensions = pendingDimensions ?? { cols: result.cols, rows: result.rows }
      replaying = Boolean(replay.snapshot || replay.chunks.length)
      if (replay.snapshot) {
        drawingSnapshot = true
        applyDimensions(replay.snapshot)
        writeScreen(replay.snapshot.data, () => {
          if (hasCurrentGeneration(current)) {
            drawingSnapshot = false
            applyDimensions(dimensions)
          }
        })
      } else {
        applyDimensions(dimensions)
      }
      if (replay.chunks.length) {
        for (const chunk of replay.chunks) output(chunk)
      }
      // 快照和历史输出都经 xterm 的异步解析队列，最后一个回调前不可据屏幕判断输入状态。
      if (replaying) terminal.write('', () => {
        if (!hasCurrentGeneration(current)) return
        replaying = false
        if (!screenWrites) onScreenParsed?.()
      })
      const missing = overflow || replay.gap
      const exit = status.exit ?? result.exit
      update({
        attaching: false, exit, writable: result.alive && !exit && !missing,
        historyLost: status.historyLost || replay.historyLost,
        error: missing ? t('终端输出出现缺口，请重试接回。') : status.error,
      })
      if (replay.historyLost && status.writable && info.supportsResize) repaint(current)
      else scheduleFit()
    }).catch((error: unknown) => {
      if (!hasCurrentGeneration(current)) return
      pending = null
      update({ attaching: false, writable: false, error: friendlyError(error, t('无法接回终端')) })
    })
  }

  const unsubscribe = subscribeTerminalEvents(desktopId, (event) => {
    if (!online || event.targetId !== project.targetId || event.projectId !== project.id
      || !event.payload || typeof event.payload !== 'object') return
    const payload = event.payload as Record<string, unknown>
    if (payload.termId !== termId) return
    if (event.name === 'term.data') {
      const { data, seq } = payload
      if (typeof data !== 'string' || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= lastSeq) return
      const chunk = { data, seq }
      if (pending) {
        if (pending.length < MAX_PENDING) pending.push(chunk)
        else overflow = true
      } else if (chunk.seq === lastSeq + 1) {
        try {
          output(chunk)
        } catch {
          update({ error: t('终端输出无法读取，请重试接回。'), writable: false })
        }
      } else {
        attach()
      }
    } else if (event.name === 'term.exit') {
      update({
        exit: {
          code: typeof payload.code === 'number' ? payload.code : null,
          signal: typeof payload.signal === 'string' ? payload.signal : null,
          ...(payload.reason === 'hibernated' ? { reason: 'hibernated' as const } : {}),
        },
        writable: false,
      })
    } else if (event.name === 'term.resized' && typeof payload.cols === 'number' && typeof payload.rows === 'number') {
      dimensions = { cols: payload.cols, rows: payload.rows }
      if (pending) pendingDimensions = dimensions
      else if (!drawingSnapshot) applyDimensions(dimensions)
    } else if (event.name === 'term.error' && typeof payload.message === 'string') {
      update({ error: payload.message })
    }
  })
  const screen = host.querySelector<HTMLElement>('.xterm-screen')
  const getProgramMode = () => programScrollMode(terminal, status.writable)
  const jumpKeys = (mode: ProgramScrollMode | null) =>
    programJumpKeys(info.agent?.kind, mode, terminal.buffer.active.type === 'alternate')
  const jump = (edge: 'top' | 'bottom') => {
    if (!interactive || disposed) return
    // 弹出菜单期间程序可能切换屏幕，点击时再判断一次，避免给普通 Shell 发送组合键。
    const mode = getProgramMode()
    if (!mode) {
      if (edge === 'top') terminal.scrollToTop()
      else terminal.scrollToBottom()
      return
    }
    const keys = jumpKeys(mode)
    if (keys) void write(encoder.encode(keys[edge]))
  }
  let wheelBytes: number[] | null = null
  let scrollInFlight = false
  const sendInput = (bytes: Uint8Array) => {
    if (wheelBytes) wheelBytes.push(...bytes)
    else void write(bytes)
  }
  const keyboard = terminal.onData((text) => sendInput(encoder.encode(text)))
  const binary = terminal.onBinary((text) => sendInput(Uint8Array.from(text, (character) => character.charCodeAt(0))))

  const sendProgramScroll = (mode: ProgramScrollMode, lines: number, point?: { x: number; y: number }, continuous = true) => {
    if (!lines || disposed || mode !== getProgramMode() || (continuous && scrollInFlight)) return
    let bytes: Uint8Array
    if (mode === 'page') {
      bytes = encoder.encode(lines < 0 ? '\x1b[5~' : '\x1b[6~')
    } else {
      if (!screen) return
      const rect = screen.getBoundingClientRect()
      if (!rect.width || !rect.height) return
      // 合并同一批滚轮上报，连续手势只保留一个在途请求，松手后不会继续补发积压的滚动。
      wheelBytes = []
      try {
        dispatchTerminalWheel(screen, lines, point?.x ?? rect.left + rect.width * 0.4, point?.y ?? rect.top + rect.height * 0.4)
        bytes = Uint8Array.from(wheelBytes)
      } finally {
        wheelBytes = null
      }
    }
    if (!bytes.length) return
    if (!continuous) {
      void write(bytes)
      return
    }
    scrollInFlight = true
    void write(bytes).finally(() => { scrollInFlight = false })
  }
  /*
   * 滚动交互取自旧版 Android 终端：右侧可拖动的粗滑块 + 一键到顶 / 到底。
   * 本地历史控件只在翻看历史或刚滑动时显示。程序接管滚动时，改用右侧胶囊。
   */
  const scrollbar = attachTerminalScrollbar(host.parentElement ?? host, {
    metrics: () => {
      const buffer = terminal.buffer.active
      if (getProgramMode() || buffer.type !== 'normal' || !buffer.baseY) return null
      return { total: buffer.baseY + terminal.rows, visible: terminal.rows, offset: buffer.viewportY }
    },
    scrollTo: (line) => terminal.scrollToLine(line),
    onDragEnd: () => reveal(),
  })
  let revealed = false
  let revealTimer: ReturnType<typeof setTimeout> | undefined
  let lastScroll = ''
  const updateScroll = () => {
    const buffer = terminal.buffer.active
    const program = getProgramMode()
    const hasHistory = !program && buffer.type === 'normal' && buffer.baseY > 0
    const state = {
      reading: hasHistory && buffer.viewportY < buffer.baseY,
      revealed: hasHistory && (revealed || scrollbar.dragging()),
      atTop: buffer.viewportY === 0,
      program,
      canJump: hasHistory || !!jumpKeys(program),
    }
    scrollbar.update(state.reading || state.revealed)
    // 输出刷新时 onWriteParsed 很频繁，状态没变就不触发 React 更新。
    const key = `${state.reading}${state.revealed}${state.atTop}${program}${state.canJump}`
    if (key === lastScroll) return
    lastScroll = key
    onScroll(state)
  }
  const reveal = () => {
    if (disposed) return
    revealed = true
    clearTimeout(revealTimer)
    revealTimer = setTimeout(() => { revealed = false; if (!disposed) updateScroll() }, SCROLL_REVEAL_MS)
    updateScroll()
  }
  const touchScroll = screen && attachTerminalTouchScroll(
    screen,
    () => getProgramMode() ?? (terminal.buffer.active.baseY > 0 ? 'local' : null),
    (mode, lines, x, y) => {
      if (mode === 'local') {
        reveal()
        terminal.scrollLines(lines)
      } else sendProgramScroll(mode, lines, { x, y })
    },
    () => terminal.rows,
  )
  host.addEventListener('wheel', reveal, { passive: true })
  const scroll = terminal.onScroll(updateScroll)
  const resized = terminal.onResize(updateScroll)
  const parsed = terminal.onWriteParsed(updateScroll)
  const observer = new ResizeObserver(() => {
    scheduleFit()
    updateScroll()
  })
  observer.observe(host)

  const api: TerminalControls = {
    focus: () => { if (interactive) terminal.focus() },
    setInteractive: (next) => {
      if (interactive !== next) {
        interactive = next
        if (!interactive) keySender.cancel()
        scheduleFit()
      }
      // 保留 onData（终端仍需应答 CLI 的协议查询），只隔离原视图的人机输入。
      const focused = document.activeElement
      if (!next && focused instanceof HTMLElement && host.contains(focused)) focused.blur()
    },
    selectedText: () => terminal.getSelection() || window.getSelection()?.toString() || '',
    paste: async () => {
      if (!status.writable || !interactive) return
      const text = await getGateway().readClipboard()
      if (!disposed && interactive && status.writable) terminal.paste(text)
    },
    search: (query, backwards = false) => {
      if (!query) { search.clearDecorations(); return true }
      return backwards ? search.findPrevious(query) : search.findNext(query)
    },
    readText: () => {
      const buffer = terminal.buffer.active
      const start = Math.max(0, buffer.length - 600)
      const lines: string[] = []
      for (let index = start; index < buffer.length; index++) lines.push(buffer.getLine(index)?.translateToString(true) ?? '')
      return lines.join('\n').trimEnd()
    },
    screenSeq: () => lastSeq,
    readScreen: () => {
      if (disposed || !online || !status.writable || replaying || screenWrites) return null
      return terminalChatScreen(terminal.buffer.active, terminal.rows)
    },
    repaint: () => {
      if (!disposed && online && status.writable && info.supportsResize && !replaying) repaint(generation)
    },
    write: (text) => write(encoder.encode(text)),
    sendShortcut: keySender.send,
    sendKey: (value) => {
      if (!interactive) return
      // 全屏程序可切到应用光标模式，快捷键与实体键盘发送相同序列。
      const data = terminal.modes.applicationCursorKeysMode && /^\x1b\[[A-DFH]$/.test(value)
        ? `\x1bO${value.at(-1)}` : value
      void write(encoder.encode(data))
    },
    setFont: (size) => {
      terminal.options.fontSize = size
      scheduleFit()
    },
    scrollToBottom: () => jump('bottom'),
    scrollToTop: () => jump('top'),
    scrollProgram: (lines) => sendProgramScroll('wheel', lines),
    pageProgram: (direction) => {
      const mode = getProgramMode()
      if (mode) sendProgramScroll(mode, direction * Math.max(3, Math.round(terminal.rows / 3)), undefined, false)
    },
    attach,
    online: (connected) => {
      if (online === connected) return
      online = connected
      if (connected) attach()
      else {
        keySender.cancel()
        ++generation
        pending = null
        update({ attaching: false, writable: false })
      }
    },
  }
  const dispose = () => {
    disposed = true
    keySender.cancel()
    ++generation
    unsubscribe()
    observer.disconnect()
    themeObserver.disconnect()
    clearTimeout(fitTimer)
    keyboard.dispose()
    binary.dispose()
    scroll.dispose()
    resized.dispose()
    parsed.dispose()
    clearTimeout(revealTimer)
    touchScroll?.()
    host.removeEventListener('wheel', reveal)
    scrollbar.dispose()
    unsubscribeGpu()
    webgl.dispose()
    terminal.dispose()
    void rpc('detach').catch(() => undefined)
  }
  return { api, dispose }
}
