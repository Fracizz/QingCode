import { TERMINAL_CHAT_MIN_ROWS, type FileLocation } from '@qn/codex-client'
import { FitAddon } from '@xterm/addon-fit'
import type { TermAttachResult, TermInfo } from '@qn/protocol'
import type { ILinkProvider } from '@xterm/xterm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mountTerminalSession, type TerminalStatus } from './terminalSession'

type LinkHandler = {
  allowNonHttpProtocols?: boolean
  activate: (event: MouseEvent, uri: string) => void
  hover?: (event: MouseEvent, uri: string) => void
  leave?: (event: MouseEvent, uri: string) => void
}

const mocked = vi.hoisted(() => {
  class FakeTerminal {
    cols = 80
    rows = 24
    options = { disableStdin: true, fontSize: 13, fontFamily: 'monospace' }
    unicode = { activeVersion: '' }
    _core = { _inputHandler: { _parser: { currentState: 1 }, _utf8Decoder: { interim: new Uint8Array(3) } } }
    output: string[] = []
    onInput = (_data: string) => {}
    onKey = (_event: KeyboardEvent) => true
    linkProvider?: ILinkProvider
    linkHandler?: LinkHandler
    hasSelection = vi.fn(() => false)
    oscHandlers = new Map<number, (data: string) => boolean>()
    parser = {
      registerOscHandler: (ident: number, handler: (data: string) => boolean) => {
        this.oscHandlers.set(ident, handler)
        return { dispose() {} }
      },
    }
    paste = vi.fn()
    clear = vi.fn()
    buffer = {
      active: {
        type: 'normal',
        baseY: 0,
        viewportY: 0,
        getLine: vi.fn<(row: number) => { translateToString(trim: boolean): string } | undefined>(),
      },
    }
    modes = { mouseTrackingMode: 'none', sendFocusMode: false, bracketedPasteMode: false }
    onTitle = (_title: string) => {}
    onTitleChange(listener: (title: string) => void) {
      this.onTitle = listener
    }
    clearSelection() {}
    loadAddon() {}
    open() {}
    dispose() {}
    focus() {}
    onBinary() {}
    onSelectionChange() {}
    registerLinkProvider(provider: ILinkProvider) {
      this.linkProvider = provider
    }
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) {
      this.onKey = handler
    }
    onData(listener: (data: string) => void) {
      this.onInput = listener
    }
    write(data: string | Uint8Array, callback?: () => void) {
      if (data.length) this.output.push(typeof data === 'string' ? data : new TextDecoder().decode(data))
      callback?.()
    }
    reset() {
      this.output = []
    }
    resize(cols: number, rows: number) {
      this.cols = cols
      this.rows = rows
    }
  }

  const state = { current: null as FakeTerminal | null }
  return {
    Terminal: class extends FakeTerminal {
      constructor(options: { linkHandler?: LinkHandler }) {
        super()
        this.linkHandler = options.linkHandler
        state.current = this
      }
    },
    state,
    request: vi.fn<(targetId: string, method: string, params: unknown) => Promise<unknown>>(),
    events: new Map<string, (targetId: string, payload: unknown) => void>(),
  }
})

vi.mock('@xterm/xterm', () => ({ Terminal: mocked.Terminal }))
vi.mock('../../../../../../../vendor/xterm-addon-serialize/serialize.mjs', () => ({
  SerializeAddon: class { serialize() { return 'screen' } },
}))
vi.mock('./terminalOutput', async (importOriginal) => ({
  ...await importOriginal<typeof import('./terminalOutput')>(),
  terminalFileLinks: (_terminal: unknown, _row: number, cwd: string, activate: (event: MouseEvent, location: FileLocation) => void) => [{
    activate: (event: MouseEvent) => activate(event, { path: `${cwd}/src/api.ts`, line: 42, column: 7 }),
  }],
}))
vi.mock('../workspace/serverCall', () => ({
  serverCall: mocked.request,
  onServerEvt: (name: string, listener: (targetId: string, payload: unknown) => void) => {
    mocked.events.set(name, listener)
    return () => mocked.events.delete(name)
  },
}))

