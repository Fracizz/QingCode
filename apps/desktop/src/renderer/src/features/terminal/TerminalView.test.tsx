// @vitest-environment jsdom
import { EditorView } from '@codemirror/view'
import type { TermInfo } from '@qn/protocol'
import { loadTerminalDraft, saveTerminalDraft, type TerminalChatReadResult, type TerminalChatState } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { useUi } from '../../store/ui'
import * as backend from '../../lib/backend'
import { useCodex } from '../../store/codex'
import { threadListKey } from '../../store/codexState'
import { useProjects } from '../../store/projects'
import { useProjectTrust } from '../../store/projectTrust'
import { useTargets } from '../../store/targets'
import { toModelOptions } from '../../lib/models'
import { useModels } from '../../store/models'
import { useDock } from '../../store/dock'
import { useComposerShortcuts } from '../composer/shortcuts'
import { addProjectTerminalQuote, receiveProjectMentions } from '../composer/projectMention'
import { useRunningSend } from '../settings/runningSend'
import { useSettings } from '../settings/settingsStore'
import { subscribeOpen, type OpenRequest } from '../workspace/openers'
import { currentTerminalScope, useTerminalDock } from './dockState'
import { useAgentTerminals } from './agentTerminals'
import { copySentMessage } from '../composer/draftClipboard'
import { TerminalChatPane } from './TerminalChatPane'
import TerminalView from './TerminalView'

const mounted = vi.hoisted(() => ({
  previewFile: null as null | ((location: { path: string }) => void),
  screen: ['当前 PTY 的屏幕'],
  pressEscape: vi.fn(),
}))
const session = vi.hoisted(() => ({
  selection: vi.fn(() => ''),
  copy: vi.fn(async () => {}),
  copyVisibleOutput: vi.fn(async () => true),
  paste: vi.fn(async () => {}),
  selectAll: vi.fn(),
  scrollToBottom: vi.fn(),
  canClearOutput: vi.fn(() => true),
  clearOutput: vi.fn(() => true),
  fillText: vi.fn((_text: string) => true),
  insertNewline: vi.fn(),
  setVisible: vi.fn(),
  setInteractive: vi.fn(),
  setFont() {},
  setGpuAcceleration() {},
  dispose() {},
}))

const chat = vi.hoisted(() => ({
  create: vi.fn(),
  start: vi.fn(),
  setVisible: vi.fn(),
  dispose: vi.fn(),
  earlier: vi.fn(async () => {}),
  send: vi.fn(async (_text: string, _images?: string[], _confirm?: () => void) => true),
  setModelOption: vi.fn(async () => true),
  pickCommand: vi.fn(async () => true),
  setPermissionMode: vi.fn(async () => true),
  stop: vi.fn(async () => {}),
  upload: vi.fn(),
  state: null as ((state: TerminalChatState) => void) | null,
}))

vi.mock('@qn/codex-client', async (importOriginal) => {
  const original = await importOriginal<typeof import('@qn/codex-client')>()
  return {
    ...original,
    createTerminalChat: chat.create,
  }
})

vi.mock('../../lib/attachmentIo', () => ({
  readImage: async () => ({ dataUrl: 'data:image/png;base64,cA==', size: 1 }),
}))

vi.mock('./terminalAttachmentUpload', async (importOriginal) => ({
  ...await importOriginal<typeof import('./terminalAttachmentUpload')>(),
  prepareTerminalAttachments: chat.upload,
}))

vi.mock('./terminalSession', async (importOriginal) => {
  const original = await importOriginal<typeof import('./terminalSession')>()
  return {
    ...original,
    mountTerminalSession: (host: HTMLDivElement, _targetId: string, info: TermInfo, onStatus: (status: ReturnType<typeof original.initialTerminalStatus>) => void,
      _search: unknown, _selection: unknown, previewFile: (location: { path: string }) => void) => {
      mounted.previewFile = previewFile
      const textarea = host.appendChild(document.createElement('textarea'))
      textarea.setAttribute('aria-label', '终端输入')
      let ready = false
      return {
        ...session,
        focus: () => textarea.focus(),
        chatScreen: () => ready ? mounted.screen : null,
        pressEscape: mounted.pressEscape,
        setReady: (writable: boolean) => {
          ready = writable
          onStatus({ ...original.initialTerminalStatus(info), writable })
        },
      }
    },
  }
})

