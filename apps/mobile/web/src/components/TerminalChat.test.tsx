// @vitest-environment jsdom
import type { TerminalChatRpc, TerminalChatState } from '@qn/codex-client'
import type { TermInfo } from '@qn/protocol'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parseMobileAgents } from '../agents'
import { projectRpc } from '../projectApi'
import { useApp } from '../store'
import { deliverTerminalEvent } from '../terminalEvents'
import type { MobileTerminalLaunch } from '../terminalLaunch'
import { TerminalPanel } from './TerminalPanel'

const { createChat, parsedWrites, openXterm } = vi.hoisted(() => ({
  createChat: vi.fn(),
  parsedWrites: [] as (() => void)[],
  openXterm: vi.fn(),
}))
vi.mock('@qn/codex-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qn/codex-client')>()
  return {
    ...actual,
    createTerminalChat: createChat,
  }
})
vi.mock('../projectApi', () => ({ projectRpc: vi.fn() }))
vi.mock('../browserGateway', async (importOriginal) => ({
  ...await importOriginal<typeof import('../browserGateway')>(), browserBuild: true,
}))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80
    rows = 3
    options = { disableStdin: true }
    unicode = { activeVersion: '' }
    modes = { mouseTrackingMode: 'none' }
    buffer = { active: {
      type: 'normal', baseY: 2, viewportY: 0,
      getLine: (row: number) => ({ translateToString: (trim: boolean) => trim ? String(row) : 'untrimmed' }),
    } }
    parser = { registerOscHandler: () => ({ dispose() {} }) }
    loadAddon() {}
    open(host: HTMLElement) {
      host.appendChild(document.createElement('textarea'))
      openXterm(host)
    }
    write(_chunk: unknown, onParsed: () => void) { parsedWrites.push(onParsed) }
    dispose() {}
    onData() { return { dispose() {} } }
    onBinary() { return { dispose() {} } }
    onScroll() { return { dispose() {} } }
    onResize() { return { dispose() {} } }
    onWriteParsed() { return { dispose() {} } }
  },
}))

const project = { id: 'chat-project', targetId: 'local', path: '/work', name: 'Work', lastOpenedAt: 1 }
const initial = useApp.getState()
const terminal = {
  termId: 'claude-pty', cwd: '/work', shell: 'claude', args: [], pid: 1,
  backend: 'python', supportsResize: false, alive: true, lastSeq: 1, cols: 80, rows: 3, startedAt: 1,
  terminalChat: true, agent: { kind: 'claude', sessionId: 'session-a' },
} as const
const state = {
  items: [{ kind: 'agent', id: 'reply', text: '**一条回复**', streaming: false }],
  loading: false, hasEarlier: true, sending: false, working: false,
  blocked: false, writable: true, error: null, notice: null,
} satisfies TerminalChatState
const request = vi.mocked(projectRpc)
const flushXterm = () => parsedWrites.splice(0).forEach((callback) => callback())

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  localStorage.clear()
  parsedWrites.length = 0
  openXterm.mockClear()
  request.mockImplementation(async (_project, method, params) => {
    if (method === 'mobile.term.list') return { terminals: [terminal] }
    if (method === 'mobile.term.attach') return {
      ...terminal, mode: 'replay', chunks: params?.sinceSeq === 0 ? [{ seq: 1, data: btoa('abc') }] : [],
    }
    if (method === 'mobile.term.upload') return { path: `/work/pasted files/${params?.name}` }
    return {}
  })
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  useApp.setState(initial, true)
  vi.unstubAllGlobals()
  createChat.mockReset()
  request.mockReset()
})

async function mount(preferred?: 'chat', launch?: MobileTerminalLaunch) {
  await act(() => {
    useApp.setState({
      activeId: 'desktop', eventsConnected: true, eventsError: null,
      agentSettings: parseMobileAgents({ agentTerminals: true, agents: { local: { claude: { enabled: true, terminalView: preferred } } } }),
    })
    root.render(<TerminalPanel project={project} launch={launch} onClose={() => {}} />)
  })
}