const info: TermInfo = {
  termId: 'pty-1', cwd: '/work', shell: '/bin/sh', args: [],
  pid: 1, backend: 'python', supportsResize: true, alive: true, lastSeq: 0,
  cols: 80, rows: 24, startedAt: 1,
}

function replay(lastSeq: number, entries: Array<[number, string]>): TermAttachResult {
  return {
    ...info, mode: 'replay', truncated: false, lastSeq,
    chunks: entries.map(([seq, data]) => ({ seq, data: btoa(data) })),
  }
}

const emitData = (seq: number, data: string, targetId = 'host') =>
  mocked.events.get('term.data')?.(targetId, { termId: info.termId, seq, data: btoa(data) })

function pasteKey(modifiers: Partial<KeyboardEvent>): KeyboardEvent {
  return { type: 'keydown', key: 'v', preventDefault: vi.fn(), ...modifiers } as unknown as KeyboardEvent
}

describe('桌面终端连接', () => {
  beforeEach(() => {
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '#151515' }))
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    })
    mocked.request.mockReset().mockResolvedValue({})
  })

  afterEach(() => {
    mocked.events.clear()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('聊天只读取完成回放后的实时屏幕，覆盖终端时继续解析 PTY 输出', async () => {
    mocked.request.mockResolvedValueOnce(replay(1, [[1, 'prompt']]))
    const session = mountTerminalSession({} as HTMLElement, 'host', info, () => {}, () => {})
    session.setVisible(true, false)
    session.setInteractive(false)
    const terminal = mocked.state.current!
    const { active } = terminal.buffer
    active.baseY = 41
    active.viewportY = 10
    const translateToString = vi.fn(() => '实时提示')
    active.getLine.mockImplementation((row) => row === 41 ? { translateToString } : undefined)
    const parsed: Array<() => void> = []
    const originalWrite = terminal.write.bind(terminal)
    vi.spyOn(terminal, 'write').mockImplementation((data, callback) => {
      originalWrite(data)
      if (callback) parsed.push(callback)
    })

    session.setReady(true)
    await Promise.resolve()
    expect(session.chatScreen()).toBeNull()
    for (const callback of parsed.splice(0)) callback()
    expect(session.chatScreen()).toEqual(['实时提示', ...Array<string>(23).fill('')])
    expect(active.getLine).toHaveBeenNthCalledWith(1, 41)
    expect(translateToString).toHaveBeenCalledExactlyOnceWith(true)
    expect(terminal.onKey(pasteKey({ ctrlKey: true }))).toBe(false)
    expect(session.fillText('不可输入')).toBe(false)

    emitData(2, 'live')
    expect(terminal.output).toEqual(['prompt', 'live'])
    expect(session.chatScreen()).toBeNull()
    for (const callback of parsed.splice(0)) callback()
    expect(session.chatScreen()?.[0]).toBe('实时提示')
    session.setReady(false)
    expect(session.chatScreen()).toBeNull()
    session.dispose()
  })

  it('按修饰键后在终端所属目标验证文件，切走则忽略尚未返回的结果', async () => {
    vi.stubGlobal('window', { qn: { platform: 'win32' } })
    const onStatus = vi.fn()
    const open = vi.fn<(location: FileLocation) => void>()
    const session = mountTerminalSession({} as HTMLElement, 'ssh', info, onStatus, () => {}, undefined, open)
    session.setVisible(true)
    const terminal = mocked.state.current!
    const click = (ctrlKey: boolean) => terminal.linkProvider?.provideLinks(1, (links) => {
      links?.[0]?.activate({ button: 0, ctrlKey, preventDefault: vi.fn() } as unknown as MouseEvent, '')
    })

    click(false)
    expect(mocked.request).not.toHaveBeenCalled()
    terminal.hasSelection.mockReturnValueOnce(true)
    click(true)
    expect(mocked.request).not.toHaveBeenCalled()

    mocked.request.mockRejectedValueOnce(new Error('文件不存在'))
    click(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ error: '文件不存在' }))
    expect(open).not.toHaveBeenCalled()

    mocked.request.mockResolvedValueOnce({ kind: 'file' })
    click(true)
    expect(mocked.request).toHaveBeenLastCalledWith('ssh', 'fs.stat', { path: '/work/src/api.ts' })
    await Promise.resolve()
    expect(open).toHaveBeenCalledExactlyOnceWith({ path: '/work/src/api.ts', line: 42, column: 7 })

    mocked.request.mockResolvedValueOnce({ kind: 'file' })
    click(true)
    session.setVisible(false)
    await Promise.resolve()
    expect(open).toHaveBeenCalledOnce()
    session.dispose()
  })

  it('OSC 8 file: 超链接按修饰键打开到文件面板，网址仍交给浏览器', async () => {
    const windowOpen = vi.fn()
    vi.stubGlobal('window', { qn: { platform: 'win32' }, open: windowOpen })
    const open = vi.fn<(location: FileLocation) => void>()
    const session = mountTerminalSession({} as HTMLElement, 'ssh', info, () => {}, () => {}, undefined, open)
    session.setVisible(true)
    const terminal = mocked.state.current!
    const activate = (uri: string, ctrlKey: boolean) =>
      terminal.linkHandler?.activate({ button: 0, ctrlKey, preventDefault: vi.fn() } as unknown as MouseEvent, uri)

    activate('file:///tmp/claude/images/1.png', false)
    expect(mocked.request).not.toHaveBeenCalled()

    mocked.request.mockResolvedValueOnce({ kind: 'file' })
    activate('file:///tmp/claude/images/1.png', true)
    expect(mocked.request).toHaveBeenLastCalledWith('ssh', 'fs.stat', { path: '/tmp/claude/images/1.png' })
    await Promise.resolve()
    expect(open).toHaveBeenCalledExactlyOnceWith({ path: '/tmp/claude/images/1.png' })

    activate('https://example.com', false)
    expect(windowOpen).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer')
    session.dispose()
  })

  it('单击文件链接固定弹出卡片，Shift+Ctrl+单击交给默认程序，均不在面板打开', () => {
    vi.stubGlobal('window', { qn: { platform: 'win32' }, open: vi.fn() })
    const open = vi.fn<(location: FileLocation) => void>()
    const onFileLinkHover = vi.fn()
    const onFileLinkSystemOpen = vi.fn()
    const session = mountTerminalSession({} as HTMLElement, 'ssh', info, () => {}, () => {}, undefined, open,
      { onFileLinkHover, onFileLinkSystemOpen })
    session.setVisible(true)
    const terminal = mocked.state.current!
    const activate = (init: Partial<MouseEvent>) => terminal.linkHandler?.activate(
      { button: 0, clientX: 30, clientY: 40, preventDefault: vi.fn(), ...init } as unknown as MouseEvent,
      'file:///tmp/claude/preview.html')
    const location = { path: '/tmp/claude/preview.html' }

    activate({})
    expect(onFileLinkHover).toHaveBeenLastCalledWith({ location, x: 30, y: 40, pinned: true })
    activate({ ctrlKey: true, shiftKey: true })
    expect(onFileLinkSystemOpen).toHaveBeenCalledExactlyOnceWith(location)
    // Alt+单击、中键和有选区时都不处理。
    onFileLinkHover.mockClear()
    activate({ altKey: true })
    activate({ button: 1 })
    terminal.hasSelection.mockReturnValueOnce(true)
    activate({})
    expect(onFileLinkHover).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    expect(mocked.request).not.toHaveBeenCalled()
    session.dispose()
  })

  it('OSC 8 放开非 http 协议，悬停文件链接时通知界面，卡片打开不需要修饰键', async () => {
    vi.stubGlobal('window', { qn: { platform: 'win32' }, open: vi.fn() })
    const open = vi.fn<(location: FileLocation) => void>()
    const onFileLinkHover = vi.fn()
    const session = mountTerminalSession({} as HTMLElement, 'ssh', info, () => {}, () => {}, undefined, open, { onFileLinkHover })
    session.setVisible(true)
    const terminal = mocked.state.current!
    // xterm 默认丢弃 file: 等非 http(s) 链接，`[Image #1]` 因此无法点击。
    expect(terminal.linkHandler?.allowNonHttpProtocols).toBe(true)
    const event = { clientX: 30, clientY: 40 } as MouseEvent

    terminal.linkHandler?.hover?.(event, 'https://example.com')
    expect(onFileLinkHover).not.toHaveBeenCalled()
    terminal.linkHandler?.hover?.(event, 'file:///tmp/claude/images/1.png')
    expect(onFileLinkHover).toHaveBeenLastCalledWith({ location: { path: '/tmp/claude/images/1.png' }, x: 30, y: 40 })
    terminal.linkHandler?.leave?.(event, 'file:///tmp/claude/images/1.png')
    expect(onFileLinkHover).toHaveBeenLastCalledWith(null)

    mocked.request.mockResolvedValueOnce({ kind: 'file' })
    session.openFileLocation({ path: '/tmp/claude/images/1.png' })
    await Promise.resolve()
    expect(open).toHaveBeenCalledExactlyOnceWith({ path: '/tmp/claude/images/1.png' })
    session.dispose()
  })

  it('OSC 52 写剪贴板：接回完成后才写入，查询不应答', async () => {
    const writeText = vi.fn(async (_text: string) => {})
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    let completeAttach: ((result: TermAttachResult) => void) | undefined
    mocked.request.mockImplementationOnce(() => new Promise((resolve) => { completeAttach = resolve }))
    const session = mountTerminalSession({} as HTMLElement, 'host', info, () => {}, () => {})
    session.setReady(true)
    const osc52 = mocked.state.current!.oscHandlers.get(52)!
    // 接回期间的回放不写入
    expect(osc52(`c;${btoa('old')}`)).toBe(true)
    completeAttach?.(replay(1, [[1, 'prompt']]))
    await Promise.resolve()
    await Promise.resolve()
    osc52('c;?')
    osc52(`c;${btoa(String.fromCharCode(...new TextEncoder().encode('复制 all')))}`)
    expect(writeText.mock.calls).toEqual([['复制 all']])
  })

  it('TUI 自绘选区：拖选后的 OSC 52 当作选区，点击或按键后作废，命令触发的写入不算', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn(async () => {}) } })
    vi.stubGlobal('window', { qn: { platform: 'win32' } })
    mocked.request.mockResolvedValueOnce(replay(1, [[1, 'prompt']]))
    const listeners = new Map<string, (event: MouseEvent) => void>()
    const host = { addEventListener: (name: string, listener: (event: MouseEvent) => void) => listeners.set(name, listener), removeEventListener() {} }
    const onSelection = vi.fn()
    const session = mountTerminalSession(host as unknown as HTMLElement, 'host', info, () => {}, () => {}, onSelection)
    session.setReady(true)
    await Promise.resolve()
    await Promise.resolve()
    const terminal = mocked.state.current! as unknown as { getSelection: () => string, oscHandlers: Map<number, (data: string) => boolean>, onKey: (event: KeyboardEvent) => boolean }
    terminal.getSelection = () => ''
    const osc52 = terminal.oscHandlers.get(52)!

    // 未经鼠标拖选（如 /copy）不算选区
    osc52(`c;${btoa('reply')}`)
    expect(session.selection()).toBe('')

    listeners.get('mousedown')!({ button: 0 } as MouseEvent)
    listeners.get('mouseup')!({ button: 0 } as MouseEvent)
    osc52(`c;${btoa('picked')}`)
    expect(session.selection()).toBe('picked')
    expect(onSelection).toHaveBeenLastCalledWith(true)

    // 右键不清除；左键点击清除
    listeners.get('mousedown')!({ button: 2 } as MouseEvent)
    expect(session.selection()).toBe('picked')
    listeners.get('mousedown')!({ button: 0 } as MouseEvent)
    expect(session.selection()).toBe('')
    expect(onSelection).toHaveBeenLastCalledWith(false)

    listeners.get('mouseup')!({ button: 0 } as MouseEvent)
    osc52(`c;${btoa('again')}`)
    terminal.onKey({ type: 'keydown', key: 'a', preventDefault: vi.fn() } as unknown as KeyboardEvent)
    expect(session.selection()).toBe('')
    session.dispose()
  })

  it('断线时保留屏幕并停用输入，接回后合并回放和实时输出', async () => {
    let completeAttach: ((result: TermAttachResult) => void) | undefined
    mocked.request.mockResolvedValueOnce(replay(1, [[1, 'prompt']]))
      .mockImplementationOnce(() => new Promise((resolve) => { completeAttach = resolve }))
    let status: TerminalStatus | undefined
    const session = mountTerminalSession({} as HTMLElement, 'host', info, (value) => { status = value }, () => {})
    session.setReady(true)
    await Promise.resolve()
    const terminal = mocked.state.current!
    expect(terminal.output).toEqual(['prompt'])
    expect(status?.writable).toBe(true)
    session.setFont(18, 'JetBrains Mono')
    expect(terminal.options.fontSize).toBe(18)
    expect(terminal.options.fontFamily).toBe('"JetBrains Mono", "Cascadia Mono", Consolas, "Courier New", monospace')
    expect(terminal.output).toEqual(['prompt'])

    emitData(2, 'other host', 'other')
    emitData(2, 'live')
    session.setReady(false)
    terminal.onInput('ignored')
    expect(terminal.output).toEqual(['prompt', 'live'])
    expect(status?.writable).toBe(false)

    session.setReady(true)
    expect(mocked.request.mock.calls).toEqual([
      ['host', 'term.attach', { termId: info.termId, sinceSeq: 0 }],
      ['host', 'term.attach', { termId: info.termId, sinceSeq: 2 }],
    ])
    emitData(3, 'duplicate')
    emitData(4, 'later')
    completeAttach?.(replay(3, [[3, 'replayed']]))
    await Promise.resolve()
    expect(terminal.output).toEqual(['prompt', 'live', 'replayed', 'later'])
    session.setFont(14, '')
    expect(terminal.options.fontFamily).toBe('"Cascadia Mono", Consolas, "Courier New", monospace')

    terminal.onInput('中')
    expect(mocked.request).toHaveBeenLastCalledWith(
      'host', 'term.write', { termId: info.termId, data: '5Lit', shortcut: false },
    )
    session.dispose()
    expect(mocked.request).toHaveBeenLastCalledWith('host', 'term.detach', { termId: info.termId })
  })

  it('回放截断时清屏并显示缺失状态，提前到达的退出事件优先于接回结果', async () => {
    let completeAttach: ((result: TermAttachResult) => void) | undefined
    mocked.request.mockResolvedValueOnce(replay(1, [[1, 'old']]))
      .mockImplementationOnce(() => new Promise((resolve) => { completeAttach = resolve }))
    let status: TerminalStatus | undefined
    const session = mountTerminalSession({} as HTMLElement, 'host', info, (value) => { status = value }, () => {})
    session.setReady(true)
    await Promise.resolve()
    session.setReady(false)
    session.setReady(true)
    mocked.events.get('term.exit')?.('host', { termId: info.termId, code: 7, signal: null })
    completeAttach?.({ ...replay(5, [[5, 'retained']]), mode: 'resync', truncated: true })
    await Promise.resolve()
    expect(mocked.state.current?.output).toEqual(['retained'])
    expect(status).toMatchObject({ historyLost: true, writable: false, exit: { code: 7, signal: null } })
    session.dispose()
  })

  it('历史截断后让仍在运行的程序整屏重绘，并继续上传快照', async () => {
    vi.useFakeTimers()
    mocked.request.mockImplementation(async (_target, method, params) => {
      if (method === 'term.attach') return { ...replay(5, [[5, 'retained']]), mode: 'resync', truncated: true }
      if (method === 'term.resize') return { applied: true, ...(params as { cols: number; rows: number }) }
      return {}
    })
    let status: TerminalStatus | undefined
    const session = mountTerminalSession({} as HTMLElement, 'host', info, (value) => { status = value }, () => {})
    session.setReady(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(status).toMatchObject({ historyLost: true, writable: true })
    const terminal = mocked.state.current!
    terminal._core._inputHandler._parser.currentState = 0
    terminal._core._inputHandler._utf8Decoder.interim[0] = 0
    await vi.advanceTimersByTimeAsync(600)
    const resizes = mocked.request.mock.calls.filter(([, method]) => method === 'term.resize').map(([, , params]) => params)
    expect(resizes).toEqual([
      { termId: info.termId, cols: 79, rows: 24 },
      { termId: info.termId, cols: 80, rows: 24 },
    ])
    expect(terminal.cols).toBe(80)
    expect(mocked.request.mock.calls.some(([, method]) => method === 'term.snapshot')).toBe(true)
    session.dispose()
  })

  it('聊天盖住很矮的终端时保留最少行数，回到终端后按实际高度适配', async () => {
    vi.useFakeTimers()
    const propose = vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockReturnValue({ cols: 80, rows: 6 })
    mocked.request.mockImplementation(async (_target, method, params) => method === 'term.attach' ? replay(0, [])
      : method === 'term.resize' ? { applied: true, ...(params as { cols: number; rows: number }) } : {})
    const session = mountTerminalSession({ clientWidth: 600, clientHeight: 100 } as HTMLElement, 'host', info, () => {}, () => {})
    const rows = () => mocked.request.mock.calls.filter(([, method]) => method === 'term.resize')
      .map(([, , params]) => (params as { rows: number }).rows)
    session.setInteractive(false)
    session.setReady(true)
    session.setVisible(true, false)
    await vi.advanceTimersByTimeAsync(200)
    expect(rows()).toEqual([TERMINAL_CHAT_MIN_ROWS])
    // 读不到输入框时可请求整屏重绘，尺寸不变也会让 CLI 收到窗口变化。
    session.repaint()
    await vi.advanceTimersByTimeAsync(500)
    expect(rows()).toEqual(Array(3).fill(TERMINAL_CHAT_MIN_ROWS))
    session.setInteractive(true)
    await vi.advanceTimersByTimeAsync(200)
    expect(rows().at(-1)).toBe(6)
    session.dispose()
    propose.mockRestore()
  })

  it('只上传已解析的完整屏幕，并使用快照和增量接回终端', async () => {
    vi.useFakeTimers()
    mocked.request.mockResolvedValueOnce(replay(1, [[1, 'partial control sequence']]))
    let status: TerminalStatus | undefined
    const session = mountTerminalSession({} as HTMLElement, 'host', info, (value) => { status = value }, () => {})
    session.setReady(true)
    await vi.advanceTimersByTimeAsync(500)
    expect(mocked.request.mock.calls.some(([, method]) => method === 'term.snapshot')).toBe(false)
    const terminal = mocked.state.current!
    terminal._core._inputHandler._parser.currentState = 0
    terminal._core._inputHandler._utf8Decoder.interim[0] = 0xe4
    emitData(2, 'partial UTF-8')
    await vi.advanceTimersByTimeAsync(500)
    expect(mocked.request.mock.calls.some(([, method]) => method === 'term.snapshot')).toBe(false)

    terminal._core._inputHandler._utf8Decoder.interim[0] = 0
    emitData(3, 'complete output')
    await vi.advanceTimersByTimeAsync(500)
    const snapshot = { seq: 3, data: btoa('screen'), cols: 80, rows: 24 }
    expect(mocked.request).toHaveBeenLastCalledWith('host', 'term.snapshot', { termId: info.termId, ...snapshot })

    session.setReady(false)
    mocked.request.mockResolvedValueOnce({ ...replay(4, [[4, 'after snapshot']]), mode: 'snapshot', truncated: true, snapshot })
    session.setReady(true)
    await Promise.resolve()
    expect(terminal.output).toEqual(['screen', 'after snapshot'])
    expect(status).toMatchObject({ historyLost: false, writable: true })
    session.dispose()
  })

  it.each([
    ['win32', { ctrlKey: true }],
    ['linux', { ctrlKey: true, shiftKey: true }],
    ['darwin', { metaKey: true }],
  ])('%s 的粘贴快捷键与工具栏使用系统剪贴板', async (platform, modifiers) => {
    const readTerminalClipboard = vi.fn().mockResolvedValue('中文\r\n下一行')
    vi.stubGlobal('window', { qn: { platform, readTerminalClipboard } })
    mocked.request.mockResolvedValueOnce(replay(0, []))
    const session = mountTerminalSession({} as HTMLElement, 'host', info, () => {}, () => {})
    session.setVisible(true)
    session.setReady(true)
    await Promise.resolve()
    const terminal = mocked.state.current!

    await session.paste()
    expect(terminal.onKey(pasteKey({ ...modifiers, isComposing: true }))).toBe(true)
    const key = pasteKey(modifiers)
    expect(terminal.onKey(key)).toBe(false)
    expect(key.preventDefault).toHaveBeenCalledOnce()
    await Promise.resolve()

    expect(readTerminalClipboard).toHaveBeenCalledTimes(2)
    expect(terminal.paste.mock.calls).toEqual([['中文\r\n下一行'], ['中文\r\n下一行']])
    session.dispose()
  })

  it('桌面自定义键收到正文回执才发送标记过的回车，菜单拒绝时提示并停止', async () => {
    vi.useFakeTimers()
    mocked.request.mockResolvedValueOnce(replay(0, []))
    const status = vi.fn()
    const session = mountTerminalSession({} as HTMLElement, 'host', info, status, () => {})
    session.setReady(true)
    await Promise.resolve()
    const writes = () => mocked.request.mock.calls.filter(([, method]) => method === 'term.write').map(([, , params]) => params)
    const key = { text: 'hello', enter: true }
    const body = { termId: info.termId, data: btoa(key.text), shortcut: true }
    mocked.request.mockRejectedValueOnce(new Error('请先在终端选择是否恢复已暂停的目标'))
    expect(session.sendKey(key)).toBe(true)
    await vi.advanceTimersByTimeAsync(500)
    expect(writes()).toEqual([body])
    expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ error: '请先在终端选择是否恢复已暂停的目标' }))
    mocked.request.mockResolvedValueOnce({ acceptedBytes: 5 }).mockResolvedValueOnce({ acceptedBytes: 1 })
    expect(session.sendKey(key)).toBe(true)
    await vi.advanceTimersByTimeAsync(250)
    expect(writes()).toEqual([body, body, { termId: info.termId, data: btoa('\r'), shortcut: true }])
    session.dispose()
  })

  it('换行与清屏快捷键：普通 Shell 的 Shift+Enter 保持原样，TUI 与 Agent 终端里换行', async () => {
    vi.stubGlobal('window', { qn: { platform: 'win32' } })
    const press = (terminal: NonNullable<typeof mocked.state.current>, modifiers: Partial<KeyboardEvent>, k = 'Enter') => {
      const event = { type: 'keydown', key: k, preventDefault: vi.fn(), ...modifiers } as unknown as KeyboardEvent
      return terminal.onKey(event)
    }
    const writes = () => mocked.request.mock.calls.filter(([, method]) => method === 'term.write')
      .map(([, , params]) => atob((params as { data: string }).data))

    mocked.request.mockResolvedValueOnce(replay(0, []))
    const onClearOutput = vi.fn()
    const plain = mountTerminalSession({} as HTMLElement, 'host', info, () => {}, () => {}, undefined, undefined, { onClearOutput })
    plain.setReady(true)
    await Promise.resolve()
    const shell = mocked.state.current!
    expect(press(shell, { shiftKey: true })).toBe(true)
    expect(press(shell, { ctrlKey: true })).toBe(false)
    expect(press(shell, { ctrlKey: true, repeat: true })).toBe(false)
    shell.buffer.active.type = 'alternate'
    expect(press(shell, { shiftKey: true })).toBe(false)
    shell.buffer.active.type = 'normal'
    shell.onTitle('✳ Claude Code')
    expect(press(shell, { shiftKey: true })).toBe(false)
    expect(writes()).toEqual(['\n', '\n', '\n'])
    expect(press(shell, { ctrlKey: true, shiftKey: true }, 'K')).toBe(false)
    expect(shell.clear).toHaveBeenCalledOnce()
    expect(onClearOutput).toHaveBeenCalledOnce()
    plain.dispose()

    mocked.request.mockReset().mockResolvedValue({}).mockResolvedValueOnce(replay(0, []))
    const agent = mountTerminalSession({} as HTMLElement, 'host', { ...info, agent: { kind: 'pi' } }, () => {}, () => {})
    agent.setReady(true)
    await Promise.resolve()
    const pi = mocked.state.current!
    expect(press(pi, { shiftKey: true })).toBe(false)
    agent.insertNewline()
    expect(writes()).toEqual(['\x1b[13;2u', '\x1b[13;2u'])
    agent.dispose()
  })

  it('重试粘贴成功撤销剪贴板读取错误，不清除其他终端错误', async () => {
    const readTerminalClipboardPayload = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValue({ kind: 'files', paths: ['/image.png'] })
    vi.stubGlobal('window', { qn: { readTerminalClipboardPayload } })
    mocked.request.mockResolvedValueOnce(replay(0, []))
    const status = vi.fn()
    const session = mountTerminalSession({} as HTMLElement, 'local', info, status, () => {})
    session.setVisible(true)
    session.setReady(true)
    await Promise.resolve()
    await session.paste()
    expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ error: '无法读取系统剪贴板' }))
    await session.paste()
    expect(mocked.state.current!.paste).toHaveBeenCalledWith('/image.png')
    expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ error: null }))
    mocked.events.get('term.error')?.('local', { termId: info.termId, message: '其他错误' })
    await session.paste()
    expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ error: '其他错误' }))
    session.dispose()
  })

  it('同一终端切换 Agent 会话后，丢弃旧会话仍在读取的图片，只记录新会话的附件', async () => {
    const readTerminalClipboardPayload = vi.fn().mockResolvedValue({ kind: 'files', paths: ['/image.png'] })
    vi.stubGlobal('window', { qn: { readTerminalClipboardPayload } })
    const agent = { kind: 'claude' as const, sessionId: 'one' }
    mocked.request.mockResolvedValueOnce({ ...replay(0, []), agent })
    const onAttachmentsPasted = vi.fn()
    const session = mountTerminalSession({} as HTMLElement, 'local', { ...info, agent }, () => {}, () => {}, undefined, undefined, { onAttachmentsPasted })
    session.setVisible(true)
    session.setReady(true)
    await Promise.resolve()
    const pending = session.paste()
    mocked.events.get('term.activity')?.('local', { termId: info.termId, agent: { ...agent, sessionId: 'two' } })
    await pending
    expect(mocked.state.current!.paste).not.toHaveBeenCalled()
    expect(onAttachmentsPasted).not.toHaveBeenCalled()
    await session.paste()
    expect(mocked.state.current!.paste).toHaveBeenCalledExactlyOnceWith('/image.png')
    expect(onAttachmentsPasted).toHaveBeenCalledExactlyOnceWith([{ path: '/image.png', pasted: false }], 'two')
    session.dispose()
  })

  it('接回终端时优先使用快照之后收到的会话，附件归属不会退回旧会话', async () => {
    vi.stubGlobal('window', { qn: { readTerminalClipboardPayload: async () => ({ kind: 'files', paths: ['/new.png'] }) } })
    const agent = { kind: 'claude' as const, sessionId: 'old' }
    mocked.request.mockResolvedValueOnce({ ...replay(0, []), agent })
    const onAttachmentsPasted = vi.fn()
    const session = mountTerminalSession({} as HTMLElement, 'local', { ...info, agent }, () => {}, () => {}, undefined, undefined, { onAttachmentsPasted })
    session.setVisible(true)
    session.setReady(true)
    mocked.events.get('term.activity')?.('local', { termId: info.termId, agent: { ...agent, sessionId: 'new' } })
    await Promise.resolve()
    await session.paste()
    expect(onAttachmentsPasted).toHaveBeenCalledExactlyOnceWith([{ path: '/new.png', pasted: false }], 'new')
    session.dispose()
  })

  it('切换标签或断线时丢弃未完成的粘贴', async () => {
    const readTerminalClipboard = vi.fn<() => Promise<string>>()
    let resolveClipboard: ((text: string) => void) | undefined
    readTerminalClipboard.mockImplementation(() => new Promise((resolve) => { resolveClipboard = resolve }))
    vi.stubGlobal('window', { qn: { readTerminalClipboard } })
    mocked.request.mockResolvedValueOnce(replay(0, []))
    const session = mountTerminalSession({} as HTMLElement, 'host', info, () => {}, () => {})
    session.setVisible(true)
    session.setReady(true)
    await Promise.resolve()
    const terminal = mocked.state.current!

    const switched = session.paste()
    session.setVisible(false)
    session.setVisible(true)
    resolveClipboard?.('旧标签')
    await switched
    const disconnected = session.paste()
    session.setReady(false)
    resolveClipboard?.('旧连接')
    await disconnected
    await session.paste()

    expect(readTerminalClipboard).toHaveBeenCalledTimes(2)
    expect(terminal.paste).not.toHaveBeenCalled()
    session.dispose()
  })
})