it('终端右键复制菜单打开时的选区，并按终端状态提供其他操作', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'pty', cwd: '/work', shell: '/bin/sh', args: [], pid: 1,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
  }
  const render = (ready: boolean, visible = true) => act(() => root.render(
    <TooltipProvider>
      <TerminalView targetId="host" cwd={info.cwd} info={info} ready={ready} visible={visible} actionsHost={null} />
    </TooltipProvider>,
  ))
  const openMenu = async () => {
    const input = host.querySelector<HTMLTextAreaElement>('[aria-label="终端输入"]')!
    const forwardMouse = vi.fn()
    input.addEventListener('mousedown', forwardMouse, { once: true })
    const rightDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 })
    await act(() => input.dispatchEvent(rightDown))
    expect(rightDown.defaultPrevented).toBe(true)
    expect(forwardMouse).not.toHaveBeenCalled()
    input.removeEventListener('mousedown', forwardMouse)
    const contextMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })
    await act(() => input.dispatchEvent(contextMenu))
    expect(contextMenu.defaultPrevented).toBe(true)
  }
  const item = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .find((element) => element.textContent?.startsWith(label))!
  const choose = (label: string) => act(() => item(label).click())
  const quote = vi.fn()
  const stopReceiving = receiveProjectMentions('host', info.cwd, { mention() {}, quote })

  try {
    await render(true)
    await openMenu()
    expect(item('复制').getAttribute('aria-disabled')).toBe('true')
    expect(item('添加到对话').getAttribute('aria-disabled')).toBe('true')
    await choose('粘贴')
    expect(session.paste).toHaveBeenCalledOnce()
    await openMenu()
    await choose('换行')
    expect(session.insertNewline).toHaveBeenCalledOnce()

    session.selection.mockReturnValue('  中文\n输出  ')
    await openMenu()
    session.selection.mockReturnValue('')
    await choose('复制')
    expect(session.copy).toHaveBeenCalledExactlyOnceWith('  中文\n输出  ')

    session.selection.mockReturnValue('  引用  ')
    await openMenu()
    await choose('添加到对话')
    expect(quote).toHaveBeenCalledExactlyOnceWith('引用')

    await render(false)
    session.canClearOutput.mockReturnValue(false)
    await openMenu()
    expect(item('粘贴').getAttribute('aria-disabled')).toBe('true')
    expect(item('换行').getAttribute('aria-disabled')).toBe('true')
    expect(item('清屏').getAttribute('aria-disabled')).toBe('true')
    await choose('复制可见输出')
    expect(session.copyVisibleOutput).toHaveBeenCalledOnce()

    await openMenu()
    await choose('全选')
    expect(session.selectAll).toHaveBeenCalledOnce()

    await openMenu()
    await choose('回到最新输出')
    expect(session.scrollToBottom).toHaveBeenCalledOnce()

    session.canClearOutput.mockReturnValue(true)
    await openMenu()
    await choose('清屏')
    expect(session.clearOutput).toHaveBeenCalledOnce()

    await openMenu()
    await choose('搜索终端输出')
    expect(document.activeElement).toBe(host.querySelector('input[aria-label="搜索终端输出"]'))

    await openMenu()
    await render(false, false)
    expect(document.querySelector('[role="menu"]')).toBeNull()
    await render(false)
    expect(document.querySelector('[role="menu"]')).toBeNull()
  } finally {
    stopReceiving()
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('Agent 终端的「添加到对话」把选区填入该终端的输入框，不进主对话草稿', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'agent', cwd: '/work', shell: '/bin/sh', args: [], pid: 2,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude' },
  }
  const quote = vi.fn()
  const stopReceiving = receiveProjectMentions('host', info.cwd, { mention() {}, quote })
  session.fillText.mockClear()
  try {
    await act(() => root.render(
      <TooltipProvider>
        <TerminalView targetId="host" cwd={info.cwd} info={info} ready visible actionsHost={null} />
      </TooltipProvider>,
    ))
    session.selection.mockReturnValue('  第一行\n第二行  ')
    const input = host.querySelector<HTMLTextAreaElement>('[aria-label="终端输入"]')!
    await act(() => input.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })))
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((element) => element.textContent?.startsWith('添加到对话'))!
    await act(() => item.click())
    expect(session.fillText).toHaveBeenCalledExactlyOnceWith('第一行\n第二行')
    expect(quote).not.toHaveBeenCalled()
  } finally {
    stopReceiving()
    session.selection.mockReturnValue('')
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('终端最大化（终端对话）时预览文件在终端旁打开，不还原终端露出主聊', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'agent', cwd: '/work', shell: '/bin/sh', args: [], pid: 3,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude' },
  }
  const scope = currentTerminalScope(useCodex.getState())
  const dock = useTerminalDock.getState()
  useTerminalDock.setState({ openScopes: new Set([scope]), preferences: { ...dock.preferences, [scope]: { expanded: true } } })
  useDock.getState().setView('files')
  const opened: OpenRequest[] = []
  const stop = subscribeOpen((req) => { opened.push(req) })
  try {
    await act(() => root.render(
      <TooltipProvider>
        <TerminalView targetId="host" cwd={info.cwd} info={info} ready visible actionsHost={null} />
      </TooltipProvider>,
    ))
    await act(() => mounted.previewFile!({ path: '/work/a.png' }))
    expect(useTerminalDock.getState().preferences[scope]?.expanded).toBe(true)
    expect(useDock.getState().view).toBe('chat')
    expect(opened).toContainEqual(expect.objectContaining({ kind: 'file', targetId: 'host', path: '/work/a.png' }))
  } finally {
    stop()
    useTerminalDock.setState({ openScopes: dock.openScopes, preferences: dock.preferences })
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('聊天覆盖同一终端并保留草稿与滚动，断线、分屏和会话切换各自使用正确状态', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const actions = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const settings = useSettings.getState().settings
  const entries = useAgentTerminals.getState().entries
  const { shortcuts } = useComposerShortcuts.getState()
  const { lists } = useModels.getState()
  const { notice } = useCodex.getState()
  const { loaded, update } = useSettings.getState()
  const save = vi.fn(async () => {})
  const info: TermInfo = {
    termId: 'agent-chat', cwd: '/work', shell: '/bin/sh', args: [], pid: 4,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'one' }, terminalChat: true,
  }
  const other: TermInfo = { ...info, termId: 'other', agent: { kind: 'codex', sessionId: 'other-session' } }
  const focusOther = vi.fn()
  const setConnection = vi.fn()
  const stopWaiting = vi.fn()
  chat.create.mockImplementation((_rpc, _screen, receive: typeof chat.state) => {
    chat.state = receive
    return {
      start: chat.start, setVisible: chat.setVisible, setConnection, stopWaiting, dispose: chat.dispose, stop: chat.stop,
      send: chat.send, earlier: chat.earlier, pickCommand: chat.pickCommand, setModelOption: chat.setModelOption, setPermissionMode: chat.setPermissionMode,
    }
  })
  chat.upload.mockResolvedValue({ paths: ['/work/image.png', '/work/notes.txt'], skipped: [], pasted: [false, false], sourceIndices: [0, 1] })
  const state: TerminalChatState = {
    items: [{ kind: 'agent', id: 'answer', text: '**Markdown**', streaming: false }],
    loading: false, hasEarlier: true, sending: false, working: false, blocked: false, writable: true,
    error: null, notice: null,
  }
  const render = (ready: boolean, primaryFocused = true) => act(() => root.render(
    <TooltipProvider>
      <div data-pane="primary">
        <TerminalView targetId="host" cwd={info.cwd} info={info} ready={ready} visible focused={primaryFocused} actionsHost={actions} />
      </div>
      <div data-pane="other">
        <TerminalView targetId="host" cwd={info.cwd} info={other} ready={ready} visible focused={!primaryFocused}
          onFocusPane={focusOther} actionsHost={actions} />
      </div>
    </TooltipProvider>,
  ))
  const input = () => host.querySelector<HTMLTextAreaElement>('.qn-composer-editor textarea')!
  const button = (label: string) => [...host.querySelectorAll('button'), ...actions.querySelectorAll('button')]
    .find((element) => element.getAttribute('aria-label') === label || element.textContent?.trim() === label)!
  const press = (label: string) => act(() => button(label).click())
  try {
    useSettings.setState({ settings: { ...settings, agents: { host: { claude: { enabled: true, terminalView: 'terminal' } } } } })
    await render(true)
    const raw = host.querySelector<HTMLTextAreaElement>('[data-pane="primary"] textarea')!
    expect(button('终端').getAttribute('aria-pressed')).toBe('true')
    expect(chat.create).not.toHaveBeenCalled()

    await act(() => useSettings.setState({ loaded: true, update: save }))
    await act(() => button('聊天').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })))
    const defaults = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    expect(defaults.some((item) => item.textContent === '默认使用 SDK 对话')).toBe(true)
    expect(defaults.find((item) => item.textContent === '默认打开终端视图')?.getAttribute('aria-disabled')).toBe('true')
    await act(() => defaults.find((item) => item.textContent === '默认打开聊天视图')!.click())
    expect(save).toHaveBeenCalledExactlyOnceWith({ agents: { host: { claude: { terminalView: 'chat' } } } })
    await act(() => useSettings.setState({ settings: { ...settings, agents: { host: { claude: { enabled: true, terminalView: 'chat' } } } } }))
    expect(button('聊天').getAttribute('aria-pressed')).toBe('true')
    expect(chat.create).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.any(Function), expect.any(Function), {
      termId: info.termId, sessionId: 'one',
    }, JSON.stringify(['host', info.termId, 'one', info.startedAt]))
    expect(chat.start).toHaveBeenCalledOnce()
    expect(chat.setVisible).toHaveBeenLastCalledWith(true, expect.any(Boolean))
    const screen = chat.create.mock.calls[0]![1] as () => string[] | null
    expect(screen()).toEqual(['当前 PTY 的屏幕'])
    expect(raw.closest('[inert]')).not.toBeNull()
    expect(document.activeElement).toBe(input())
    await act(() => chat.state?.(state))
    expect(button('查看对话用量')).toBeUndefined()
    const withUsage: TerminalChatState = { ...state, tokenUsage: { estimated: true, modelContextWindow: 200_000,
      last: { totalTokens: 8000, inputTokens: 7000, outputTokens: 1000, cachedInputTokens: 400, cacheWriteInputTokens: 100 } } }
    await act(() => chat.state?.(withUsage))
    await press('上下文已用 4%')
    const usage = document.querySelector('[role="dialog"]')!
    expect(usage.textContent).toContain('其中缓存写入')
    expect(usage.textContent).toContain('估算')
    await act(() => usage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(host.querySelector('strong')?.textContent).toBe('Markdown')
    await press('查看更早消息')
    expect(chat.earlier).toHaveBeenCalledOnce()

    const view = host.querySelector<HTMLDivElement>('[aria-label="聊天记录"]')!
    const rawLayer = raw.closest('[inert]')
    const toolbar = rawLayer?.querySelector('[role="toolbar"]')
    expect(rawLayer?.nextElementSibling?.contains(view)).toBe(true)
    expect(toolbar).not.toBeNull()
    Object.defineProperty(view, 'scrollHeight', { value: 600 })
    view.scrollTop = 137
    await act(() => view.dispatchEvent(new Event('scroll')))
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input(), '保留我的草稿')
      input().dispatchEvent(new Event('input', { bubbles: true }))
    })

    const ptyVisibilityChanges = session.setVisible.mock.calls.length
    await act(() => chat.state?.({ ...state, writable: false, error: '终端输入未能核对，草稿已保留。请检查终端输入框。' }))
    expect(button('发送').disabled).toBe(true)
    await press('前往终端')
    expect(host.querySelector('[data-pane="primary"] textarea')).toBe(raw)
    expect(raw.closest('[inert]')).toBeNull()
    expect(chat.setVisible).toHaveBeenLastCalledWith(false, expect.any(Boolean))
    expect(document.activeElement).toBe(raw)
    await press('聊天')
    await act(() => chat.state?.(state))
    expect(raw.closest('[inert]')?.querySelector('[role="toolbar"]')).toBe(toolbar)
    expect(session.setVisible).toHaveBeenCalledTimes(ptyVisibilityChanges)
    expect(chat.setVisible).toHaveBeenLastCalledWith(true, expect.any(Boolean))
    expect(input().value).toBe('保留我的草稿')
    expect(view.scrollTop).toBe(137)
    await press('回到底部')
    expect(view.scrollTop).toBe(600)
    expect(chat.dispose).not.toHaveBeenCalled()
    await render(true, false)
    expect(button('聊天')).toBeUndefined()
    expect(document.activeElement).toBe(host.querySelector('[data-pane="other"] textarea'))
    await render(true)
    expect(document.activeElement).toBe(input())

    await act(() => chat.state?.({ ...state, writable: false, sending: true, slowSend: true }))
    expect(host.textContent).toContain('终端响应较慢，仍在等待…')
    await act(() => chat.state?.({ ...state, writable: false, sending: true, slowSend: true, delivery: 'submitted' }))
    expect(host.textContent).toContain('消息已提交，正在等待会话记录。请勿重复发送。')
    await press('停止等待')
    expect(stopWaiting).toHaveBeenCalledOnce()
    await act(() => chat.state?.(state))
    expect(button('停止等待')).toBeUndefined()

    await render(false)
    expect(screen()).toBeNull()
    expect(chat.setVisible).toHaveBeenLastCalledWith(false, expect.any(Boolean))
    // 断线不等于离开聊天，正在发送的消息可等连接恢复。
    expect(setConnection).toHaveBeenLastCalledWith(true, false)
    expect(button('发送').disabled).toBe(true)
    expect(input().value).toBe('保留我的草稿')
    await render(true)
    expect(chat.setVisible).toHaveBeenLastCalledWith(true, expect.any(Boolean))
    expect(button('发送').disabled).toBe(false)

    expect(input().placeholder).toBe('和 Claude 一起工作，输入 / 使用命令，@ 引用文件')
    expect(host.querySelector('.qn-composer-surface')).toBeTruthy()
    const files = host.querySelector<HTMLInputElement>('input[type="file"]')!
    Object.defineProperty(files, 'files', { configurable: true, value: [new File(['p'], 'image.png', { type: 'image/png' }), new File(['n'], 'notes.txt')] })
    await act(() => files.dispatchEvent(new Event('change', { bubbles: true })))
    expect(chat.upload).toHaveBeenCalledOnce()
    expect(button('查看图片 image.png')).toBeTruthy()
    expect(host.querySelectorAll('.qn-composer-attachment-reference')).toHaveLength(2)
    await press('双窗')
    expect(actions.querySelector('[aria-label^="终端附件"]')).toBeNull()
    await press('聊天')
    await act(() => input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })))
    expect(chat.send).not.toHaveBeenCalled()
    chat.send.mockResolvedValueOnce(false)
    await press('发送')
    expect(chat.send).toHaveBeenLastCalledWith(expect.stringContaining('保留我的草稿 [image.png] @/work/notes.txt'),
      ['/work/image.png'], expect.any(Function), ['data:image/png;base64,cA=='])
    expect(input().value).toBe('保留我的草稿 [image.png] [notes.txt]')
    await press('双窗')
    expect(actions.querySelector('[aria-label^="终端附件"]')).toBeNull()
    await press('聊天')
    await press('发送')
    expect(input().value).toBe('')
    expect(button('移除 image.png')).toBeUndefined()

    // 复制带图的已发消息，粘贴后重新上传图片并保留正文里的标签。
    const clipboard = new Map<string, string>()
    const clipboardData = { files: [], getData: (type: string) => clipboard.get(type) ?? '', setData: (type: string, value: string) => void clipboard.set(type, value) }
    const clipboardEvent = (type: string) => Object.assign(new Event(type, { bubbles: true, cancelable: true }), { clipboardData })
    const originalExec = Object.getOwnPropertyDescriptor(document, 'execCommand')
    Object.defineProperty(document, 'execCommand', { configurable: true, value: () => document.activeElement!.dispatchEvent(clipboardEvent('copy')) })
    try {
      await copySentMessage('host', '看图 [image.png]', [{ name: 'image.png', src: 'data:image/png;base64,cA==' }])
    } finally {
      if (originalExec) Object.defineProperty(document, 'execCommand', originalExec)
      else Reflect.deleteProperty(document, 'execCommand')
    }
    expect(clipboard.get('text/plain')).toBe('看图 [image.png]')
    chat.upload.mockResolvedValueOnce({ paths: ['/work/image.png'], skipped: [], pasted: [true], sourceIndices: [0] })
    await act(() => { input().dispatchEvent(clipboardEvent('paste')) })
    expect(input().value).toBe('看图 [image.png]')
    expect(button('查看图片 image.png')).toBeTruthy()
    await press('移除 image.png')
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input(), '')
      input().dispatchEvent(new Event('input', { bubbles: true }))
    })

    Object.defineProperty(files, 'files', { value: [new File(['n'], 'my notes.txt')] })
    chat.upload.mockResolvedValueOnce({ paths: ['/work/my notes.txt'], skipped: [], pasted: [false], sourceIndices: [0] })
    await act(() => files.dispatchEvent(new Event('change', { bubbles: true })))
    await press('发送')
    expect(chat.send).toHaveBeenLastCalledWith('@"/work/my notes.txt"', undefined, expect.any(Function))

    await act(() => chat.state?.({ ...state, working: true }))
    await act(() => useComposerShortcuts.setState({ shortcuts: [
      { id: 'go', name: '检查', text: '检查改动', send: true },
      { id: 'compact', name: '压缩对话', text: '/compact', send: true },
    ] }))
    await press('检查 · 填入文字')
    expect(input().value).toBe('检查改动')
    expect(button('排队').disabled).toBe(true)
    let finishStop!: () => void
    chat.stop.mockImplementationOnce(() => new Promise<void>((resolve) => { finishStop = resolve }))
    await press('停止运行')
    expect(chat.stop).toHaveBeenCalledOnce()
    await act(() => chat.state?.({ ...state, working: true, sending: true }))
    expect(button('正在中断').disabled).toBe(true)
    expect(host.querySelector('.qn-composer-surface')?.textContent).not.toContain('正在发送…')
    await act(() => finishStop())
    const expectChatOnly = () => {
      expect(button('聊天').getAttribute('aria-pressed')).toBe('true')
      expect(raw.closest('[inert]')).not.toBeNull()
      expect(document.activeElement).not.toBe(raw)
      expect(button('搜索终端（Ctrl Shift F）')).toBeUndefined()
      expect(button('收起终端')).toBeUndefined()
    }
    await act(() => chat.state?.({ ...state, working: true, blocked: true }))
    expect(button('停止运行').disabled).toBe(true)
    expectChatOnly()
    expect(host.textContent).toContain('终端正在等待审批或回答。')
    const priorSends = chat.send.mock.calls.length
    for (const kind of ['permission', 'question'] as const) {
      await act(() => chat.state?.({ ...state, working: true, blocked: true, panel: { kind, text: '等待选择' } }))
      expectChatOnly()
      view.scrollTop = 112
      await act(() => view.dispatchEvent(new Event('scroll')))
      await press('在此处理')
      expect(button('双窗').getAttribute('aria-pressed')).toBe('true')
      expect(document.activeElement).toBe(raw)
      expect(raw.closest('[inert]')).toBeNull()
      expect(input().closest('[inert]')).toBeNull()
      expect(button('在此处理')).toBeUndefined()
      view.scrollTop = 246
      await act(() => chat.state?.(state))
      await press('收起终端')
      expectChatOnly()
      expect(view.scrollTop).toBe(112)
      expect(input().value).toBe('检查改动')
      expect(chat.send.mock.calls).toHaveLength(priorSends)
    }
    await act(() => chat.state?.({ ...state, working: true, blocked: true }))
    await press('前往终端')
    expect(document.activeElement).toBe(raw)
    expect(button('终端').getAttribute('aria-pressed')).toBe('true')

    await act(() => chat.state?.(state))
    await press('聊天')
    await press('发送')
    expect(chat.send).toHaveBeenLastCalledWith('检查改动', undefined, expect.any(Function))
    chat.send.mockResolvedValueOnce(false)
    await press('检查 · 发送')
    expect(input().value).toBe('检查改动')
    await act(() => chat.send.mock.calls.at(-1)![2]!())
    expect(input().value).toBe('')
    await press('压缩对话 · 填入文字')
    expect(input().value).toBe('/compact')
    await press('发送')
    expect(chat.send).toHaveBeenLastCalledWith('/compact')
    expectChatOnly()
    await act(() => chat.state?.({ ...state, skills: [
      { name: 'qn-package', description: '打包', scope: 'repo', argumentHint: '[target]' },
    ] }))
    const typeSlash = (text: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), text)
      input().dispatchEvent(new Event('input', { bubbles: true }))
    })
    await typeSlash('/qn')
    const skill = host.querySelector<HTMLButtonElement>('[role="option"]')!
    expect(skill.textContent).toContain('/qn-package')
    expect(skill.textContent).toContain('[target]')
    await act(() => skill.click())
    expect(input().value.trim()).toBe('/qn-package')
    await typeSlash('/qn-package all')
    const noticeBeforeSkill = useCodex.getState().notice
    await press('发送')
    // 技能与普通消息一样立即移出输入框，迟到回执只清除同一份草稿。
    expect(chat.send).toHaveBeenLastCalledWith('/qn-package all', undefined, expect.any(Function))
    expect(input().value).toBe('')
    expect(useCodex.getState().notice).toBe(noticeBeforeSkill)
    // 技能名后直接写中文参数时不提示去终端，输入框保留原文，发送时补空格。
    await typeSlash('/qn-package打包  全部')
    expect(host.textContent).not.toContain('请在终端中输入命令。')
    expect(input().value).toBe('/qn-package打包  全部')
    await press('发送')
    expect(chat.send).toHaveBeenLastCalledWith('/qn-package 打包  全部', undefined, expect.any(Function))
    expect(input().value).toBe('')
    // 以路径开头的正文是普通消息。旧目标仍提示到终端输入。
    const pathText = '/server-mgmt/ccusage 新增重启'
    await act(() => chat.state?.({ ...state, pathMessages: false }))
    await typeSlash(pathText)
    expect(host.textContent).not.toContain('请在终端中输入命令。')
    await press('发送')
    expect(host.textContent).toContain('请在终端中输入命令。')
    expect(input().value).toBe(pathText)
    await act(() => chat.state?.({ ...state, pathMessages: true }))
    expect(host.textContent).not.toContain('请在终端中输入命令。')
    await press('发送')
    expect(chat.send).toHaveBeenLastCalledWith(pathText, undefined, expect.any(Function))
    expect(input().value).toBe('')
    await act(() => {
      useModels.setState({ lists: {
        'claude:host': { loading: false, error: null, models: toModelOptions([
          { model: 'sonnet', displayName: 'Sonnet' },
          { model: 'Gateway/Model-V2[1m]', displayName: '工作模型', resolvedModel: 'claude-custom-v2' },
          { model: 'hidden', hidden: true },
          { model: 'bad /logout' },
        ], 'claude') },
      } })
      chat.state?.({ ...state, model: 'claude-custom-v2', modelIds: true })
    })
    expect(button('切换模型').textContent).toBe('工作模型')
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), '检查改动')
      input().dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(() => chat.state?.({ ...withUsage, working: true }))
    const beforeCompact = chat.send.mock.calls.length
    await press('上下文已用 4%')
    const compact = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((item) => item.textContent === '压缩对话')!
    expect(compact.disabled).toBe(true)
    await act(() => compact.click())
    expect(chat.send.mock.calls).toHaveLength(beforeCompact)
    await act(() => chat.state?.({ ...withUsage, queueItems: [{ text: '下一条', images: [] }] }))
    expect(compact.disabled).toBe(true)
    await act(() => chat.state?.(withUsage))
    expect(compact.disabled).toBe(false)
    await act(() => compact.click())
    expect(chat.send).toHaveBeenLastCalledWith('/compact')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(input().value).toBe('检查改动')
    expectChatOnly()
    await act(() => chat.state?.({ ...state, model: 'claude-custom-v2', modelIds: true }))
    const openModels = () => press('切换模型')
    const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    const modelOptions = () => [...document.querySelectorAll<HTMLElement>('[role="listbox"][aria-label="模型"] [role="option"]')]
    const modelAction = (name: string) => [...document.querySelectorAll('button')].find((item) => item.textContent === name)!
    await openModels()
    expect(modelOptions().map((item) => item.textContent)).toEqual(['Sonnet', '工作模型'])
    expect(modelOptions()[1]?.getAttribute('aria-selected')).toBe('true')
    expect(modelAction('在终端中选择模型')).toBeTruthy()
    const search = document.querySelector<HTMLInputElement>('input[aria-label="搜索模型"]')!
    expect(search).toBeTruthy()
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'custom-v2')
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(modelOptions().map((item) => item.textContent)).toEqual(['工作模型'])
    const beforePick = chat.send.mock.calls.length
    await act(() => modelOptions()[0]!.click())
    expect(chat.send.mock.calls).toHaveLength(beforePick)
    await act(() => chat.state?.({ ...state, model: 'sonnet', modelIds: true }))
    await act(() => modelOptions()[0]!.click())
    expect(chat.send).toHaveBeenLastCalledWith('/model Gateway/Model-V2[1m]')
    expect(search.value).toBe('custom-v2')
    expect(modelAction('确认切换')).toBeUndefined()
    expect(modelOptions()[0]?.getAttribute('aria-selected')).toBe('false')
    await act(() => chat.state?.({ ...state, sending: true, writable: false, model: 'sonnet', modelIds: true }))
    expect(modelOptions()[0]?.hasAttribute('disabled')).toBe(true)
    await act(() => chat.state?.({ ...state, model: 'claude-custom-v2', modelIds: true }))
    expect(modelOptions()[0]?.getAttribute('aria-selected')).toBe('true')
    expectChatOnly()
    expect(input().value).toBe('检查改动')
    await act(() => chat.state?.(state))
    expect(button('切换模型').textContent).toBe('模型')
    await openModels()
    await openModels()
    expect(modelOptions().map((item) => item.textContent)).toEqual(['Sonnet'])
    const model = modelOptions()[0]
    const noticeBeforeModel = useCodex.getState().notice
    await act(() => model!.click())
    expect(chat.send).toHaveBeenLastCalledWith('/model sonnet')
    expectChatOnly()
    expect(button('切换模型').textContent).toBe('模型')
    expect(useCodex.getState().notice).toBe(noticeBeforeModel)
    await act(() => modelAction('在终端中选择模型').click())
    expect(chat.send).toHaveBeenLastCalledWith('/model')
    expectChatOnly()
    await act(() => chat.state?.({ ...state, effortPicker: true }))
    await openModels()
    await act(() => modelAction('在终端中调整思考强度').click())
    expect(chat.send).toHaveBeenLastCalledWith('/effort')
    expectChatOnly()
    const capable = { ...state, effortPicker: true, commandPicker: true }
    await act(() => chat.state?.(capable))
    await openModels()
    await act(() => modelAction('调整思考强度').click())
    expect(chat.send).toHaveBeenLastCalledWith('/effort')
    await act(() => chat.state?.({ ...capable, writable: false,
      picker: { kind: 'effort', selected: 'medium', levels: ['low', 'medium', 'high'] } }))
    expect(button('中').getAttribute('aria-pressed')).toBe('true')
    await press('高')
    expect(chat.pickCommand).toHaveBeenLastCalledWith('high')
    expectChatOnly()
    const confirm = { ...capable, writable: false, picker: { kind: 'confirm', setting: 'model', target: 'custom' } } as const
    await act(() => chat.state?.(confirm))
    expect(host.textContent).toContain('切换到模型 custom？')
    await press('确认切换')
    expect(chat.pickCommand).toHaveBeenLastCalledWith('confirm')
    await act(() => chat.state?.({ ...confirm, sending: true }))
    expect(button('确认切换').disabled).toBe(true)
    await act(() => chat.state?.({ ...confirm, blocked: true }))
    expect(host.querySelector('.qn-command-panel')).toBeNull()
    const opus = { ...capable, modelIds: true, model: 'Opus 5.5', effort: 'high', fastModeCommand: true }
    await act(() => {
      useModels.setState({ lists: {
        'claude:host': { loading: false, error: null, models: toModelOptions([
          { model: 'opus', displayName: 'Opus 5.5', supportsFastMode: true,
            supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }] },
        ], 'claude') },
      } })
      chat.state?.(opus)
    })
    const beforeBrowse = chat.send.mock.calls.length
    await act(() => chat.state?.({ ...opus, working: true }))
    await openModels()
    expect(document.body.textContent).toContain('Claude 正在运行，本轮结束后可切换模型与思考强度。')
    expect(modelOptions()[0]?.getAttribute('aria-selected')).toBe('true')
    expect(modelOptions()[0]?.hasAttribute('disabled')).toBe(true)
    expect(modelAction('中').disabled).toBe(true)
    expect(modelAction('快速').disabled).toBe(true)
    expect(document.querySelector<HTMLButtonElement>('button[aria-label="在终端中选择模型"]')?.disabled).toBe(true)
    const readOnlySearch = document.querySelector<HTMLInputElement>('input[aria-label="搜索模型"]')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(readOnlySearch, 'Opus')
      readOnlySearch.dispatchEvent(new Event('input', { bubbles: true }))
      readOnlySearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      modelOptions()[0]!.click()
      modelAction('中').click()
      modelAction('快速').click()
    })
    expect(chat.send.mock.calls).toHaveLength(beforeBrowse)
    expect(chat.setModelOption).not.toHaveBeenCalled()
    expect(readOnlySearch.value).toBe('Opus')
    await act(() => chat.state?.(opus))
    expect(modelOptions()[0]?.hasAttribute('disabled')).toBe(false)
    expect(modelAction('高').getAttribute('aria-checked')).toBe('true')
    expect(modelAction('标准').getAttribute('aria-checked')).toBe('true')
    // 尚无回执时“标准”是默认显示，仍可点选以明确关闭 CLI 记住的快速模式。
    await act(() => modelAction('标准').click())
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('切换到标准速度')
    await act(() => modelAction('取消').click())
    await openModels()
    expect(modelAction('调整思考强度')).toBeUndefined()
    await act(() => modelAction('快速').click())
    expect(modelOptions()).toEqual([])
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('额外计费')
    expect(chat.setModelOption).not.toHaveBeenCalled()
    await act(() => modelAction('确认切换').click())
    expect(chat.setModelOption).toHaveBeenCalledExactlyOnceWith('Opus 5.5', { fastMode: true })
    await act(() => chat.state?.({ ...opus, fastMode: true }))
    expect(button('切换模型').querySelector('.text-qn-warn')).toBeTruthy()
    await openModels()
    expect(modelAction('快速').getAttribute('aria-checked')).toBe('true')
    await act(() => modelAction('中').click())
    expect(chat.setModelOption).toHaveBeenLastCalledWith('Opus 5.5', { effort: 'medium' })
    expect(modelAction('高').getAttribute('aria-checked')).toBe('true')
    expect(modelAction('确认切换')).toBeUndefined()
    expect(input().value).toBe('检查改动')
    expect(button('切换模型').querySelector('.qn-composer-effort')?.textContent).toBe('高')
    await act(() => chat.state?.({ ...opus, effort: undefined }))
    expect(button('切换模型').querySelector('.qn-composer-effort')?.textContent).toBe('档位待确认')
    expect(modelAction('高').getAttribute('aria-checked')).toBe('false')
    await act(() => modelAction('查看当前思考强度').click())
    expect(chat.send).toHaveBeenLastCalledWith('/effort')
    await act(() => chat.state?.({ ...opus, effort: 'medium' }))
    expect(button('切换模型').querySelector('.qn-composer-effort')?.textContent).toBe('中')
    // 模型回执到达后，菜单显示新模型支持的档位，可继续直接选取。
    await act(() => {
      useModels.setState({ lists: {
        'claude:host': { loading: false, error: null, models: toModelOptions([
          { model: 'opus', displayName: 'Opus 5.5', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }] },
          { model: 'sonnet', displayName: 'Sonnet 5.5', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] },
        ], 'claude') },
      } })
    })
    await openModels()
    await act(() => modelOptions().find((item) => item.textContent?.includes('Sonnet'))!.click())
    const optionCalls = chat.setModelOption.mock.calls.length
    expect(chat.send).toHaveBeenLastCalledWith('/model sonnet')
    expect(modelAction('低')).toBeUndefined()
    await act(() => chat.state?.({ ...opus, model: 'sonnet', effort: 'medium' }))
    expect(chat.setModelOption.mock.calls).toHaveLength(optionCalls)
    expect(modelAction('低')).toBeTruthy()
    expect(modelAction('中')).toBeUndefined()
    await act(() => modelAction('高').click())
    expect(chat.setModelOption).toHaveBeenLastCalledWith('sonnet', { effort: 'high' })
    expect(chat.setModelOption.mock.calls).toHaveLength(optionCalls + 1)
    await act(() => chat.state?.({ ...opus, model: 'sonnet', effort: 'high' }))
    expect(chat.setModelOption.mock.calls).toHaveLength(optionCalls + 1)
    expect(input().value).toBe('检查改动')
    expectChatOnly()
    await openModels()
    await act(() => chat.state?.({ ...state, permissionMode: 'auto', canCyclePermission: true }))
    const openPermissions = () => act(() => button('权限设置').dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' })))
    await openPermissions()
    expect(menuItems().map((item) => item.textContent)).toEqual(['请求批准', '替我批准', '完全访问'])
    expect(menuItems().every((item) => item.querySelector('svg'))).toBe(true)
    const selected = menuItems().find((item) => item.getAttribute('aria-current'))
    expect(selected?.textContent).toBe('替我批准')
    expect(selected?.querySelector('.text-qn-accent')).toBeTruthy()
    expect(selected?.querySelector('.text-qn-warn')).toBeTruthy()
    expect(button('权限设置').dataset.tone).toBe('warn')
    await act(() => menuItems().find((item) => item.textContent === '请求批准')!.click())
    expect(chat.setPermissionMode).toHaveBeenCalledExactlyOnceWith('default')
    // 需要重启才能开放时，确认框说明会重启对话。取消与置灰由 AccessModePicker.test.tsx 覆盖。
    await act(() => chat.state?.({ ...state, permissionMode: 'auto', canCyclePermission: true, fullAccessAvailable: false, fullAccessRestart: true }))
    await openPermissions()
    await act(() => menuItems().find((item) => item.textContent === '完全访问')!.click())
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('启用会重启当前对话')
    expect(chat.setPermissionMode).toHaveBeenCalledOnce()
    await act(() => modelAction('重启并启用').click())
    expect(chat.setPermissionMode).toHaveBeenLastCalledWith('fullAccess')
    expectChatOnly()
    const preview = { kind: 'user', id: 'sending-message', text: '立即显示的正文', pending: true } as const
    const sending = { ...state, sending: true, delivery: 'sending', submission: { item: preview } } as const
    await act(() => chat.state?.(sending))
    const row = host.querySelector('[data-chat-entry="sending-message"]')
    const progress = host.querySelector('.qn-message-activity')
    expect(row?.textContent).toContain(preview.text)
    expect(progress?.textContent).toBe('正在处理…')
    expect(row!.compareDocumentPosition(progress!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(host.querySelector('.qn-composer-surface')?.textContent).not.toContain('正在发送…')
    await act(() => chat.state?.({ ...sending, delivery: 'submitted' }))
    expect(host.querySelector('.qn-message-activity')).toBeTruthy()
    expect(host.textContent).not.toContain('已提交，正在核对内容')
    await act(() => chat.state?.({ ...state, items: [...state.items, { ...preview, id: 'echo', pending: false }], delivery: 'verified' }))
    expect(host.querySelector('[data-chat-entry="sending-message"]')).toBeNull()
    expect(host.querySelector('[data-chat-entry="echo"]')?.textContent).toContain(preview.text)
    expect(host.querySelector('.qn-message-activity')).toBeNull()
    // 命令单独成行时运行状态不再重复，收进工具组后才由它显示。
    const command = (id: string, status: string) => ({ kind: 'command', id, command: `pnpm ${id}`, output: '', status }) as const
    const work = (...items: ReturnType<typeof command>[]) => act(() => chat.state?.({ ...state, working: true,
      items: [{ kind: 'user', id: 'ask', text: '检查' }, ...items] }))
    const activity = () => [...host.querySelectorAll('.qn-message-activity')].at(-1)?.textContent?.replace(/\d+[hms].*$/u, '')
    await work(command('test', 'inProgress'))
    expect(activity()).toBe('正在处理…')
    await work(command('lint', 'completed'), command('test', 'inProgress'))
    expect(activity()).toBe('正在运行pnpm test')
    await act(() => chat.state?.({ ...state, sending: true, permissionTarget: 'plan' }))
    expect(host.textContent).toContain('正在切换到「计划模式」')
    expect(button('权限设置').disabled).toBe(true)
    await act(() => chat.state?.({ ...state, permissionMode: 'plan', canCyclePermission: true }))
    expect(button('权限设置').getAttribute('aria-description')).toContain('计划模式')
    expect(button('权限设置').dataset.tone).toBe('accent')
    expect(host.querySelector('.qn-composer-surface [role="status"]')?.textContent).toContain('计划模式')
    expect(button('退出计划模式')).toBeUndefined()
    expect(input().value).toBe('检查改动')
    await press('双窗')
    expect(button('终端附件（3）')).toBeTruthy()
    await press('聊天')
    const previousState = chat.state
    await act(() => useAgentTerminals.setState({ entries: { host: [{
      termId: info.termId, cwd: info.cwd, windows: false, kind: 'claude', sessionId: 'two', startedAt: info.startedAt,
    }] } }))
    expect(chat.dispose).toHaveBeenCalledOnce()
    expect(chat.create).toHaveBeenLastCalledWith(expect.anything(), expect.any(Function), expect.any(Function),
      { termId: info.termId, sessionId: 'two' }, JSON.stringify(['host', info.termId, 'two', info.startedAt]))
    expect(screen()).toBeNull()
    await act(() => previousState?.(state))
    expect(host.querySelector('strong')).toBeNull()
    expect(host.querySelector('[data-pane="primary"] textarea')).toBe(raw)
    await press('双窗')
    expect(actions.querySelector('[aria-label^="终端附件"]')).toBeNull()
    await act(() => useAgentTerminals.setState({ entries }))
    await press('双窗')
    expect(button('终端附件（3）')).toBeTruthy()
  } finally {
    await act(() => root.unmount())
    useSettings.setState({ settings, loaded, update })
    useAgentTerminals.setState({ entries })
    useModels.setState({ lists })
    useCodex.setState({ notice })
    useComposerShortcuts.setState({ shortcuts })
    host.remove()
    actions.remove()
    vi.unstubAllGlobals()
  }
})

