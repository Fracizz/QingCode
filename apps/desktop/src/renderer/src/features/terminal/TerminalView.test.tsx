// @vitest-environment jsdom
import { EditorView } from '@codemirror/view'
import type { TermInfo } from '@qn/protocol'
import type { TerminalChatState } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { useCodex } from '../../store/codex'
import { toModelOptions } from '../../lib/models'
import { useModels } from '../../store/models'
import { useDock } from '../../store/dock'
import { useComposerShortcuts } from '../composer/shortcuts'
import { addProjectTerminalQuote, receiveProjectMentions } from '../composer/projectMention'
import { useSettings } from '../settings/settingsStore'
import { subscribeOpen, type OpenRequest } from '../workspace/openers'
import { currentTerminalScope, useTerminalDock } from './dockState'
import { useAgentTerminals } from './agentTerminals'
import { TerminalChatPane } from './TerminalChatPane'
import TerminalView from './TerminalView'

const mounted = vi.hoisted(() => ({ previewFile: null as null | ((location: { path: string }) => void) }))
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
        chatScreen: () => ready ? ['当前 PTY 的屏幕'] : null,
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
  chat.create.mockImplementation((_rpc, _screen, receive: typeof chat.state) => {
    chat.state = receive
    return {
      start: chat.start, setVisible: chat.setVisible, dispose: chat.dispose, stop: chat.stop,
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
    })
    expect(chat.start).toHaveBeenCalledOnce()
    expect(chat.setVisible).toHaveBeenLastCalledWith(true)
    const screen = chat.create.mock.calls[0]![1] as () => string[] | null
    expect(screen()).toEqual(['当前 PTY 的屏幕'])
    expect(raw.closest('[inert]')).not.toBeNull()
    expect(document.activeElement).toBe(input())
    await act(() => chat.state?.(state))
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
    await press('终端')
    expect(host.querySelector('[data-pane="primary"] textarea')).toBe(raw)
    expect(raw.closest('[inert]')).toBeNull()
    expect(chat.setVisible).toHaveBeenLastCalledWith(false)
    expect(document.activeElement).toBe(raw)
    await press('聊天')
    expect(raw.closest('[inert]')?.querySelector('[role="toolbar"]')).toBe(toolbar)
    expect(session.setVisible).toHaveBeenCalledTimes(ptyVisibilityChanges)
    expect(chat.setVisible).toHaveBeenLastCalledWith(true)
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

    await render(false)
    expect(screen()).toBeNull()
    expect(chat.setVisible).toHaveBeenLastCalledWith(false)
    expect(button('发送').disabled).toBe(true)
    expect(input().value).toBe('保留我的草稿')
    await render(true)
    expect(chat.setVisible).toHaveBeenLastCalledWith(true)
    expect(button('发送').disabled).toBe(false)

    expect(input().placeholder).toBe('和 Claude 一起工作，输入 / 使用命令，@ 引用文件')
    expect(host.querySelector('.qn-composer-surface')).toBeTruthy()
    const files = host.querySelector<HTMLInputElement>('input[type="file"]')!
    Object.defineProperty(files, 'files', { configurable: true, value: [new File(['p'], 'image.png', { type: 'image/png' }), new File(['n'], 'notes.txt')] })
    await act(() => files.dispatchEvent(new Event('change', { bubbles: true })))
    expect(chat.upload).toHaveBeenCalledOnce()
    expect(button('查看图片 image.png')).toBeTruthy()
    expect(host.querySelectorAll('.qn-composer-attachment-reference')).toHaveLength(2)
    await act(() => input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })))
    expect(chat.send).not.toHaveBeenCalled()
    chat.send.mockResolvedValueOnce(false)
    await press('发送')
    expect(chat.send).toHaveBeenLastCalledWith(expect.stringContaining('保留我的草稿 [image.png] @/work/notes.txt'), ['/work/image.png'], expect.any(Function))
    expect(input().value).toBe('保留我的草稿 [image.png] [notes.txt]')
    await press('发送')
    expect(input().value).toBe('')
    expect(button('移除 image.png')).toBeUndefined()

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
    expect(button('排队')).toBeUndefined()
    await press('停止运行')
    expect(chat.stop).toHaveBeenCalledOnce()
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
    await act(() => modelOptions()[0]!.click())
    expect(chat.send).toHaveBeenLastCalledWith('/model Gateway/Model-V2[1m]')
    expectChatOnly()
    expect(input().value).toBe('检查改动')
    await act(() => chat.state?.(state))
    expect(button('切换模型').textContent).toBe('模型')
    await openModels()
    expect(modelOptions().map((item) => item.textContent)).toEqual(['Sonnet'])
    const model = modelOptions()[0]
    await act(() => model!.click())
    expect(chat.send).toHaveBeenLastCalledWith('/model sonnet')
    expectChatOnly()
    expect(button('切换模型').textContent).toBe('模型')
    expect(useCodex.getState().notice).toContain('sonnet')
    await openModels()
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
    await openModels()
    expect(modelOptions()[0]?.getAttribute('aria-selected')).toBe('true')
    expect(modelAction('高').getAttribute('aria-checked')).toBe('true')
    expect(modelAction('标准').getAttribute('aria-checked')).toBe('false')
    expect(modelAction('调整思考强度')).toBeUndefined()
    await act(() => modelAction('快速').click())
    expect(document.body.textContent).toContain('额外计费')
    expect(chat.setModelOption).not.toHaveBeenCalled()
    await act(() => modelAction('确认切换').click())
    expect(chat.setModelOption).toHaveBeenCalledExactlyOnceWith('Opus 5.5', { fastMode: true })
    await act(() => chat.state?.({ ...opus, fastMode: true }))
    expect(button('切换模型').querySelector('.text-qn-warn')).toBeTruthy()
    await openModels()
    expect(modelAction('快速').getAttribute('aria-checked')).toBe('true')
    await act(() => modelAction('中').click())
    expect(chat.setModelOption).toHaveBeenLastCalledWith('Opus 5.5', { effort: 'medium' })
    expect(input().value).toBe('检查改动')
    expect(button('切换模型').textContent).toContain('· 高')
    expectChatOnly()
    await act(() => chat.state?.({ ...state, permissionMode: 'auto', canCyclePermission: true }))
    const openPermissions = () => act(() => button('权限设置').dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' })))
    await openPermissions()
    expect(menuItems().map((item) => item.textContent)).toEqual(['请求批准', '自动接受编辑', '计划模式', '替我批准', '管理权限规则'])
    expect(menuItems().every((item) => item.querySelector('svg'))).toBe(true)
    const selected = menuItems().find((item) => item.getAttribute('aria-current'))
    expect(selected?.textContent).toBe('替我批准')
    expect(selected?.querySelector('.text-qn-accent')).toBeTruthy()
    expect(selected?.querySelector('.text-qn-warn')).toBeTruthy()
    expect(button('权限设置').dataset.tone).toBe('warn')
    await act(() => menuItems().find((item) => item.textContent === '计划模式')!.click())
    expect(chat.setPermissionMode).toHaveBeenCalledExactlyOnceWith('plan')
    expectChatOnly()
    await act(() => chat.state?.({ ...state, sending: true, permissionTarget: 'plan' }))
    expect(host.textContent).toContain('正在切换到「计划模式」')
    expect(button('权限设置').disabled).toBe(true)
    await act(() => chat.state?.({ ...state, permissionMode: 'plan', canCyclePermission: true }))
    expect(button('权限设置').getAttribute('aria-description')).toContain('计划模式')
    expect(button('权限设置').dataset.tone).toBe('accent')
    chat.send.mockResolvedValueOnce(false)
    await openPermissions()
    await act(() => menuItems().find((item) => item.textContent === '管理权限规则')!.click())
    expectChatOnly()
    await openPermissions()
    await act(() => menuItems().find((item) => item.textContent === '管理权限规则')!.click())
    expect(chat.send).toHaveBeenLastCalledWith('/permissions')
    expectChatOnly()
    expect(useCodex.getState().notice).toContain('/permissions')
    expect(input().value).toBe('检查改动')
    const previousState = chat.state
    await act(() => useAgentTerminals.setState({ entries: { host: [{
      termId: info.termId, cwd: info.cwd, windows: false, kind: 'claude', sessionId: 'two', startedAt: info.startedAt,
    }] } }))
    expect(chat.dispose).toHaveBeenCalledOnce()
    expect(chat.create).toHaveBeenLastCalledWith(expect.anything(), expect.any(Function), expect.any(Function), { termId: info.termId, sessionId: 'two' })
    expect(screen()).toBeNull()
    await act(() => previousState?.(state))
    expect(host.querySelector('strong')).toBeNull()
    expect(host.querySelector('[data-pane="primary"] textarea')).toBe(raw)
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
          visible focused ready ptyWritable screen={() => []} onShowTerminal={vi.fn()} />
      </TooltipProvider>,
    ))
    const field = host.querySelector<HTMLElement>('.cm-content')!
    const editor = EditorView.findFromDOM(field)!
    const type = (insert: string) => act(() => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert } }))
    const scroll = host.querySelector<HTMLElement>('[aria-label="聊天记录"]')!
    const row = host.querySelector<HTMLElement>('[data-chat-entry="reply"]')!
    Object.defineProperties(scroll, { clientWidth: { value: 480 }, clientHeight: { value: 300 }, scrollHeight: { value: 820 } })
    let top = 52
    row.getBoundingClientRect = () => new DOMRect(0, top, 320, 100)
    let finish!: () => void
    earlier.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve }))
    await press('查看更早消息')
    expect(button('正在加载更早消息…').disabled).toBe(true)
    await act(() => {
      top += 350
      chat.state?.({ ...state, hasEarlier: false, items: [{ kind: 'user', text: '上一页', id: 'older' }, ...state.items] })
      finish()
    })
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
    await press('添加到对话')
    const comment = host.querySelector<HTMLInputElement>('[data-qn-selection] input')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(comment, '请解释')
      comment.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(() => comment.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(document.activeElement).toBe(field)
    expect(button('发送').disabled).toBe(false)
    expect(send).not.toHaveBeenCalled()
    await type('具体原因')
    await press('发送')
    expect(send).toHaveBeenCalledExactlyOnceWith('> 原文\n请解释\n\n具体原因', undefined, expect.any(Function))
    expect(host.textContent).toContain('1 条注释')
    await type('新草稿')
    await act(() => send.mock.calls[0]![2]!())
    expect(editor.state.doc.toString()).toBe('新草稿')
    expect(host.textContent).toContain('1 条注释')
    await type('')
    await press('发送')
    expect(send).toHaveBeenLastCalledWith('> 原文\n请解释', undefined, expect.any(Function))
    await act(() => send.mock.calls[1]![2]!())
    expect(host.textContent).not.toContain('1 条注释')
    expect(scroll.scrollTop).toBe(350)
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

    await act(() => chat.state?.({
      items: [], loading: false, hasEarlier: false, sending: false, working: true, blocked: true,
      writable: true, error: null, notice: null,
    }))
    await press('前往终端')
    expect(document.activeElement).toBe(raw)
    expect(actions.querySelector('[aria-pressed="true"]')?.textContent).toBe('双窗')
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