function button(name: string): HTMLButtonElement {
  return [...host.querySelectorAll('button')].find((item) =>
    item.getAttribute('aria-label') === name || item.textContent === name)!
}

const chatInput = () => host.querySelector<HTMLTextAreaElement>('.qn-terminal-chat textarea')!
const editMessage = (text: string) => {
  const input = chatInput()
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

it('同一 PTY 在两种视图切换时保留 xterm、草稿和滚动，等回放结束才读屏', async () => {
  const send = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const stop = vi.fn().mockResolvedValue(undefined)
  const earlier = vi.fn().mockResolvedValue(undefined)
  const dispose = vi.fn()
  const setVisible = vi.fn()
  let publish!: (value: TerminalChatState) => void
  createChat.mockImplementation((_rpc: TerminalChatRpc, _screen: () => string[] | null, push: typeof publish) => {
    publish = push
    return { start: () => publish(state), send, stop, earlier, dispose, setVisible }
  })

  await mount()
  expect(button('终端').getAttribute('aria-pressed')).toBe('true')
  expect(createChat).not.toHaveBeenCalled()
  const rawInput = host.querySelector<HTMLTextAreaElement>('.qn-terminal-host textarea')!
  rawInput.focus()
  await act(() => button('聊天').click())
  expect(document.activeElement).not.toBe(rawInput)
  expect(createChat.mock.calls[0]?.[3]).toEqual({ termId: terminal.termId, sessionId: 'session-a' })
  const screen = createChat.mock.calls[0]![1]
  expect(screen()).toBeNull()
  expect(setVisible).toHaveBeenLastCalledWith(true)
  flushXterm()
  expect(screen()).toEqual(['2', '3', '4'])
  expect(host.querySelector('.qn-terminal-raw')?.hasAttribute('inert')).toBe(true)
  expect(host.querySelector('.qn-terminal-chat strong')?.textContent).toBe('一条回复')
  expect(button('切换模型').textContent).toBe('模型')
  await act(() => publish({ ...state, model: 'claude-custom-v2' }))
  expect(button('切换模型').textContent).toBe('claude-custom-v2')

  await act(() => {
    editMessage('原会话草稿')
    chatInput().focus()
    const scroll = host.querySelector<HTMLElement>('.qn-terminal-chat .qn-scroll')!
    scroll.scrollTop = 13
  })
  await act(() => button('终端').click())
  expect(document.activeElement).not.toBe(chatInput())
  expect(host.querySelector('.qn-terminal-chat')?.hasAttribute('inert')).toBe(true)
  expect(setVisible).toHaveBeenLastCalledWith(false)
  await act(() => button('聊天').click())
  expect(openXterm).toHaveBeenCalledTimes(1)
  expect(createChat).toHaveBeenCalledTimes(1)
  expect(chatInput().value).toBe('原会话草稿')
  expect(host.querySelector('.qn-terminal-chat .qn-scroll')?.scrollTop).toBe(13)
  expect(setVisible).toHaveBeenLastCalledWith(true)

  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  document.dispatchEvent(new Event('visibilitychange'))
  expect(setVisible).toHaveBeenLastCalledWith(false)
  await act(() => button('发送').click())
  expect(send).not.toHaveBeenCalled()
  hidden.mockRestore()
  document.dispatchEvent(new Event('visibilitychange'))
  expect(setVisible).toHaveBeenLastCalledWith(true)

  await act(() => button('查看更早消息').click())
  expect(earlier).toHaveBeenCalledOnce()
  await act(() => button('发送').click())
  expect(chatInput().value).toBe('原会话草稿')
  await act(() => button('发送').click())
  expect(send).toHaveBeenLastCalledWith('原会话草稿', undefined)
  expect(chatInput().value).toBe('')

  await act(() => publish({ ...state, working: true, writable: false }))
  await act(() => button('停止运行').click())
  expect(stop).toHaveBeenCalledOnce()
  await act(() => publish({ ...state, blocked: true }))
  expect(button('发送').disabled).toBe(true)
  await act(() => button('转到终端').click())
  expect(button('终端').getAttribute('aria-pressed')).toBe('true')

  await act(() => button('聊天').click())
  await act(() => editMessage('只给 A 的草稿'))
  await act(() => useApp.setState({ eventsConnected: false }))
  expect(screen()).toBeNull()
  expect(setVisible).toHaveBeenLastCalledWith(false)
  expect(button('发送').disabled).toBe(true)
  expect(chatInput().value).toBe('只给 A 的草稿')
  await act(() => useApp.setState({ eventsConnected: true }))
  await act(() => deliverTerminalEvent('desktop', {
    name: 'term.activity', targetId: project.targetId, projectId: project.id,
    payload: { termId: terminal.termId, busy: true, agent: { kind: 'claude', sessionId: 'session-b' } },
  }))
  expect(button('终端').getAttribute('aria-pressed')).toBe('true')
  expect(dispose).toHaveBeenCalledOnce()
  await act(() => button('聊天').click())
  expect(createChat.mock.calls[1]?.[3]).toEqual({ termId: terminal.termId, sessionId: 'session-b' })
  expect(chatInput().value).toBe('')
  expect(openXterm).toHaveBeenCalledTimes(1)

  await act(() => editMessage('只给旧终端的 B 草稿'))
  const previousRpc = request.getMockImplementation()!
  const other = { ...terminal, termId: 'other-pty', agent: { kind: 'claude', sessionId: 'session-b' } }
  request.mockImplementation(async (...args) => args[1] === 'mobile.term.list' ? { terminals: [other] } : previousRpc(...args))
  await act(() => useApp.setState({ eventsConnected: false }))
  await act(() => useApp.setState({ eventsConnected: true }))
  await act(() => button('聊天').click())
  expect(createChat.mock.calls[2]?.[3]).toEqual({ termId: 'other-pty', sessionId: 'session-b' })
  expect(chatInput().value).toBe('')
})

it('聊天默认偏好生效，图片以原始绝对路径发送，普通文件进入草稿正文', async () => {
  const send = vi.fn().mockResolvedValue(true)
  createChat.mockImplementation((_rpc: TerminalChatRpc, _screen: () => string[] | null, publish: (value: TerminalChatState) => void) => ({
    start: () => publish(state), send, dispose: vi.fn(),
  }))
  await mount('chat')
  expect(button('聊天').getAttribute('aria-pressed')).toBe('true')
  flushXterm()
  await act(async () => {
    button('上传文件').click()
    const input = host.querySelector<HTMLInputElement>('input[type="file"]:not([accept])')!
    Object.defineProperty(input, 'files', { value: [new File(['x'], 'a.txt'), new File(['x'], 'a.png', { type: 'image/png' })] })
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await vi.waitFor(() => expect(request.mock.calls.filter(([, method]) => method === 'mobile.term.upload')).toHaveLength(2))
  })
  expect(chatInput().value).toBe('@/work/pasted files/a.txt')
  expect(button('移除图片 a.png')).toBeDefined()
  await act(() => button('发送').click())
  expect(send).toHaveBeenCalledWith('@/work/pasted files/a.txt', ['/work/pasted files/a.png'])
  expect(button('移除图片 a.png')).toBeUndefined()
})

it('PTY 退出后仍可读取和翻阅聊天历史', async () => {
  const exited = { ...terminal, alive: false, exit: { code: 0, signal: null } }
  request.mockImplementation(async (_project, method) => {
    if (method === 'mobile.term.list') return { terminals: [exited] }
    if (method === 'mobile.term.attach') return { ...exited, mode: 'replay', chunks: [] }
    return {}
  })
  const setVisible = vi.fn()
  const earlier = vi.fn().mockResolvedValue(undefined)
  createChat.mockImplementation((_rpc: TerminalChatRpc, _screen: () => string[] | null, publish: (value: TerminalChatState) => void) => ({
    start: () => publish({ ...state, writable: false }), setVisible, earlier, dispose: vi.fn(),
  }))

  await mount('chat')
  expect(host.querySelector('.qn-terminal-chat strong')?.textContent).toBe('一条回复')
  expect(setVisible).toHaveBeenLastCalledWith(true)
  await act(() => editMessage('保留草稿'))
  expect(button('发送').disabled).toBe(true)
  await act(() => button('查看更早消息').click())
  expect(earlier).toHaveBeenCalledOnce()
})

it.each(['旧网关没有标记', '旧网关拒绝聊天 RPC'])('%s 时保留普通终端', async (scenario) => {
  const advertised = scenario === '旧网关拒绝聊天 RPC'
  const legacy: TermInfo = { ...terminal, args: [] }
  request.mockImplementation(async (_project, method) => {
    if (method === 'mobile.term.list') return { terminals: [advertised ? terminal : { ...legacy, terminalChat: undefined }] }
    if (method === 'mobile.term.attach') return { ...terminal, mode: 'replay', chunks: [] }
    if (String(method) === 'mobile.term.chatRead') throw Object.assign(new Error('该方法不在手机网关白名单内'), { code: 'forbidden' })
    return {}
  })
  createChat.mockImplementation((rpc: TerminalChatRpc, _screen: () => string[] | null, _publish: unknown, scope: { termId: string; sessionId: string }) => ({
    start: () => { void rpc.read(scope as Parameters<TerminalChatRpc['read']>[0]).catch(() => undefined) },
    dispose: vi.fn(),
  }))
  await mount('chat')
  expect(createChat).toHaveBeenCalledTimes(advertised ? 1 : 0)
  if (advertised) expect(request).toHaveBeenCalledWith({ id: project.id, targetId: project.targetId }, 'mobile.term.chatRead',
    { termId: terminal.termId, sessionId: 'session-a' }, 'desktop')
  expect(button('聊天')).toBeUndefined()
  expect(host.querySelector('.qn-terminal-raw')?.hasAttribute('inert')).toBe(false)
  expect(openXterm).toHaveBeenCalledOnce()
})

it.each([
  { label: '新建对话', launch: { kind: 'claude' } },
  { label: '新建分支', launch: { kind: 'claude', from: 'session-a', fork: true, forkName: '原对话（分支）' } },
] as const)('$label 不接管已有会话，按默认偏好打开新终端聊天', async ({ launch }) => {
  const created = { ...terminal, termId: 'new-pty', agent: { ...launch, sessionId: 'new-id' } }
  const previous = request.getMockImplementation()!
  request.mockImplementation(async (...args) => {
    if (args[1] === 'mobile.term.open') return { ...created, created: true }
    if (args[1] === 'mobile.term.attach' && args[2]?.termId === created.termId) {
      return { ...created, mode: 'replay', chunks: [] }
    }
    return previous(...args)
  })
  createChat.mockImplementation((_rpc: TerminalChatRpc, _screen: () => string[] | null, publish: (value: TerminalChatState) => void) => ({
    start: () => publish(state), dispose: vi.fn(),
  }))
  await mount('chat', launch)
  const opens = request.mock.calls.filter(([, method]) => method === 'mobile.term.open')
  expect(opens).toHaveLength(1)
  expect(opens[0]?.[2]?.agent).toEqual(launch)
  expect(createChat.mock.calls.at(-1)?.[3]).toEqual({ termId: 'new-pty', sessionId: 'new-id' })
  expect(button('聊天').getAttribute('aria-pressed')).toBe('true')
  expect(chatInput().value).toBe('')
})