it('在多个终端对话间切换，返回时立即显示原记录并按游标补读', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.useFakeTimers()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const { createTerminalChat } = await vi.importActual<typeof import('@qn/codex-client')>('@qn/codex-client')
  chat.create.mockImplementationOnce(createTerminalChat).mockImplementationOnce(createTerminalChat)
    .mockImplementationOnce(createTerminalChat).mockImplementationOnce(createTerminalChat)
  let finishRead!: (page: TerminalChatReadResult) => void
  const pending = new Promise<TerminalChatReadResult>((resolve) => { finishRead = resolve })
  const call = vi.spyOn(backend, 'call').mockImplementation(async (_method, params) => {
    if (!params || !('method' in params) || params.method !== 'term.chatRead') return {}
    const request = params.params as { sessionId: string; after?: string }
    if (request.after) return pending
    return {
      entries: [{ kind: 'user', id: request.sessionId, text: '正文 ' + request.sessionId }],
      after: request.sessionId + '-cursor', writable: false, revision: '0',
    }
  })
  const screen = () => []
  const screenSeq = () => 0
  const showTerminal = () => {}
  const render = (id: string) => {
    const info: TermInfo = {
      termId: id + '-pty', cwd: '/' + id, shell: 'claude', args: [], pid: 4, backend: 'python',
      supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
      agent: { kind: 'claude', sessionId: id }, terminalChat: true,
    }
    return act(() => root.render(<TooltipProvider>
      <TerminalChatPane key={id} agent="claude" targetId="host" info={info} sessionId={id} projectCwd={info.cwd}
        visible focused ready ptyWritable screenSeq={screenSeq} screen={screen} onShowTerminal={showTerminal} />
    </TooltipProvider>))
  }
  try {
    await render('review-a')
    expect(host.textContent).toContain('正文 review-a')
    await render('review-b')
    expect(host.textContent).toContain('正文 review-b')
    expect(host.textContent).not.toContain('正文 review-a')
    await render('review-c')
    expect(host.textContent).toContain('正文 review-c')
    expect(host.textContent).not.toContain('正文 review-b')

    await render('review-a')
    await act(() => vi.advanceTimersByTimeAsync(500))
    expect(host.textContent).toContain('正文 review-a')
    expect(host.textContent).not.toMatch(/正文 review-[bc]/)
    expect(host.querySelector('.qn-terminal-history-loading')).toBeNull()
    expect(call).toHaveBeenCalledWith('server.req', expect.objectContaining({
      method: 'term.chatRead', params: expect.objectContaining({ sessionId: 'review-a', after: 'review-a-cursor' }),
    }))
    await act(() => finishRead({
      entries: [{ kind: 'assistant', id: 'reply-a', text: '返回后的回复' }],
      after: 'reply-a-cursor', writable: false, revision: '1',
    }))
    expect(host.textContent).toContain('正文 review-a')
    expect(host.textContent).toContain('返回后的回复')
  } finally {
    await act(() => root.unmount())
    call.mockRestore()
    host.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it.each([[false, false], [true, false], [false, true], [true, true]])(
  '已粘贴的消息只允许继续原文，手写草稿可暂存后发送新消息（侧聊 %s，手写 %s）', async (compact, manual) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'pasted', cwd: '/work', shell: 'claude', args: [], pid: 4, backend: 'python',
    supportsResize: true, alive: true, lastSeq: 0, cols: 104, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'pasted' }, terminalChat: true,
  }
  const text = '> /branch 没有参数。\n按推荐实施'
  const send = vi.fn().mockResolvedValue(true)
  chat.create.mockImplementationOnce((_rpc, _screen, push) => ({
    start: () => push({ items: [], loading: false, hasEarlier: false, sending: false, working: false,
      blocked: false, writable: false, error: null, notice: null, resumeText: manual ? undefined : text, canStashPrompt: manual, tokenUsage: null,
      skills: [{ name: 'commit-push', description: '', scope: 'user' }] }),
    send, dispose() {},
  }))
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalChatPane agent="claude" targetId="host" info={info} sessionId="pasted" projectCwd={info.cwd}
        compact={compact} visible focused ready ptyWritable screenSeq={() => 0} screen={() => []} onShowTerminal={vi.fn()} />
    </TooltipProvider>))
    const field = host.querySelector<HTMLTextAreaElement>('.qn-composer-editor textarea')!
    const type = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const button = () => host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!
    await type('/model opus')
    expect(button().disabled).toBe(true)
    await type(text + '改')
    expect(button().disabled).toBe(!manual)
    if (!manual) await type(text)
    expect(button().disabled).toBe(false)
    await act(() => button().click())
    expect(send).toHaveBeenCalledExactlyOnceWith(manual ? text + '改' : text, undefined, expect.any(Function))
    expect(field.value).toBe('')
    await type('/commit-push all    打包')
    expect(button().disabled).toBe(!manual)
    if (manual) {
      await act(() => button().click())
      expect(send).toHaveBeenLastCalledWith('/commit-push all    打包', undefined, expect.any(Function))
      expect(field.value).toBe('')
    }
    await type('保留输入框草稿')
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label*="上下文"], button[aria-label*="用量"]')!.click())
    const compactButton = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((item) => item.textContent === '压缩对话')!
    expect(compactButton.disabled).toBe(!manual)
    if (manual) {
      await act(() => compactButton.click())
      expect(send).toHaveBeenLastCalledWith('/compact')
    }
    expect(field.value).toBe('保留输入框草稿')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it.each(['按推荐实施', '/commit-push all'])('暂时读不到终端输入框时仍可点击发送，失败后可再次点击（%s）', async (text) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'attempt', cwd: '/work', shell: 'claude', args: [], pid: 4, backend: 'python',
    supportsResize: true, alive: true, lastSeq: 0, cols: 104, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'attempt' }, terminalChat: true,
  }
  const send = vi.fn().mockResolvedValue(false)
  chat.create.mockImplementationOnce((_rpc, _screen, push) => ({
    start: () => push({ items: [], loading: false, hasEarlier: false, sending: false, working: false, blocked: false,
      writable: false, canAttempt: true, error: null, notice: null, tokenUsage: null,
      skills: [{ name: 'commit-push', description: '', scope: 'user' }] }),
    send, dispose() {},
  }))
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalChatPane agent="claude" targetId="host" info={info} sessionId="attempt" projectCwd={info.cwd}
        visible focused ready ptyWritable screenSeq={() => 0} screen={() => []} onShowTerminal={vi.fn()} />
    </TooltipProvider>))
    const field = host.querySelector<HTMLTextAreaElement>('.qn-composer-editor textarea')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, text)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    for (const times of [1, 2]) {
      const button = host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!
      expect(button.disabled).toBe(false)
      await act(() => button.click())
      expect(send).toHaveBeenCalledTimes(times)
      expect(field.value).toBe(text)
    }
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('终端聊天翻页后保留阅读位置，引用和评论只随普通消息发送，迟到回执不覆盖新草稿', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const originalRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [new DOMRect(40, 100, 140, 20)] })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'history', cwd: '/work', shell: '/bin/sh', args: [], pid: 4,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'one' }, terminalChat: true,
  }
  const state: TerminalChatState = {
    items: [{ kind: 'agent', id: 'reply', text: '**原文**', streaming: false }],
    loading: false, hasEarlier: true, sending: false, working: false, blocked: false, writable: true,
    error: null, notice: null,
  }
  const send = vi.fn(async (_text: string, _images?: string[], _confirm?: () => void) => false)
  const earlier = vi.fn<() => Promise<void>>()
  chat.create.mockImplementationOnce((_rpc, _screen, receive: (next: TerminalChatState) => void) => {
    chat.state = receive
    return { start: () => receive(state), send, earlier, dispose: vi.fn() }
  })
  const button = (label: string) => [...host.querySelectorAll('button')]
    .find((element) => element.getAttribute('aria-label') === label || element.textContent?.trim() === label)!
  const press = (label: string) => act(() => button(label).click())
  try {
    await act(() => root.render(
      <TooltipProvider>
        <TerminalChatPane agent="claude" targetId="host" info={info} sessionId="one" projectCwd={info.cwd}
          visible focused ready ptyWritable screenSeq={() => 0} screen={() => []} onShowTerminal={vi.fn()} />
      </TooltipProvider>,
    ))
    const field = host.querySelector<HTMLElement>('.cm-content')!
    const editor = EditorView.findFromDOM(field)!
    const type = (insert: string) => act(() => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert } }))
    const scroll = host.querySelector<HTMLElement>('[aria-label="聊天记录"]')!
    const row = host.querySelector<HTMLElement>('[data-chat-entry="reply"]')!
    // 内容不足一屏时自动补读，期间不显示翻页按钮。
    Object.defineProperties(scroll, { clientWidth: { value: 480 }, clientHeight: { value: 300 }, scrollHeight: { value: 300, configurable: true } })
    let filled!: () => void
    earlier.mockImplementationOnce(() => new Promise<void>((resolve) => { filled = resolve }))
    await act(() => chat.state?.({ ...state, historyBefore: 'page' }))
    expect(earlier).toHaveBeenCalledOnce()
    expect(button('查看更早消息')).toBeUndefined()
    Object.defineProperty(scroll, 'scrollHeight', { value: 820 })
    await act(() => filled())
    expect(button('查看更早消息')).toBeDefined()
    earlier.mockClear()
    // 新页实际挂载后才会挤动旧消息，收到 RPC 回包时 DOM 仍保留原位置。
    row.getBoundingClientRect = () => new DOMRect(0, host.querySelector('[data-chat-entry="older"]') ? 402 : 52, 320, 100)
    let finish!: () => void
    earlier.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve }))
    await press('查看更早消息')
    expect(button('正在加载更早消息…').disabled).toBe(true)
    await act(() => {
      chat.state?.({ ...state, hasEarlier: false, items: [
        { kind: 'user', text: '上一页', id: 'older', sentAt: Date.parse('2026-12-12T15:18:13Z') },
        { kind: 'reasoning', id: 'think', summary: '检查历史', streaming: false },
        { kind: 'agent', text: '已完成', id: 'first-reply', streaming: false, completedAtMs: Date.parse('2026-12-12T15:20:00Z') },
        { kind: 'user', text: '下一轮', id: 'next' },
        ...state.items,
      ] })
      finish()
    })
    const workSummary = host.querySelector('[data-chat-entry="work-think"] summary')
    expect(workSummary?.textContent).toContain('工作了 1m 47s')
    expect(workSummary?.querySelector('time')).toBeNull()
    expect(host.querySelector('[data-chat-entry="first-reply"] time')?.getAttribute('datetime')).toBe('2026-12-12T15:20:00.000Z')
    expect(scroll.scrollTop).toBe(350)
    expect(button('回到底部')).toBeDefined()
    const source = row.querySelector('strong')!
    for (let element: HTMLElement | null = source; element && element !== scroll; element = element.parentElement) {
      element.style.overflowX = element.style.overflowY = 'visible'
    }
    const selection = document.createRange()
    selection.selectNodeContents(source)
    document.getSelection()!.removeAllRanges()
    document.getSelection()!.addRange(selection)
    await act(() => source.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))
    expect(button('在侧边聊天中提问')).toBeUndefined()
    await press('批注')
    const comment = host.querySelector<HTMLTextAreaElement>('[data-qn-selection] textarea')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(comment, '请解释')
      comment.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(() => comment.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(document.activeElement).toBe(field)
    expect(button('发送').disabled).toBe(false)
    expect(send).not.toHaveBeenCalled()
    await type('具体原因')
    let deliver!: (sent: boolean) => void
    send.mockImplementationOnce(() => new Promise<boolean>((resolve) => { deliver = resolve }))
    await press('发送')
    expect(send).toHaveBeenCalledExactlyOnceWith('> 原文\n请解释\n\n具体原因', undefined, expect.any(Function))
    // 与普通对话一致，发送中正文和注释立即移出输入框；未确认送达后放回。
    expect(editor.state.doc.toString()).toBe('')
    expect(host.querySelector('[aria-label="引用上下文"]')).toBeNull()
    await act(() => deliver(false))
    expect(editor.state.doc.toString()).toBe('具体原因')
    expect(host.querySelector('[aria-label="引用上下文"]')?.textContent).toContain('请解释')
    await type('新草稿')
    await act(() => send.mock.calls[0]![2]!())
    expect(editor.state.doc.toString()).toBe('新草稿')
    expect(host.querySelector('[aria-label="引用上下文"]')?.textContent).toContain('请解释')
    await type('')
    await press('发送')
    expect(send).toHaveBeenLastCalledWith('> 原文\n请解释', undefined, expect.any(Function))
    await act(() => send.mock.calls[1]![2]!())
    expect(host.querySelector('[aria-label="引用上下文"]')).toBeNull()
    expect(scroll.scrollTop).toBe(350)
    expect(host.querySelectorAll('[data-turn-position]')).toHaveLength(2)
    const first = host.querySelector<HTMLElement>('[data-turn-anchor="older"]')!
    first.getBoundingClientRect = () => new DOMRect(0, -300, 320, 100)
    await press('跳转到第 1 轮，上一页')
    expect(scroll.scrollTop).toBe(38)
    await press('回到底部')
    expect(scroll.scrollTop).toBe(520)
    expect(send).toHaveBeenCalledTimes(2)
  } finally {
    await act(() => root.unmount())
    host.remove()
    document.getSelection()?.removeAllRanges()
    if (originalRects) Object.defineProperty(Range.prototype, 'getClientRects', originalRects)
    else Reflect.deleteProperty(Range.prototype, 'getClientRects')
    vi.unstubAllGlobals()
  }
})

it('单窗终端新聊天复用项目欢迎页，跳过本会话，历史和工作状态优先显示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const actions = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const codex = useCodex.getState()
  const targets = useTargets.getState()
  const projects = useProjects.getState()
  const targetId = 'host'
  const cwd = '/work'
  const info: TermInfo = {
    termId: 'welcome', cwd, shell: '/bin/sh', args: [], pid: 1,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'new' }, terminalChat: true,
  }
  const threads = (['claude', 'codex', 'pi', 'claude'] as const).map((agent, index) => ({
    agent, id: index < 2 ? 'new' : String(index), title: '会话' + index, preview: '', cwd, updatedAt: Date.now() - index * 1000,
  }))
  const openThread = vi.fn(async () => {})
  const welcome = { onConnect: vi.fn(), onAddTarget: vi.fn() }
  useTargets.setState({ selectedId: targetId, states: { host: { id: targetId, state: 'ready' } } })
  useProjects.setState({ selectedId: 'p', projects: [{ id: 'p', name: '项目甲', path: cwd, targetId, trusted: true, lastOpenedAt: 0 }] })
  useCodex.setState({ currentTargetId: targetId, currentCwd: cwd, openThread,
    threadLists: { [threadListKey({ targetId, cwd })]: { targetId, cwd, threads, loading: false, error: null } } })
  const empty: TerminalChatState = {
    items: [], loading: false, hasEarlier: false, sending: false, working: false, blocked: false,
    writable: true, error: null, notice: null,
  }
  chat.create.mockImplementationOnce((_rpc, _screen, receive) => {
    chat.state = receive
    return { start: chat.start, dispose: chat.dispose }
  })
  const update = (patch: Partial<TerminalChatState>) => act(() => chat.state?.({ ...empty, ...patch }))
  const press = (label: string) => act(() => [...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === label)!.click())
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalView targetId={targetId} cwd={cwd} info={info} ready visible actionsHost={actions} welcome={welcome} />
    </TooltipProvider>))
    await press('聊天')
    expect(host.textContent).not.toContain('开始构建')
    const scroll = host.querySelector<HTMLElement>('[aria-label="聊天记录"]')!
    Object.defineProperties(scroll, { clientHeight: { value: 260 }, scrollHeight: { value: 480 } })
    scroll.scrollTop = 70
    await update({})
    expect(scroll.scrollTop).toBe(0)
    await act(() => scroll.dispatchEvent(new Event('scroll')))
    expect(host.querySelector('[aria-label="回到底部"]')).toBeNull()
    expect(host.textContent).toContain('开始构建')
    expect(host.querySelector('[data-qn-tip="/work"]')?.textContent).toBe('项目甲')
    const recent = host.querySelectorAll<HTMLButtonElement>('nav[aria-label="最近对话"] button')
    expect([...recent].map((button) => button.textContent?.slice(0, 3))).toEqual(['会话1', '会话2', '会话3'])
    await act(() => recent[0]!.click())
    expect(openThread).toHaveBeenCalledWith('new', 'codex')
    await press('项目在另一台电脑或服务器上？连接它')
    expect(welcome.onAddTarget).toHaveBeenCalledOnce()
    await press('双窗')
    expect(host.textContent).not.toContain('开始构建')
    await press('聊天')
    expect(host.textContent).toContain('开始构建')
    for (const patch of [{ hasEarlier: true }, { working: true }, { blocked: true }, { error: '读取失败' }]) {
      await update(patch)
      expect(host.textContent).not.toContain('开始构建')
    }
    await update({})
    await update({ items: [{ kind: 'user', text: '第一条消息', id: 'one' }] })
    expect(scroll.scrollTop).toBe(scroll.scrollHeight - scroll.clientHeight)
    expect(host.textContent).toContain('第一条消息')
    expect(host.textContent).not.toContain('开始构建')
  } finally {
    await act(() => root.unmount())
    useCodex.setState(codex)
    useTargets.setState(targets)
    useProjects.setState(projects)
    host.remove()
    actions.remove()
    vi.unstubAllGlobals()
  }
})

it('双窗复用原终端，按焦点接收引用，调整大小和前往终端都保留聊天', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  type Resize = (entries: { contentRect: { width: number; height: number } }[]) => void
  const observers = new Map<Element, Resize>()
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: Resize) {}
    observe(element: Element) { observers.set(element, this.callback) }
    unobserve() {}
    disconnect() {}
  })
  const host = document.body.appendChild(document.createElement('div'))
  const actions = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'dual', cwd: '/work', shell: '/bin/sh', args: [], pid: 1,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'dual-session' }, terminalChat: true,
  }
  const press = (label: string) => act(() => [...document.querySelectorAll('button')].find((button) => button.textContent === label)!.click())
  chat.create.mockClear().mockImplementationOnce((_rpc, _screen, receive) => {
    chat.state = receive
    return { start: chat.start, setVisible: chat.setVisible, dispose: chat.dispose }
  })
  session.fillText.mockClear()
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalView targetId="host" cwd={info.cwd} info={info} ready visible actionsHost={actions} />
    </TooltipProvider>))
    const raw = host.querySelector<HTMLTextAreaElement>('[aria-label="终端输入"]')!
    await press('双窗')
    const input = host.querySelector<HTMLTextAreaElement>('.qn-composer-editor textarea')!
    expect(document.activeElement).toBe(input)
    expect(raw.closest('[inert]')).toBeNull()
    expect(input.closest('[inert]')).toBeNull()
    expect(session.setInteractive).toHaveBeenLastCalledWith(true)
    await act(() => { addProjectTerminalQuote('host', '/work', '聊天引用') })
    expect(input.value).toContain('聊天引用')
    expect(session.fillText).not.toHaveBeenCalled()

    const handle = host.querySelector<HTMLElement>('[aria-label="调整分屏大小"]')!
    const resize = observers.get(handle.parentElement!.parentElement!)!
    await act(() => resize([{ contentRect: { width: 1000, height: 700 } }]))
    expect(handle.getAttribute('aria-orientation')).toBe('vertical')
    await act(() => handle.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' })))
    expect(handle.getAttribute('aria-valuenow')).toBe('510')
    await act(() => handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
    expect(handle.getAttribute('aria-valuenow')).toBe('500')
    await act(() => resize([{ contentRect: { width: 580, height: 700 } }]))
    expect(handle.getAttribute('aria-orientation')).toBe('horizontal')
    expect(handle.getAttribute('aria-valuenow')).toBe('350')

    const guiding: TerminalChatState = { items: [], loading: false, hasEarlier: false, sending: false,
      working: true, blocked: false, writable: true, error: null, notice: null }
    const steer = { kind: 'user', id: 'steer-preview', text: '优化平台侧', pending: true } as const
    const steerRow = () => host.querySelector('[data-chat-entry="steer-preview"]')
    await act(() => chat.state?.({ ...guiding, sending: true, delivery: 'sending', submission: { item: steer } }))
    expect(steerRow()?.textContent).toContain(steer.text)
    await act(() => chat.state?.({ ...guiding, delivery: 'queued', confirmedSteers: [{ item: { ...steer, pending: false } }] }))
    expect(steerRow()?.textContent).toContain(steer.text)
    expect(raw.closest('[inert]')).toBeNull()
    await act(() => chat.state?.({ ...guiding, items: [{ ...steer, id: 'steer-echo', pending: false }] }))
    expect(steerRow()).toBeNull()
    expect(host.querySelector('[data-chat-entry="steer-echo"]')?.textContent).toContain(steer.text)

    await act(() => chat.state?.({
      items: [], loading: false, hasEarlier: false, sending: false, working: true, blocked: true,
      writable: true, error: null, notice: null,
    }))
    await press('前往终端')
    expect(document.activeElement).toBe(raw)
    expect(actions.querySelector('[aria-pressed="true"]')?.textContent).toBe('双窗')
    expect(host.textContent).not.toContain('收起终端')
    await act(() => { addProjectTerminalQuote('host', '/work', '终端引用') })
    expect(session.fillText).toHaveBeenCalledExactlyOnceWith('> 终端引用')
    expect(input.value).not.toContain('终端引用')
    await press('终端')
    expect(input.closest('[inert]')).not.toBeNull()
    await press('双窗')
    expect(document.activeElement).toBe(input)
    expect(input.value).toContain('聊天引用')
    await press('聊天')
    expect(raw.closest('[inert]')).not.toBeNull()
    expect(handle.isConnected).toBe(false)
    expect(chat.create).toHaveBeenCalledOnce()
  } finally {
    await act(() => root.unmount())
    host.remove()
    actions.remove()
    vi.unstubAllGlobals()
  }
})

it.each([false, true])('CLI 原生提示在输入框附近显示（紧凑侧聊 %s）', async (compact) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'input-hints', cwd: '/work', shell: '/bin/sh', args: [], pid: 4,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'one' }, terminalChat: true,
  }
  const state: TerminalChatState = {
    items: [{ kind: 'user', id: 'u', text: '问题' }], inputHints: ['※ Tip: 用 /memory 编辑 CLAUDE.md'],
    loading: false, hasEarlier: false, sending: false, working: false, blocked: false, writable: true,
    error: null, notice: null,
  }
  chat.create.mockImplementationOnce((_rpc, _screen, receive) => ({ start: () => receive(state), dispose: vi.fn() }))
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalChatPane agent="claude" targetId="host" info={info} sessionId="one" projectCwd={info.cwd}
        visible focused ready ptyWritable screenSeq={() => 0} screen={() => []} onShowTerminal={() => {}} compact={compact} />
    </TooltipProvider>))
    expect(host.textContent).toContain('※ Tip: 用 /memory 编辑 CLAUDE.md')
  } finally {
    await act(() => root.unmount())
    host.remove()
  }
})

it.each([false, true])('终端历史编辑和继续保留输入框，回退只打开菜单，分支从当前会话新建（紧凑视图 %s）', async (compact) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: `history-actions-${compact}`, cwd: '/work', shell: '/bin/sh', args: [], pid: 4,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'one' }, terminalChat: true,
  }
  const state: TerminalChatState = {
    items: [{ kind: 'user', id: 'u', text: '原始问题' }], rewindPicker: true,
    history: { hasUser: true, editable: new Set(['u']), interruptedUserId: 'u' },
    loading: false, hasEarlier: false, sending: false, working: false, blocked: false, writable: true,
    error: null, notice: null,
  }
  const send = vi.fn().mockResolvedValue(true)
  const resend = vi.fn().mockResolvedValue(true)
  let publish!: (state: TerminalChatState) => void
  const onTerminal = vi.fn()
  const onHandleHere = vi.fn()
  const open = vi.spyOn(useTerminalDock.getState(), 'openNew').mockImplementation(() => {})
  chat.create.mockImplementationOnce((_rpc, _screen, receive) => ({
    start: () => { publish = receive; receive(state) }, send, resend, dispose: vi.fn(),
  }))
  const press = (label: string) => act(() => [...document.querySelectorAll('button')]
    .find((element) => element.getAttribute('aria-label') === label || element.textContent?.trim() === label)!.click())
  const type = (field: HTMLTextAreaElement, text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, text)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const edit = () => host.querySelector<HTMLTextAreaElement>('[aria-label="编辑已发送的消息"]')
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalChatPane agent="claude" targetId="host" info={info} sessionId="one" projectCwd={info.cwd} compact={compact}
        visible focused ready ptyWritable screenSeq={() => 0} screen={() => []} onShowTerminal={onTerminal} onHandleHere={onHandleHere} />
    </TooltipProvider>))
    const input = host.querySelector<HTMLTextAreaElement>('.qn-composer-editor textarea')!
    const composerContinue = () => host.querySelector<HTMLButtonElement>('.qn-composer-surface button[aria-label="继续"]')
    expect(composerContinue()?.disabled).toBe(false)
    await act(() => composerContinue()!.click())
    expect(send).toHaveBeenCalledExactlyOnceWith('继续')
    send.mockClear()
    await type(input, '未发送的草稿')
    expect(composerContinue()).toBeNull()
    await press('继续')
    expect(send).toHaveBeenCalledExactlyOnceWith('继续')
    await press('编辑消息')
    expect(edit()?.value).toBe('原始问题')
    expect(host.textContent).toContain('当前终端无法自动回退')
    await press('重新发送')
    expect(send).toHaveBeenCalledOnce()
    expect(resend).not.toHaveBeenCalled()
    await act(() => publish({ ...state, canRewindTo: true }))
    await type(edit()!, '/login')
    await press('重新发送')
    expect(send).toHaveBeenCalledOnce()
    expect(edit()?.value).toBe('/login')
    await type(edit()!, '修改后')
    await press('打开回退菜单')
    expect(send).toHaveBeenLastCalledWith('/rewind')
    expect(onHandleHere).toHaveBeenCalledOnce()
    expect(onTerminal).not.toHaveBeenCalled()
    expect(edit()?.value).toBe('修改后')
    expect(input.value).toBe('未发送的草稿')
    resend.mockResolvedValueOnce(false)
    await press('重新发送')
    expect(resend).toHaveBeenLastCalledWith('u', '修改后', undefined, expect.any(Function), undefined)
    const late = resend.mock.calls.at(-1)![3]
    await type(edit()!, '收到迟到的回执前已修改')
    await act(() => late())
    expect(edit()?.value).toBe('收到迟到的回执前已修改')
    await press('重新发送')
    expect(edit()).toBeNull()
    expect(input.value).toBe('未发送的草稿')
    const actions = host.querySelector<HTMLButtonElement>('button[aria-label="对话操作"]')!
    const select = async (label: string) => {
      await act(() => actions.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
      const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((element) => element.textContent?.trim() === label)
      expect(item).toBeDefined()
      await act(() => item!.click())
    }
    expect(host.querySelector('[aria-label="分支与回退"]')).toBeNull()
    await select('打开回退菜单')
    expect(send).toHaveBeenLastCalledWith('/rewind')
    expect(onHandleHere).toHaveBeenCalledTimes(2)
    expect(input.value).toBe('未发送的草稿')
    await select('创建分支对话')
    expect(open).toHaveBeenCalledExactlyOnceWith({ targetId: 'host', cwd: '/work', agent: { kind: 'claude', from: 'one', fork: true } })
  } finally {
    await act(() => root.unmount())
    host.remove()
    open.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('终端聊天从较早的回复新建分支时只继承到该回复', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'older-reply', cwd: '/work', shell: '/bin/sh', args: [], pid: 4,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'source' }, terminalChat: true,
  }
  const forkAt = '10000000-0000-4000-8000-000000000000'
  const open = vi.spyOn(useTerminalDock.getState(), 'openNew').mockImplementation(() => {})
  chat.create.mockImplementationOnce((_rpc, _screen, receive) => ({
    start: () => receive({
      items: [
        { kind: 'user', id: 'u1', text: '旧问题' }, { kind: 'agent', id: forkAt + ':block:0', text: '旧回复' },
        { kind: 'user', id: 'u2', text: '问题' }, { kind: 'agent', id: 'a2', text: '最近回复' },
      ],
      forkFromReply: true, history: { hasUser: true, editable: new Set() }, loading: false, hasEarlier: false, sending: false,
      working: false, blocked: false, writable: true, error: null, notice: null,
    }),
    dispose: vi.fn(),
  }))
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalChatPane agent="claude" targetId="host" info={info} sessionId="source" projectCwd={info.cwd}
        visible focused ready ptyWritable screenSeq={() => 0} screen={() => []} onShowTerminal={() => {}} />
    </TooltipProvider>))
    await act(() => host.querySelector(`[data-chat-item="${forkAt}:block:0"] button[aria-label="更多操作"]`)!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    await act(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === '新建对话继续')!.click())
    expect(open).toHaveBeenCalledExactlyOnceWith({
      targetId: 'host', cwd: '/work', agent: { kind: 'claude', from: 'source', fork: true, forkAt }, initialView: 'chat',
    })
  } finally {
    await act(() => root.unmount())
    host.remove()
    open.mockRestore()
    vi.unstubAllGlobals()
  }
})

it.each([false, true])('终端聊天从最近已完成回复继续到新分支（紧凑视图 %s）', async (compact) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'reply-actions', cwd: '/work', shell: '/bin/sh', args: [], pid: 4,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'source' }, terminalChat: true,
  }
  const open = vi.spyOn(useTerminalDock.getState(), 'openNew').mockImplementation(() => {})
  chat.create.mockImplementationOnce((_rpc, _screen, receive) => ({
    start: () => receive({
      items: [
        { kind: 'user', id: 'u1', text: '旧问题' }, { kind: 'agent', id: 'a1', text: '旧回复' },
        { kind: 'user', id: 'u2', text: '问题' }, { kind: 'agent', id: 'a2', text: '最近完成的回复', model: 'claude-opus-5-5' },
        { kind: 'user', id: 'u3', text: '新问题' }, { kind: 'agent', id: 'a3', text: '运行中的进度说明' },
      ],
      history: { hasUser: true, editable: new Set() }, loading: false, hasEarlier: false, sending: false,
      working: true, blocked: false, writable: true, error: null, notice: null,
    }),
    dispose: vi.fn(),
  }))
  const openMenu = (id: string) => act(() => host.querySelector(`[data-chat-item="${id}"] button[aria-label="更多操作"]`)!
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
  const action = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .find((item) => item.textContent === '新建对话继续')
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalChatPane agent="claude" targetId="host" info={info} sessionId="source" projectCwd={info.cwd}
        visible focused ready ptyWritable screenSeq={() => 0} screen={() => []} onShowTerminal={() => {}} compact={compact} />
    </TooltipProvider>))
    await act(() => host.querySelector<HTMLButtonElement>('[data-chat-item="a2"] button[aria-label="回复这条消息"]')!.click())
    expect(host.querySelector('button[aria-label="取消回复"]')?.parentElement?.textContent).toBe('回复最近完成的回复')
    await act(() => vi.waitFor(() => expect(document.activeElement?.matches('textarea[aria-label^="和 "]')).toBe(true)))
    for (const id of ['a1', 'a3']) {
      await openMenu(id)
      expect(action()).toBeUndefined()
      await act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    }
    await openMenu('a2')
    expect(document.querySelector('[role="menu"]')?.textContent).toContain('回复模型：Opus 5.5')
    await act(() => action()!.click())
    expect(open).toHaveBeenCalledExactlyOnceWith({
      targetId: 'host', cwd: '/work', agent: { kind: 'claude', from: 'source', fork: true }, initialView: 'chat',
    })
  } finally {
    await act(() => root.unmount())
    host.remove()
    open.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('恢复桌面终端草稿时从原目标读取图片，预览不影响迟到的发送回执', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const dialogPrototype = HTMLDialogElement.prototype
  const dialogMethods = Object.getOwnPropertyDescriptors(dialogPrototype)
  Object.defineProperties(dialogPrototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const targetId = 'windows'
  const sessionId = 'image-draft'
  const info: TermInfo = {
    termId: 'draft-pty', cwd: 'D:\\work', shell: 'claude', args: [], pid: 4,
    backend: 'conpty', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId }, terminalChat: true,
  }
  const draftKey = JSON.stringify([targetId, info.termId, sessionId, info.startedAt])
  const path = 'D:\\work\\image.png'
  const missingPath = 'D:\\work\\missing.png'
  const body = '[image.png] 补充 [notes.txt] [missing.png]'
  saveTerminalDraft(draftKey, { text: body, files: [
    { name: 'image.png', path }, { name: 'notes.txt', path: 'D:\\work\\notes.txt' }, { name: 'missing.png', path: missingPath },
  ] })
  let resolveRead!: (value: unknown) => void
  const read = { promise: new Promise<unknown>((done) => { resolveRead = done }), resolve: (value: unknown) => resolveRead(value) }
  const call = vi.spyOn(backend, 'call').mockImplementation(async (_method, params) => {
    if (params && 'method' in params && params.method === 'fs.read') {
      const request = params.params
      if (request && typeof request === 'object' && 'path' in request && request.path === path) return read.promise
    }
    throw new Error('文件不存在')
  })
  const state: TerminalChatState = {
    items: [], loading: false, hasEarlier: false, sending: false, working: false, blocked: false,
    writable: true, error: null, notice: null,
  }
  const send = vi.fn().mockResolvedValue(false)
  chat.create.mockImplementationOnce((_rpc, _screen, receive) => ({
    start: () => receive(state), send, dispose: vi.fn(),
  }))
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
  const input = () => host.querySelector<HTMLTextAreaElement>('.qn-composer-editor textarea')!
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalChatPane agent="claude" targetId={targetId} info={info} sessionId={sessionId} projectCwd={info.cwd}
        visible focused ready ptyWritable screenSeq={() => 0} screen={() => []} onShowTerminal={() => {}} />
    </TooltipProvider>))
    expect(input().value).toBe(body)
    expect(host.textContent).not.toContain('0 B')
    expect(button('查看图片 image.png')).toBeNull()
    await act(() => button('发送').click())
    const [sentText, images, confirm] = send.mock.calls[0]!
    expect(sentText).toContain('@D:/work/notes.txt')
    expect(images).toEqual([path, missingPath])

    const content = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRQsAAAAASUVORK5CYII='
    await act(() => read.resolve({ content, encoding: 'base64', truncated: false, size: 68 }))
    const calls = call.mock.calls.filter(([method, params]) => method === 'server.req' && params && 'method' in params && params.method === 'fs.read')
    expect(calls).toEqual([path, missingPath].map((path) => ['server.req', {
      targetId, method: 'fs.read', params: { path, encoding: 'base64', length: expect.any(Number) },
    }]))
    expect(button('查看图片 image.png').querySelector('img')?.getAttribute('src')).toBe(`data:image/png;base64,${content}`)
    expect(button('打开附件 missing.png')).toBeTruthy()
    expect(host.textContent).not.toContain('0 B')
    const reference = host.querySelector<HTMLElement>('[role="button"][aria-label="预览 image.png"]')!
    await act(() => reference.click())
    const dialog = host.querySelector<HTMLDialogElement>('dialog[open][aria-label="图片预览 image.png"]')
    expect(dialog).toBeTruthy()
    await act(() => confirm())
    expect(input().value).toBe('')
  } finally {
    await act(() => root.unmount())
    host.remove()
    call.mockRestore()
    for (const method of ['showModal', 'close'] as const) {
      if (dialogMethods[method]) Object.defineProperty(dialogPrototype, method, dialogMethods[method])
      else Reflect.deleteProperty(dialogPrototype, method)
    }
    vi.unstubAllGlobals()
  }
  expect(loadTerminalDraft(draftKey)).toBeUndefined()
})

it.each(['切回后', '切回前', '切回并改稿'])('发送途中切走对话，%s收到送达确认时只清除未改动的原稿', async (scenario) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'switch-away', cwd: '/work', shell: 'claude', args: [], pid: 4,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'one' }, terminalChat: true,
  }
  const draftKey = (id: string) => JSON.stringify(['host', info.termId, id, info.startedAt])
  saveTerminalDraft(draftKey('one'), { text: '[image.png] 优化UI', files: [{ name: 'image.png', path: '/work/image.png' }] })
  const state: TerminalChatState = {
    items: [], loading: false, hasEarlier: false, sending: false, working: false, blocked: false,
    writable: true, error: null, notice: null,
  }
  let finish!: (sent: boolean) => void
  const send = vi.fn((_text: string, _images?: string[], _confirm?: () => void) => new Promise<boolean>((resolve) => { finish = resolve }))
  chat.create.mockImplementation((_rpc, _screen, receive) => ({ start: () => receive(state), send, dispose: vi.fn() }))
  const screen = () => []
  const render = (id: string) => act(() => root.render(<TooltipProvider>
    <TerminalChatPane key={id} agent="claude" targetId="host" info={info} sessionId={id} projectCwd={info.cwd}
      visible focused ready ptyWritable screenSeq={() => 0} screen={screen} onShowTerminal={vi.fn()} />
  </TooltipProvider>))
  const input = () => host.querySelector<HTMLTextAreaElement>('.qn-composer-editor textarea')!
  try {
    await render('one')
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click())
    expect(input().value).toBe('')
    const confirm = send.mock.calls[0]![2]!
    await render('two')
    // 控制器随面板销毁，本次发送以未确认结束，原稿先写回该会话。
    await act(() => finish(false))
    expect(loadTerminalDraft(draftKey('one'))?.text).toBe('[image.png] 优化UI')
    if (scenario === '切回前') await act(() => confirm())
    await render('one')
    if (scenario === '切回前') return expect(input().value).toBe('')
    expect(input().value).toBe('[image.png] 优化UI')
    if (scenario === '切回并改稿') {
      await act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), '[image.png] 优化UI 再改')
        input().dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    await act(() => confirm())
    const left = scenario === '切回并改稿' ? '[image.png] 优化UI 再改' : ''
    expect(input().value).toBe(left)
    await render('two')
    expect(loadTerminalDraft(draftKey('one'))?.text ?? '').toBe(left)
  } finally {
    await act(() => root.unmount())
    host.remove()
    chat.create.mockReset()
    sessionStorage.clear()
    vi.unstubAllGlobals()
  }
})

it('桌面终端聊天发送键排队并保留停止按钮，回到原会话才恢复草稿', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'queue-view', cwd: '/work', shell: 'claude', args: [], pid: 4,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'one' }, terminalChat: true,
  }
  const state: TerminalChatState = {
    items: [], loading: false, hasEarlier: false, sending: false, working: true, blocked: false,
    writable: true, error: null, notice: null, canQueue: true, canSteer: true, canInsert: true,
  }
  const enqueue = vi.fn().mockResolvedValue(true)
  const sendQueuedItem = vi.fn().mockResolvedValue(true)
  const finishQueueEdit = vi.fn().mockResolvedValue(true)
  const queueItems = [{ text: '排队文本', images: [] }, { text: '排队图片', images: ['/work/image.png'] }]
  const send = vi.fn()
  let finishSteer!: (sent: boolean) => void
  const steer = vi.fn((text: string) => {
    publish({ ...state, sending: true, delivery: 'sending', submission: { item: { kind: 'user', id: 'guide', text, pending: true } } })
    return new Promise<boolean>((resolve) => { finishSteer = resolve })
  })
  const insert = vi.fn().mockResolvedValue(true)
  const loadSkills = vi.fn().mockResolvedValue(undefined)
  const initialMode = useRunningSend.getState().preference
  useRunningSend.setState({ preference: 'queue' })
  const screen = () => []
  let publish!: (value: TerminalChatState) => void
  chat.create.mockImplementation((_rpc, _screen, receive) => {
    publish = receive
    return { start: () => receive(state), send, steer, insert, enqueue, sendQueuedItem, finishQueueEdit, loadSkills, dispose: vi.fn(),
      beginQueueEdit: async () => {
        publish({ ...state, queueVersion: 'queued-v2', queueItemDelivery: true, queueItems })
        return 'queued-v2'
      } }
  })
  const render = (id: string) => act(() => root.render(<TooltipProvider>
    <TerminalChatPane key={id} agent="claude" targetId="host" info={info} sessionId={id} projectCwd={info.cwd}
      visible focused ready ptyWritable screenSeq={() => 0} screen={screen} onShowTerminal={vi.fn()} />
  </TooltipProvider>))
  const input = () => host.querySelector<HTMLTextAreaElement>('.qn-composer-editor textarea')!
  const type = (text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), text)
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })
  try {
    await render('one')
    await type('第一条')
    expect(host.querySelector('[aria-label="停止运行"]')).toBeTruthy()
    await act(() => input().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' })))
    expect(enqueue).toHaveBeenCalledExactlyOnceWith('第一条', [])
    expect(send).not.toHaveBeenCalled()
    expect(input().value).toBe('')
    await type('待确认')
    const sendButton = host.querySelector<HTMLButtonElement>('.qn-composer-surface button[aria-label="排队"]')!
    await act(() => sendButton.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    const steerItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.startsWith('引导'))
    expect(steerItem).toBeDefined()
    await act(() => steerItem!.click())
    expect(steer).toHaveBeenCalledWith('待确认', expect.any(Function))
    expect(host.querySelector('[data-chat-entry="guide"]')?.textContent).toContain('待确认')
    expect(input().value).toBe('')
    await act(() => { publish(state); finishSteer(false) })
    expect(input().value).toBe('待确认')
    await render('two')
    expect(input().value).toBe('')
    await render('one')
    expect(input().value).toBe('待确认')
    await act(() => useRunningSend.setState({ preference: 'interrupt' }))
    const immediate = host.querySelector<HTMLButtonElement>('.qn-composer-surface button[aria-label="插入"]')!
    expect(immediate.disabled).toBe(false)
    await act(() => immediate.click())
    expect(insert).toHaveBeenCalledExactlyOnceWith('待确认', expect.any(Function))
    await act(() => publish({ ...state, canSteer: false, canInsert: false }))
    await type('旧版终端走队列')
    await act(() => host.querySelector<HTMLButtonElement>('.qn-composer-surface button[aria-label="排队"]')!.click())
    expect(enqueue).toHaveBeenLastCalledWith('旧版终端走队列', [])

    const queueButton = () => host.querySelector<HTMLButtonElement>('.qn-composer-surface button[aria-label="排队"]')!
    await type('/commit-push all 打包')
    expect(queueButton().disabled).toBe(true)
    await act(() => publish({ ...state, queueSkills: true, skills: [{ name: 'commit-push', scope: 'user', description: '打包' }] }))
    expect(host.querySelector<HTMLButtonElement>('.qn-composer-surface button[aria-label="插入"]')).toBeTruthy()
    expect(queueButton()).toBeNull()
    // 默认插入时技能同样可插入；不可插入时回落到排队。
    await act(() => publish({ ...state, canInsert: false, queueSkills: true, skills: [{ name: 'commit-push', scope: 'user', description: '打包' }] }))
    expect(queueButton().disabled).toBe(false)
    await act(() => queueButton().click())
    expect(enqueue).toHaveBeenLastCalledWith('/commit-push all 打包', [])
    await act(() => publish({ ...state, queueSkills: true, skills: [{ name: 'commit-push', scope: 'user', description: '打包' }] }))
    expect(input().value).toBe('')
    // 正文中段的 / 也要读取并列出技能，选中后仍是普通正文，运行中可直接插入。
    loadSkills.mockClear()
    await type('212  /com')
    expect(loadSkills).toHaveBeenCalledOnce()
    const skillOptions = [...host.querySelectorAll<HTMLElement>('[role="option"]')]
    expect(skillOptions).toHaveLength(1)
    expect(skillOptions[0]!.textContent).toContain('commit-push')
    await act(() => input().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' })))
    expect(input().value).toContain('212  /commit-push')
    // 中段的已知技能名同样显示为标签，路径片段和 Shell 命令除外。
    const skillTag = () => host.querySelector('.qn-composer-mirror [data-inline-code="/commit-push"]')
    expect(skillTag()?.classList.contains('qn-composer-skill-reference')).toBe(true)
    for (const text of ['212 docs/commit-push', '212 /commit-push/a.md', '!ls /commit-push']) {
      await type(text)
      expect(skillTag()).toBeNull()
    }
    await type('212  /commit-push ')
    expect(host.querySelector<HTMLButtonElement>('.qn-composer-surface button[aria-label="插入"]')?.disabled).toBe(false)
    // 旧服务不提供路径时标签不可点击，提供后点击标签打开目标机上的技能文件。
    expect(skillTag()).not.toBeNull()
    expect(skillTag()!.getAttribute('role')).toBeNull()
    const path = '/home/me/.claude/skills/commit-push/SKILL.md'
    await act(() => publish({ ...state, queueSkills: true, skills: [{ name: 'commit-push', scope: 'user', description: '打包', path }] }))
    const opened: OpenRequest[] = []
    const stopOpen = subscribeOpen((request) => { opened.push(request) })
    try {
      await act(() => (skillTag() as HTMLElement).click())
    } finally {
      stopOpen()
    }
    expect(opened).toEqual([expect.objectContaining({ targetId: 'host', path })])
    await type('/permissions')
    expect(queueButton().disabled).toBe(true)
    await act(() => publish({ ...state, queueCompact: true, tokenUsage: null }))
    const usageButton = host.querySelector<HTMLButtonElement>('button[aria-label*="上下文"], button[aria-label*="用量"]')!
    await act(() => usageButton.click())
    const compact = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((item) => item.textContent === '排队压缩')!
    await act(() => compact.click())
    expect(enqueue).toHaveBeenLastCalledWith('/compact')
    expect(input().value).toBe('/permissions')
    await act(() => publish({ ...state, queueCompact: true, queueVersion: 'compact-v1', queueItemDelivery: true, queueItems: [{ text: '/compact', images: [] }] }))
    const compactRow = host.querySelector('[aria-label="发送队列"] li')!
    expect(compactRow.querySelector('code')?.textContent).toBe('/compact')
    expect(compactRow.textContent).not.toMatch(/引导|插入/)

    await act(() => publish({ ...state, writable: false, canAutoQueue: false, canSteer: false, canInsert: false, queuePaused: true }))
    chat.upload.mockResolvedValueOnce({ paths: ['/work/image.png'], skipped: [], pasted: [false], sourceIndices: [0] })
    const files = host.querySelector<HTMLInputElement>('input[type="file"]')!
    Object.defineProperty(files, 'files', { value: [new File(['p'], 'image.png', { type: 'image/png' })] })
    await act(() => files.dispatchEvent(new Event('change', { bubbles: true })))
    await type('[image.png] 补充')
    const queueImage = host.querySelector<HTMLButtonElement>('.qn-composer-surface button[aria-label="排队"]')!
    expect(queueImage.disabled).toBe(false)
    expect(host.querySelector('[aria-label="停止运行"]')).toBeTruthy()
    await act(() => queueImage.click())
    expect(enqueue).toHaveBeenLastCalledWith('[image.png] 补充', ['/work/image.png'])
    expect(input().value).toBe('')

    await act(() => publish({ ...state, queueVersion: 'queued-v1', queueItemDelivery: true, queueItems }))
    await type('保留输入框草稿')
    const rows = host.querySelectorAll('[aria-label="发送队列"] li')
    const action = (index: number, name: string) => [...rows[index]!.querySelectorAll('button')].find((button) => button.textContent === name)!
    await act(() => action(0, '引导').click())
    expect(action(1, '引导').getAttribute('aria-disabled')).toBe('true')
    await act(() => action(1, '引导').click())
    await act(() => action(1, '插入').click())
    expect(sendQueuedItem.mock.calls).toEqual([[0, 'queued-v1', 'steer'], [1, 'queued-v1', 'insert']])
    expect(input().value).toBe('保留输入框草稿')
    const more = rows[0]?.querySelector('[aria-label="更多操作"]')!
    await act(() => more.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    const edit = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.trim() === '重新编辑')!
    await act(() => edit.click())
    expect(input().getAttribute('aria-label')).toBe('排队消息正文')
    expect(input().value).toBe('排队文本')
    expect(input().closest('[data-chat-input-area]')).toBe(host.querySelector('[aria-label="发送队列"]')?.closest('[data-chat-input-area]'))
    await type('修改排队文本')
    chat.upload.mockResolvedValueOnce({ paths: ['/work/shot.png', '/work/log.txt'], skipped: [], sourceIndices: [0, 1] })
    await act(() => {
      const paste = new Event('paste', { bubbles: true, cancelable: true })
      const files = [new File(['p'], 'shot.png', { type: 'image/png' }), new File(['x'], 'log.txt')]
      Object.defineProperty(paste, 'clipboardData', { value: { files, getData: () => '' } })
      input().dispatchEvent(paste)
    })
    expect(input().value).toBe('修改排队文本 [shot.png] [log.txt]')
    const save = [...host.querySelectorAll('button')].find((item) => item.textContent === '保存')!
    await act(() => save.click())
    expect(finishQueueEdit).toHaveBeenCalledExactlyOnceWith([{ text: '修改排队文本 [shot.png] @/work/log.txt', images: ['/work/shot.png'] }, queueItems[1]], 'queued-v2')
    expect(input().value).toBe('保留输入框草稿')
  } finally {
    await act(() => root.unmount())
    useRunningSend.setState({ preference: initialMode })
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('终端聊天长记录按主聊窗口翻页，阅读旧页时可定位到最新提问且不会自动回答', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'long', cwd: '/work', shell: 'claude', args: [], pid: 4,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'one' }, terminalChat: true,
  }
  const state: TerminalChatState = {
    items: Array.from({ length: 245 }, (_, i) => ({ kind: 'user', id: String(i), text: '问题 ' + i })),
    loading: false, hasEarlier: true, historyBefore: 'cursor', sending: false, working: false, blocked: true,
    writable: false, error: null, notice: null,
    decision: { revision: 'pending', kind: 'question', singleChoice: true, title: '确认范围', detail: '如何验证？',
      options: [{ label: '先看测试', value: 'first' }, { label: '先看文档', value: 'second' }] },
  }
  const earlier = vi.fn()
  const respond = vi.fn()
  chat.create.mockImplementationOnce((_rpc, _screen, receive) => ({
    start: () => receive(state), earlier, respond, dispose: vi.fn(),
  }))
  const press = (label: string) => act(() => [...host.querySelectorAll('button')]
    .find((button) => button.textContent?.trim() === label)!.click())
  const rows = () => host.querySelectorAll('[data-chat-entry]')
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalChatPane agent="claude" targetId="host" info={info} sessionId="one" projectCwd={info.cwd}
        visible focused ready ptyWritable screenSeq={() => 0} screen={() => []} onShowTerminal={vi.fn()} />
    </TooltipProvider>))
    expect(rows()).toHaveLength(60)
    expect(host.textContent).toContain('如何验证？')
    for (let page = 0; page < 3; page++) await press('查看更早消息')
    expect(rows()).toHaveLength(180)
    expect(earlier).not.toHaveBeenCalled()
    expect(host.querySelector('[data-question-panel]')?.textContent).toContain('如何验证？')
    expect(host.querySelector('[data-chat-attention^="pending"]')).toBeNull()
    await press('查看较新消息')
    expect(host.textContent).toContain('如何验证？')
    await press('查看更早消息')
    await press('待回答')
    expect(host.querySelector('[data-chat-attention^="pending"]')).toBe(document.activeElement)
    expect(host.textContent).toContain('如何验证？')
    expect(respond).not.toHaveBeenCalled()
    await press('先看文档')
    expect(respond).not.toHaveBeenCalled()
    await press('提交回答')
    expect(respond).toHaveBeenCalledExactlyOnceWith(state.decision, 'second')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('Claude 的信任询问可在聊天里点选，在 QingCode 未信任的项目不提供', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'trust', cwd: '/work', shell: 'claude', args: [], pid: 4,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'one' }, terminalChat: true,
  }
  const state: TerminalChatState = {
    items: [], loading: false, hasEarlier: false, sending: false, working: false, blocked: true, writable: false, error: null, notice: null,
    panel: { kind: 'menu', text: 'Trust this repository?' },
    decision: { revision: 'trust', kind: 'menu', trust: true, title: 'Claude 询问是否信任此仓库', detail: '/main',
      options: [{ label: '信任此仓库', value: 'yes' }, { label: '不信任并退出', value: 'no' }] },
  }
  const respond = vi.fn()
  chat.create.mockImplementationOnce((_rpc, _screen, receive) => ({ start: () => receive(state), respond, dispose: vi.fn() }))
  const option = () => [...host.querySelectorAll('button')].find((button) => button.textContent?.trim() === '信任此仓库')
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalChatPane agent="claude" targetId="host" info={info} sessionId="one" projectCwd={info.cwd}
        visible focused ready ptyWritable screenSeq={() => 0} screen={() => []} onShowTerminal={vi.fn()} />
    </TooltipProvider>))
    await act(() => option()!.click())
    expect(respond).toHaveBeenCalledExactlyOnceWith(state.decision, 'yes')
    await act(() => useProjectTrust.setState({ untrustedByTarget: { host: ['/work'] } }))
    expect(option()).toBeUndefined()
    expect(host.textContent).toContain('Trust this repository?')
  } finally {
    await act(() => root.unmount())
    useProjectTrust.setState({ untrustedByTarget: {} })
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('侧聊预填的引用只填一次，收起再展开不重复，发送后不再出现', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  let root = createRoot(host)
  const info: TermInfo = {
    termId: 'side-seed', cwd: '/work', shell: '/bin/sh', args: [], pid: 7,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'one' }, terminalChat: true,
  }
  const state: TerminalChatState = {
    items: [], loading: false, hasEarlier: false, sending: false, working: false, blocked: false, writable: true,
    error: null, notice: null,
  }
  const send = vi.fn().mockResolvedValue(true)
  chat.create.mockImplementation((_rpc, _screen, receive) => ({ start: () => receive(state), send, dispose: vi.fn() }))
  const seed = { id: 1, text: '', annotations: [{ quote: '引用', comment: '' }] }
  const render = (next: typeof seed) => act(() => root.render(<TooltipProvider>
    <TerminalChatPane agent="claude" targetId="host" info={info} sessionId="one" projectCwd={info.cwd} compact seed={next}
      visible focused ready ptyWritable screenSeq={() => 0} screen={() => []} onShowTerminal={vi.fn()} />
  </TooltipProvider>))
  const reopen = async (next = seed) => {
    await act(() => root.unmount())
    root = createRoot(host)
    await render(next)
  }
  const input = () => host.querySelector<HTMLTextAreaElement>('.qn-composer-editor textarea')!
  const quotes = () => [...host.querySelectorAll<HTMLTextAreaElement>('textarea[aria-label="编辑引用文字"]')].map((item) => item.value)
  try {
    await render(seed)
    // 与普通侧聊一致：引用显示为输入框内的卡片，正文留空。
    expect(quotes()).toEqual(['引用'])
    expect(input().value).toBe('')
    await reopen()
    expect(quotes()).toEqual(['引用'])
    expect(input().value).toBe('')
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), '问题')
      input().dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label^="发送"]')!.click() })
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0]![0]).toBe('> 引用\n\n问题')
    expect(input().value).toBe('')
    expect(quotes()).toEqual([])
    await reopen()
    expect(input().value).toBe('')
    expect(quotes()).toEqual([])
    // 再次引用同一段是新的请求，照常填入，可编辑和移除。
    await reopen({ ...seed, id: 2 })
    expect(quotes()).toEqual(['引用'])
    await act(() => {
      const quote = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑引用文字"]')!
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(quote, '改过的引用')
      quote.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(quotes()).toEqual(['改过的引用'])
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="移除引用 改过的引用"]')!.click())
    expect(quotes()).toEqual([])
  } finally {
    await act(() => root.unmount())
    host.remove()
    chat.create.mockReset()
    vi.unstubAllGlobals()
  }
})

it('「侧边栏继续」的消息等侧聊可写后只自动发送一次，改动过或已有草稿时不代发', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  let root = createRoot(host)
  const info: TermInfo = {
    termId: 'side-send', cwd: '/work', shell: '/bin/sh', args: [], pid: 7,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'one' }, terminalChat: true,
  }
  const booting: TerminalChatState = {
    items: [], loading: false, hasEarlier: false, sending: false, working: false, blocked: false, writable: false,
    starting: true, error: null, notice: null,
  }
  const ready = { ...booting, starting: false, writable: true }
  const send = vi.fn().mockResolvedValue(true)
  const enqueue = vi.fn().mockResolvedValue(true)
  let push!: (next: TerminalChatState) => void
  chat.create.mockImplementation((_rpc, _screen, receive) => {
    push = receive
    return { start: () => receive(booting), send, enqueue, dispose: vi.fn() }
  })
  const screenSeq = () => 0
  const screen = () => []
  const render = (seed: { id: number; text: string; annotations?: { quote: string; comment: string }[]; files?: { name: string; path: string }[]; send?: true }) => act(async () => root.render(<TooltipProvider>
    <TerminalChatPane agent="claude" targetId="host" info={info} sessionId="one" projectCwd={info.cwd} compact seed={seed}
      visible focused ready ptyWritable screenSeq={screenSeq} screen={screen} onShowTerminal={vi.fn()} />
  </TooltipProvider>))
  const input = () => host.querySelector<HTMLTextAreaElement>('.qn-composer-editor textarea')!
  const type = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), value)
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })
  try {
    const first = { id: 11, text: '接着在侧边聊', send: true as const }
    await render(first)
    expect(input().value).toBe('接着在侧边聊')
    expect(send).not.toHaveBeenCalled()
    // 启动期间收起再展开，仍接着等。
    await act(() => root.unmount())
    root = createRoot(host)
    await render(first)
    await act(async () => push(ready))
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0]![0]).toBe('接着在侧边聊')
    expect(input().value).toBe('')
    await act(async () => push({ ...ready, items: [] }))
    expect(send).toHaveBeenCalledOnce()

    // 侧聊正在运行时加入它的队列。
    await act(async () => push({ ...ready, working: true, canQueue: true }))
    await render({ id: 12, text: '运行中追加', send: true })
    expect(enqueue).toHaveBeenCalledExactlyOnceWith('运行中追加', [])
    expect(input().value).toBe('')

    // 带图的消息连同图片一起发出。
    await act(async () => push(ready))
    await render({ id: 16, text: '[shot.png] 看这张图', files: [{ name: 'shot.png', path: '/tmp/shot.png' }], send: true })
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1]![0]).toContain('看这张图')
    expect(send.mock.calls[1]![1]).toEqual(['/tmp/shot.png'])
    expect(input().value).toBe('')

    // 等待期间改动过正文，改由用户确认。
    await act(async () => push(booting))
    await render({ id: 13, text: '第三条', send: true })
    await type('第三条，补充')
    await act(async () => push(ready))
    expect(input().value).toBe('第三条，补充')
    // 已有草稿时只追加。
    await render({ id: 14, text: '第四条', send: true })
    expect(input().value).toContain('第四条')
    await type('')
    // 划词引用只预填。
    await render({ id: 15, text: '', annotations: [{ quote: '引用', comment: '' }] })
    expect(host.querySelector('[aria-label="引用上下文"]')?.textContent).toContain('引用')
    expect(send).toHaveBeenCalledTimes(2)
  } finally {
    await act(() => root.unmount())
    host.remove()
    chat.create.mockReset()
    vi.unstubAllGlobals()
  }
})

it('技能可带图片发送；列表还没读到时先重读再发送，确实未知才提示去终端', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'skill-image', cwd: '/work', shell: '/bin/sh', args: [], pid: 8,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'one' }, terminalChat: true,
  }
  const skills = [{ name: 'agent-cli-x', description: '', scope: 'user' as const }]
  const state: TerminalChatState = {
    items: [], loading: false, hasEarlier: false, sending: false, working: false, blocked: false, writable: true,
    error: null, notice: null, skills,
  }
  const send = vi.fn().mockResolvedValue(true)
  const loadSkills = vi.fn(async (): Promise<typeof skills | undefined> => undefined)
  let push!: (next: TerminalChatState) => void
  chat.create.mockImplementation((_rpc, _screen, receive) => {
    push = receive
    return { start: () => receive(state), send, loadSkills, dispose: vi.fn() }
  })
  const screenSeq = () => 0
  const screen = () => []
  const render = (id: number, text: string, extra?: { files: []; annotations: { quote: string; comment: string }[] }) => act(async () => root.render(<TooltipProvider>
    <TerminalChatPane agent="claude" targetId="host" info={info} sessionId="one" projectCwd={info.cwd} compact
      seed={{ id, text, files: [{ name: 'image.png', path: '/tmp/image.png' }], ...extra }}
      visible focused ready ptyWritable screenSeq={screenSeq} screen={screen} onShowTerminal={vi.fn()} />
  </TooltipProvider>))
  const input = () => host.querySelector<HTMLTextAreaElement>('.qn-composer-editor textarea')!
  const submit = () => act(async () => host.querySelector<HTMLButtonElement>('.qn-composer-surface button[aria-label="发送"]')!.click())
  const body = '/agent-cli-x 10.25 @"/tmp/image.png" fix'
  try {
    await render(31, '/agent-cli-x 10.25 [image.png] fix')
    await submit()
    expect(send).toHaveBeenLastCalledWith(body, undefined, expect.any(Function))
    expect(input().value).toBe('')

    await act(async () => push({ ...state, skills: undefined }))
    await render(32, '/agent-cli-x 10.25 [image.png] fix')
    loadSkills.mockImplementation(async () => { push(state); return skills })
    await submit()
    expect(send).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenLastCalledWith(body, undefined, expect.any(Function))
    expect(input().value).toBe('')
    expect(host.textContent).not.toContain('请在终端中输入命令。')

    // 带注释的技能同样直接发送，注释接在参数后面，不提示去终端。
    const annotations = [{ quote: '原文', comment: '看这里' }]
    const multiline = [{ ...skills[0]!, multilineArgs: true as const }]
    loadSkills.mockImplementation(async () => { push({ ...state, skills: multiline }); return multiline })
    await act(async () => push({ ...state, skills: multiline }))
    await render(34, '/agent-cli-x', { files: [], annotations })
    expect(host.querySelector('[aria-label="引用上下文"]')?.textContent).toContain('原文')
    await submit()
    expect(send).toHaveBeenCalledTimes(3)
    expect(send).toHaveBeenLastCalledWith('/agent-cli-x > 原文\n看这里', undefined, expect.any(Function))
    expect(input().value).toBe('')
    expect(host.querySelector('[aria-label="引用上下文"]')).toBeNull()
    expect(host.textContent).not.toContain('请在终端中输入命令。')

    await render(33, '/unknown [image.png]')
    await submit()
    expect(send).toHaveBeenCalledTimes(3)
    expect(host.textContent).toContain('请在终端中输入命令。')
    expect(input().value).toBe('/unknown [image.png]')
  } finally {
    await act(() => root.unmount())
    host.remove()
    chat.create.mockReset()
    vi.unstubAllGlobals()
  }
})

it('刚发出就停止、原文退回终端输入框时，仍可编辑这条消息重发', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'history-restored', cwd: '/work', shell: '/bin/sh', args: [], pid: 6,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'one' }, terminalChat: true,
  }
  // CLI 不写中断记录，只把原文放回输入框，所以没有 interruptedUserId，也不能直接写入。
  const state: TerminalChatState = {
    items: [{ kind: 'user', id: 'u', text: '原始问题' }], rewindPicker: true,
    history: { hasUser: true, editable: new Set(['u']) },
    loading: false, hasEarlier: false, sending: false, working: false, blocked: false, writable: false,
    error: null, notice: null,
  }
  const resend = vi.fn().mockResolvedValue(true)
  let push!: (next: TerminalChatState) => void
  chat.create.mockImplementationOnce((_rpc, _screen, receive) => {
    push = receive
    return { start: () => receive(state), resend, dispose: vi.fn() }
  })
  const button = (label: string) => [...host.querySelectorAll('button')]
    .find((element) => element.getAttribute('aria-label') === label || element.textContent?.trim() === label)
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalChatPane agent="claude" targetId="host" info={info} sessionId="one" projectCwd={info.cwd}
        visible focused ready ptyWritable screenSeq={() => 0} screen={() => []} onShowTerminal={vi.fn()} onHandleHere={vi.fn()} />
    </TooltipProvider>))
    // 目标不支持暂存时无法越过终端里的草稿。
    expect(button('编辑消息')).toBeUndefined()
    await act(() => push({ ...state, canStashPrompt: true, returnedPromptId: 'u' }))
    // 回退菜单要求空输入框，此时不提供。
    expect(button('打开回退菜单')).toBeUndefined()
    await act(() => button('编辑消息')!.click())
    const field = host.querySelector<HTMLTextAreaElement>('[aria-label="编辑已发送的消息"]')!
    expect(field.value).toBe('原始问题')
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '原始问题 只读分析')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(() => button('重新发送')!.click())
    expect(resend).toHaveBeenCalledExactlyOnceWith('u', '原始问题 只读分析', undefined, expect.any(Function), undefined)
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('终端聊天的技能消息可改了重发，气泡上的回退入口打开 CLI 回退菜单', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'history-skill', cwd: '/work', shell: '/bin/sh', args: [], pid: 5,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'one' }, terminalChat: true,
  }
  const state: TerminalChatState = {
    items: [{ kind: 'user', id: 'u', text: '/commit-push all' }], rewindPicker: true,
    history: { hasUser: true, editable: new Set(['u']) },
    skills: [{ name: 'commit-push', description: '提交并推送', scope: 'user' }],
    loading: false, hasEarlier: false, sending: false, working: false, blocked: false, writable: true,
    error: null, notice: null,
  }
  const send = vi.fn().mockResolvedValue(true)
  const resend = vi.fn().mockResolvedValue(true)
  let publish!: (next: TerminalChatState) => void
  const onHandleHere = vi.fn()
  chat.create.mockImplementationOnce((_rpc, _screen, receive) => ({
    start: () => { publish = receive; receive(state) }, send, resend, dispose: vi.fn(), loadSkills: vi.fn().mockResolvedValue(undefined),
  }))
  const bubble = (label: string) => host.querySelector<HTMLButtonElement>(`[data-chat-item="u"] button[aria-label="${label}"]`)
  const press = (label: string) => act(() => [...document.querySelectorAll('button')]
    .find((element) => element.getAttribute('aria-label') === label || element.textContent?.trim() === label)!.click())
  const type = (field: HTMLTextAreaElement, text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, text)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const edit = () => host.querySelector<HTMLTextAreaElement>('[aria-label="编辑已发送的消息"]')
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalChatPane agent="claude" targetId="host" info={info} sessionId="one" projectCwd={info.cwd}
        visible focused ready ptyWritable screenSeq={() => 0} screen={() => []} onShowTerminal={vi.fn()} onHandleHere={onHandleHere} />
    </TooltipProvider>))
    // 与主聊同位置的回退入口：点开的是 CLI 自己的回退菜单，由用户选择。
    expect(bubble('打开回退菜单')).not.toBeNull()
    await act(() => bubble('打开回退菜单')!.click())
    expect(send).toHaveBeenLastCalledWith('/rewind')
    expect(onHandleHere).toHaveBeenCalledOnce()
    send.mockClear()
    await act(() => publish({ ...state, canRewindTo: true }))
    await press('编辑消息')
    expect(edit()?.value).toBe('/commit-push all')
    // 技能不在当前 PTY 的列表里就仍然拒绝，避免把任意命令包装成技能发出去。
    await type(edit()!, '/deploy prod')
    await press('重新发送')
    expect(send).not.toHaveBeenCalled()
    await type(edit()!, '/commit-push all 再打包')
    await press('重新发送')
    expect(resend).toHaveBeenCalledExactlyOnceWith('u', '/commit-push all 再打包', undefined, expect.any(Function), undefined)
    expect(edit()).toBeNull()
    // 目标支持时先退回到这条消息之前，不再在后面追加一轮。
    resend.mockClear()
    await press('编辑消息')
    expect(host.textContent).toContain('这条消息及之后的对话将被替换，已改动的文件保持不变。')
    await press('重新发送')
    expect(resend).toHaveBeenCalledExactlyOnceWith('u', '/commit-push all', undefined, expect.any(Function), undefined)
    expect(send).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('终端聊天足够宽时显示对话概览，可收起、定位提问，变窄后子代理入口回到顶栏', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const observers = new Map<Element, () => void>()
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly update: () => void) {}
    observe(element: Element) { observers.set(element, this.update) }
    unobserve(element: Element) { observers.delete(element) }
    disconnect() {
      for (const [element, update] of observers) if (update === this.update) observers.delete(element)
    }
  })
  let width = 1600
  const clientWidth = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
  const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
  const ui = useUi.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'delivery', cwd: '/work', shell: 'claude', args: [], pid: 4,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'delivery' }, terminalChat: true,
  }
  const state: TerminalChatState = {
    items: [
      { kind: 'user', id: 'ask', text: '修复并验证' },
      { kind: 'fileChange', id: 'edit', status: 'completed', changes: [{ path: '/work/src/a.ts', kind: 'update', diff: '+a' }] },
      { kind: 'command', id: 'test', command: 'pnpm test', output: '', status: 'failed', exitCode: 1 },
    ],
    subagents: [{ id: 'child', toolId: 'task', name: '检查构建', description: '检查构建', status: 'working', activity: [] }],
    backgroundTasks: [{ id: 'dev', type: 'local_bash', description: '启动开发服务', startedAt: 2 },
      { id: 'stale', type: 'local_bash', description: '上个进程的任务', startedAt: 0 }],
    loading: false, hasEarlier: false, sending: false, working: false, blocked: true, writable: false, error: null, notice: null,
    decision: { revision: 'pending', kind: 'question', singleChoice: true, title: '确认范围', detail: '如何验证？',
      options: [{ label: '先看测试', value: 'first' }] },
  }
  // 切换紧凑视图会重建控制器，每次都要返回同一状态，不能依赖前面用例留下的实现。
  let publish!: (next: TerminalChatState) => void
  const stopTask = vi.fn(async () => true)
  chat.create.mockImplementation((_rpc, _screen, receive) => {
    publish = receive
    return { start: () => receive(state), dispose: vi.fn(), stopTask }
  })
  const card = () => host.querySelector('aside[aria-label="对话概览"]')
  const cardButton = (label: string) => [...card()!.querySelectorAll('button')].find((button) => button.textContent?.includes(label))!
  const tasks = () => host.querySelectorAll('section[aria-label="后台任务"]')
  const onShowTerminal = vi.fn()
  const pane = (compact: boolean) => act(() => root.render(<TooltipProvider>
    <TerminalChatPane agent="claude" targetId="host" info={info} sessionId="delivery" projectCwd={info.cwd} compact={compact}
      visible focused ready ptyWritable screenSeq={() => 0} screen={() => []} onShowTerminal={onShowTerminal} />
  </TooltipProvider>))
  try {
    useUi.setState({ chatWidth: 'default', turnDeliveryCollapsed: false })
    await pane(false)
    expect(card()?.textContent).toContain('文件改动 · 1')
    expect(cardButton('pnpm test').textContent).toContain('失败')
    expect(host.querySelectorAll('button[aria-label="子代理"]')).toHaveLength(1)
    expect(card()?.querySelector('button[aria-label="子代理"]')).toBeTruthy()
    expect(tasks()).toHaveLength(1)
    expect(card()?.contains(tasks()[0]!)).toBe(true)
    expect(tasks()[0]?.textContent).toContain('启动开发服务')
    expect(tasks()[0]?.textContent).not.toContain('上个进程的任务')
    await act(() => card()!.querySelector<HTMLButtonElement>('[aria-label="查看任务 启动开发服务"]')!.click())
    const detail = document.body.querySelector('[role="dialog"][aria-label="后台任务详情"]')!
    expect([...detail.querySelectorAll('button')].some((button) => button.textContent === '停止任务')).toBe(false)
    await act(() => [...detail.querySelectorAll('button')].find((button) => button.textContent === '前往终端')!.click())
    expect(onShowTerminal).toHaveBeenCalledOnce()
    // CLI 空闲且目标支持时可以直接停止，须先确认。
    await act(() => publish({ ...state, canStopTask: true }))
    await act(() => card()!.querySelector<HTMLButtonElement>('[aria-label="查看任务 启动开发服务"]')!.click())
    const detailButton = (label: string) => [...document.body.querySelectorAll('[role="dialog"][aria-label="后台任务详情"] button')]
      .find((button) => button.textContent === label) as HTMLButtonElement | undefined
    expect(detailButton('前往终端')).toBeUndefined()
    await act(() => detailButton('停止任务')!.click())
    expect(stopTask).not.toHaveBeenCalled()
    await act(() => detailButton('确认停止')!.click())
    expect(stopTask).toHaveBeenCalledExactlyOnceWith('dev')
    await act(() => publish(state))
    await act(() => document.body.querySelector<HTMLButtonElement>('[role="dialog"][aria-label="后台任务详情"] [aria-label="关闭"]')!.click())
    // 详情浮层关闭后异步归还焦点，等它完成再点下一项，避免抢走待处理卡片的焦点。
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    await act(() => cardButton('确认范围').click())
    expect(host.querySelector('[data-chat-attention^="pending"]')).toBe(document.activeElement)

    const toggle = () => card()!.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    await act(() => toggle().click())
    expect(card()?.querySelector('[aria-label="后台任务（1）"]')).toBeTruthy()
    expect(toggle().textContent).toContain('1 个文件改动')
    expect(toggle().textContent).toContain('1 项待处理1 项失败')
    expect(JSON.parse(localStorage.getItem('qn-layout')!).turnDeliveryCollapsed).toBe(true)
    await act(() => toggle().click())

    const area = card()!.parentElement!
    await act(() => { width = 1191; observers.get(area)?.() })
    expect(card()).toBeNull()
    expect(tasks()).toHaveLength(1)
    expect(tasks()[0]?.parentElement).toBe(area)
    await act(() => tasks()[0]!.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click())
    expect(tasks()[0]?.textContent).toContain('启动开发服务')
    expect(host.querySelectorAll('button[aria-label="子代理"]')).toHaveLength(1)
    // 打开源代码管理后留白略窄，卡片收窄后仍放得下。
    await act(() => { width = 1192; observers.get(area)?.() })
    expect(card()).toBeTruthy()
    await act(() => { width = 1600; observers.get(area)?.() })
    expect(card()).toBeTruthy()
    // 新一轮没有改动或验证时，仍列出对话之前的改动。
    await act(() => publish({ ...state, items: [...state.items, { kind: 'user', id: 'next', text: '提交' }],
      subagents: [], backgroundTasks: [], blocked: false, decision: undefined }))
    expect(card()?.textContent).toContain('文件改动 · 1')
    expect(cardButton('pnpm test').textContent).toContain('失败')
    expect(card()?.textContent).not.toContain('更早的消息尚未加载')
    await act(() => publish({ ...state, hasEarlier: true }))
    expect(card()?.textContent).toContain('更早的消息尚未加载，未计入')
    // 对话还没有内容时不显示空卡片。
    await act(() => publish({ ...state, items: [], subagents: [], backgroundTasks: [], blocked: false, decision: undefined }))
    expect(card()).toBeNull()
    await act(() => publish(state))
    await pane(true)
    expect(card()).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useUi.setState(ui)
    clientWidth.mockRestore()
    clientHeight.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('终端聊天带图的引用消息显示引用卡片，编辑后重新上传原图，上传失败时保留编辑稿', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: 'history-image', cwd: '/work', shell: '/bin/sh', args: [], pid: 6,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'one' }, terminalChat: true,
  }
  const image = 'data:image/jpeg;base64,AAAA'
  const state: TerminalChatState = {
    items: [{ kind: 'user', id: 'u', text: '> 原回复\n\n[shot.png]样式对齐', images: [image] }],
    canRewindTo: true, history: { hasUser: true, editable: new Set(['u']) },
    loading: false, hasEarlier: false, sending: false, working: false, blocked: false, writable: true, error: null, notice: null,
  }
  const resend = vi.fn().mockResolvedValue(true)
  chat.create.mockImplementationOnce((_rpc, _screen, receive) => ({ start: () => receive(state), resend, dispose: vi.fn() }))
  const press = (label: string) => act(async () => [...document.querySelectorAll('button')]
    .find((element) => element.getAttribute('aria-label') === label || element.textContent?.trim() === label)!.click())
  const edit = () => host.querySelector<HTMLTextAreaElement>('[aria-label="编辑已发送的消息"]')
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalChatPane agent="claude" targetId="host" info={info} sessionId="one" projectCwd={info.cwd}
        visible focused ready ptyWritable screenSeq={() => 0} screen={() => []} onShowTerminal={vi.fn()} />
    </TooltipProvider>))
    expect(host.querySelector('.qn-sent-quote')?.textContent).toBe('原回复')
    await press('编辑消息')
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(edit()!, '[shot.png]改成圆角')
      edit()!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    chat.upload.mockReset()
    chat.upload.mockRejectedValueOnce(new Error('磁盘已满'))
    await press('重新发送')
    expect(resend).not.toHaveBeenCalled()
    expect(host.textContent).toContain('磁盘已满')
    expect(edit()?.value).toBe('[shot.png]改成圆角')
    chat.upload.mockResolvedValueOnce({ paths: ['/work/shot.jpg'], skipped: [], pasted: [false], sourceIndices: [0] })
    await press('重新发送')
    // 扩展名以图片实际格式为准，正文仍引用原文件名。
    expect(chat.upload.mock.calls.at(-1)![2][0].file).toMatchObject({ name: 'shot.jpg', type: 'image/jpeg', size: 3 })
    expect(resend).toHaveBeenCalledExactlyOnceWith('u', '> 原回复\n\n[shot.png]改成圆角', ['/work/shot.jpg'], expect.any(Function), [image])
    expect(edit()).toBeNull()
    // 编辑时粘贴的图片与原图一起上传，按正文里的标签命名。
    await press('编辑消息')
    await act(async () => {
      const paste = new Event('paste', { bubbles: true, cancelable: true })
      const file = new File(['png'], 'shot.png', { type: 'image/png' })
      Object.defineProperty(paste, 'clipboardData', { value: { files: [file], getData: () => '' } })
      edit()!.dispatchEvent(paste)
    })
    await vi.waitFor(() => expect(edit()?.value).toContain('[shot-2.png]'))
    chat.upload.mockResolvedValueOnce({ paths: ['/work/shot.jpg', '/work/shot-2.png'], skipped: [], pasted: [false, false], sourceIndices: [0, 1] })
    await press('重新发送')
    expect(chat.upload.mock.calls.at(-1)![2].map(({ file }: { file: File }) => file.name)).toEqual(['shot.jpg', 'shot-2.png'])
    expect(resend).toHaveBeenLastCalledWith('u', expect.stringContaining('[shot-2.png]'), ['/work/shot.jpg', '/work/shot-2.png'],
      expect.any(Function), [image, 'data:image/png;base64,cA=='])
    expect(edit()).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    chat.upload.mockReset()
    vi.unstubAllGlobals()
  }
})

it.each(['聊天空白处', '收起终端'])('临时终端里没做完的回退，点%s后收起并用 Esc 退出菜单', async (way) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const actions = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const info: TermInfo = {
    termId: `rewind-${way}`, cwd: '/work', shell: '/bin/sh', args: [], pid: 1,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'rewind-session' }, terminalChat: true,
  }
  const button = (label: string) => [...document.querySelectorAll('button')].find((item) => item.textContent === label)
  const original = mounted.screen
  const idle = ['─'.repeat(40), '❯ ', '─'.repeat(40)]
  mounted.screen = idle
  mounted.pressEscape.mockReset().mockImplementation(() => { mounted.screen = idle })
  chat.create.mockImplementationOnce((_rpc, _screen, receive) => {
    chat.state = receive
    return { start: chat.start, setVisible: chat.setVisible, dispose: chat.dispose }
  })
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalView targetId="host" cwd={info.cwd} info={info} ready visible actionsHost={actions} />
    </TooltipProvider>))
    await act(() => button('聊天')!.click())
    await act(() => chat.state?.({
      items: [], loading: false, hasEarlier: false, sending: false, working: false, blocked: true,
      writable: false, error: null, notice: null,
    }))
    await act(() => button('在此处理')!.click())
    const pane = host.querySelector('.qn-composer-editor')!
    // 没有回退菜单时点聊天区不收起，也不按键。
    await act(() => pane.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(button('收起终端')).toBeDefined()
    mounted.screen = ['▔'.repeat(40), '  Rewind', '  ❯ (current)', '  enter to continue · esc to cancel']
    await act(() => way === '收起终端' ? button('收起终端')!.click()
      : pane.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(button('收起终端')).toBeUndefined()
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)))
    expect(mounted.pressEscape).toHaveBeenCalledOnce()
  } finally {
    await act(() => root.unmount())
    mounted.screen = original
    host.remove()
    actions.remove()
    vi.unstubAllGlobals()
  }
})

it('本机服务入口在终端、聊天和双窗之间切换时保留，聊天占满时移到聊天顶栏', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('qn', { browserPreview: {} })
  const host = document.body.appendChild(document.createElement('div'))
  const actions = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const { urls } = useAgentTerminals.getState()
  const info: TermInfo = {
    termId: 'service', cwd: '/work', shell: '/bin/sh', args: [], pid: 1,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'service-session' }, terminalChat: true,
  }
  const press = (label: string) => act(() => [...document.querySelectorAll('button')].find((button) => button.textContent === label)!.click())
  const entries = () => [...document.querySelectorAll('button[aria-label="在内置浏览器预览 http://localhost:5173/"]')]
  chat.create.mockClear().mockImplementation(() => ({ start: chat.start, setVisible: chat.setVisible, dispose: chat.dispose }))
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalView targetId="host" cwd={info.cwd} info={info} ready visible actionsHost={actions} chatHeader={{ title: '对话' }} />
    </TooltipProvider>))
    expect(entries()).toHaveLength(0)
    await act(() => useAgentTerminals.setState({ urls: { host: { service: ['http://localhost:5173/', 'http://localhost:5173/api'] } } }))
    for (const view of ['终端', '聊天', '双窗']) {
      await press(view)
      expect(entries()).toHaveLength(1)
      expect(!!entries()[0]!.closest('[data-terminal-chat-header]')).toBe(view === '聊天')
      expect(actions.contains(entries()[0]!)).toBe(view !== '聊天')
    }
  } finally {
    await act(() => root.unmount())
    useAgentTerminals.setState({ urls })
    host.remove()
    actions.remove()
    vi.unstubAllGlobals()
  }
})
