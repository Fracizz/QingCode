// @vitest-environment jsdom
import { inputHistory, type TerminalChatReadResult, type TerminalChatRpc, type TerminalChatState } from '@qn/codex-client'
import type { TermInfo } from '@qn/protocol'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parseMobileAgents, sessionKey } from '../agents'
import * as client from '../client'
import { useMobilePreferences } from '../mobilePreferences'
import { toModelOptions } from '../models'
import { projectRpc, suggestFiles } from '../projectApi'
import { useApp } from '../store'
import { deliverTerminalEvent } from '../terminalEvents'
import type { MobileTerminalLaunch } from '../terminalLaunch'
import { saveTerminalPreferences } from '../terminalPreferences'
import { useToasts } from '../toast'
import * as browserImages from '../browserImages'
import { TerminalPanel } from './TerminalPanel'

const { createChat, parsedWrites, openXterm, terminalScreen } = vi.hoisted(() => ({
  createChat: vi.fn(),
  parsedWrites: [] as (() => void)[],
  terminalScreen: { lines: undefined as string[] | undefined },
  openXterm: vi.fn(),
}))
vi.mock('@qn/codex-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qn/codex-client')>()
  return {
    ...actual,
    createTerminalChat: createChat,
  }
})
vi.mock('../projectApi', () => ({ projectRpc: vi.fn(), suggestFiles: vi.fn() }))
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
      getLine: (row: number) => ({ translateToString: (trim: boolean) =>
        terminalScreen.lines ? terminalScreen.lines[row - 2] ?? '' : trim ? String(row) : 'untrimmed' }),
    } }
    parser = { registerOscHandler: () => ({ dispose() {} }) }
    loadAddon() {}
    open(host: HTMLElement) {
      host.appendChild(document.createElement('textarea'))
      openXterm(host)
    }
    reset() {}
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
const { sendKey: initialSendKey, terminalSendKey: initialTerminalSendKey } = useMobilePreferences.getState()
const initialRunningSend = useMobilePreferences.getState().runningSend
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
  for (const method of ['showModal', 'close'] as const) {
    Object.defineProperty(HTMLDialogElement.prototype, method, {
      configurable: true, value(this: HTMLDialogElement) { this.open = method === 'showModal' },
    })
  }
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  localStorage.clear()
  sessionStorage.clear()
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
  useMobilePreferences.setState({ sendKey: initialSendKey, terminalSendKey: initialTerminalSendKey, runningSend: initialRunningSend })
  vi.unstubAllGlobals()
  createChat.mockReset()
  request.mockReset()
  vi.mocked(suggestFiles).mockReset()
})

async function mount(preferred?: 'chat' | 'terminal', launch?: MobileTerminalLaunch) {
  await act(() => {
    useApp.setState({
      activeId: 'desktop', eventsConnected: true, eventsError: null,
      agentSettings: parseMobileAgents({ agentTerminals: true, agents: { local: { claude: { enabled: true, terminalView: preferred } } } }),
    })
    root.render(<TerminalPanel project={project} launch={launch} />)
  })
}

function button(name: string): HTMLButtonElement {
  return [...host.querySelectorAll('button')].find((item) =>
    item.getAttribute('aria-label') === name || item.textContent === name)!
}

async function terminalAction(name: string) {
  await act(() => button('终端操作').click())
  await act(() => {
    const dialog = host.querySelector('dialog[aria-label="终端操作"]')!
    const action = [...dialog.querySelectorAll('button')].find((item) => item.textContent === name)!
    action.click()
  })
}

const chatInput = () => host.querySelector<HTMLTextAreaElement>('.qn-terminal-chat textarea')!
const editMessage = (text: string) => {
  const input = chatInput()
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

it('运行中的终端聊天沿用普通聊天的状态条和阶段文案，预览、审批和结束时收起', async () => {
  let publish!: (value: TerminalChatState) => void
  const busy = { ...state, working: true, hasEarlier: false }
  const user = { kind: 'user', id: 'u', text: '检查项目' } as const
  const command = { kind: 'command', id: 'c', command: 'ls', output: '', status: 'inProgress' } as const
  createChat.mockImplementation((_rpc, _screen, push) => {
    publish = push
    return { start: () => push({ ...busy, items: [command] }), dispose() {} }
  })
  await mount('chat')
  const progress = () => host.querySelector('.qn-run-strip')
  expect(progress()).toBeNull()
  await act(() => publish({ ...busy, items: [user] }))
  expect(progress()?.textContent).toBe('Claude 正在思考…')
  expect(host.querySelector('.qn-body .qn-run-strip')).toBeNull()
  await act(() => publish({ ...busy, items: [user, command] }))
  expect(progress()?.textContent).toBe('Claude 正在执行命令…')
  await act(() => publish({ ...busy, items: [user, { ...command, status: 'completed' }] }))
  expect(progress()?.textContent).toBe('Claude 正在思考…')
  await act(() => publish({ ...busy, items: [user], preview: '预览内容' }))
  expect(progress()).toBeNull()
  expect(host.querySelector('.qn-streaming')).toBeNull()
  expect(host.querySelector('section[aria-label="回复预览"].qn-markdown p')?.textContent).toBe('预览内容')
  expect(host.textContent).not.toContain('回复预览')
  await act(() => publish({ ...busy, items: [user], blocked: true, panel: { kind: 'permission', text: '需要确认' } }))
  expect(progress()).toBeNull()
  expect(host.textContent).toContain('在终端审批')
  await act(() => publish({ ...state, items: [user, ...state.items] }))
  expect(progress()).toBeNull()
})

it('终端重绘时不把残留代码显示在手机输入框上方，保留正常提示和回复里的代码', async () => {
  const { createTerminalChat } = await vi.importActual<typeof import('@qn/codex-client')>('@qn/codex-client')
  const rule = '─'.repeat(32)
  const code = 'const result = await run()'
  const hint = 'Context left until auto-compact: 9%'
  const screen = [rule, '❯ ', rule, '? for shortcuts', code, hint]
  createChat.mockImplementation((rpc, _screen, push, options) => createTerminalChat({
    ...rpc,
    read: async () => ({
      entries: [{ kind: 'assistant', id: 'reply', text: code }],
      after: 'end', writable: true, revision: '0',
    }),
  }, () => screen, push, options))
  await mount('chat')
  await act(() => flushXterm())
  const footer = host.querySelector('.qn-terminal-chat .qn-composer-footer')!
  expect(footer.textContent).toContain(hint)
  expect(footer.textContent).not.toContain(code)
  expect(host.querySelector('[data-chat-entry="reply"]')?.textContent).toContain(code)
})

it('终端发送截图时只有路径也只显示一个文件名，点按行内标签打开原图', async () => {
  const name = 'Screenshot_2026-12-17-23-49-58-61.jpg'
  const path = `/work/.qingcode/terminal-paste/upload-${name}`
  const item = { kind: 'user' as const, id: 'pending-image', text: `偶现这个 [${name}] 问题`, images: [path], pending: true }
  const openFile = vi.fn()
  useApp.setState({ openFile })
  createChat.mockImplementation((_rpc, _screen, push) => ({
    start: () => push({ ...state, submission: { item }, sending: true, delivery: 'sending' }), dispose() {},
  }))
  await mount('chat')
  await act(() => flushXterm())
  const bubble = host.querySelector('[data-chat-entry="pending-image"] .qn-user-bubble')!
  expect(bubble.querySelectorAll('button')).toHaveLength(1)
  const link = bubble.querySelector<HTMLButtonElement>('button.qn-user-attachment')!
  expect(link.getAttribute('aria-label')).toBe(`查看图片：${name}`)
  await act(() => link.click())
  expect(openFile).toHaveBeenCalledWith({ path }, { targetId: 'local', cwd: '/work' })
})

it('终端图文混发时保留未引用的路径附件，行内预览仍指向对应的内嵌图片', async () => {
  const src = 'data:image/png;base64,iVBORw0KGgo='
  const item = {
    kind: 'user' as const, id: 'mixed-images', images: ['/work/a.jpg', src, '/work/c.jpg'],
    text: '对比 [a.jpg] 和 [b.png]\n\n附图编号（按本条消息中图片的先后顺序）：\n1. [a.jpg]\n2. [b.png]\n3. [c.jpg]',
  }
  createChat.mockImplementation((_rpc, _screen, push) => ({
    start: () => push({ ...state, items: [item] }), dispose() {},
  }))
  await mount('chat')
  await act(() => flushXterm())
  const bubble = host.querySelector('[data-chat-entry="mixed-images"] .qn-user-bubble')!
  expect(bubble.querySelectorAll('[aria-label="查看图片：a.jpg"]')).toHaveLength(1)
  expect(bubble.querySelector('button[aria-label="查看图片：c.jpg"]')).toBeTruthy()
  await act(() => bubble.querySelector<HTMLButtonElement>('button.qn-user-attachment[aria-label="查看图片：b.png"]')!.click())
  expect(host.querySelector('dialog[open] img')?.getAttribute('src')).toBe(src)
})

it('终端历史复用聊天缩略图和行内预览，工作过程仅在结束后折叠', async () => {
  const src = 'data:image/png;base64,iVBORw0KGgo='
  const items: TerminalChatState['items'] = [
    { kind: 'user', id: 'u', text: '[image.png]为什么\n\n附图编号（按本条消息中图片的先后顺序）：\n1. [image.png]',
      images: [src], sentAt: Date.parse('2026-12-12T15:18:13Z') },
    { kind: 'reasoning', id: 'think', summary: '检查图片', streaming: false },
    { kind: 'agent', id: 'reply', text: '一条回复', streaming: false, completedAtMs: Date.parse('2026-12-12T15:20:00Z') },
  ]
  let publish!: (value: TerminalChatState) => void
  createChat.mockImplementation((_rpc, _screen, push) => {
    publish = push
    return { start: () => push({ ...state, items, working: true }), dispose() {} }
  })
  await mount('chat')
  flushXterm()
  const row = host.querySelector('[data-chat-entry="u"]')!
  expect(row.querySelector('img')?.getAttribute('src')).toBe(src)
  expect(row.querySelector('button.qn-user-attachment')?.getAttribute('aria-haspopup')).toBe('dialog')
  expect(row.textContent).not.toMatch(/图片附件|附图编号/)
  expect(host.querySelector('[data-chat-entry="think"]')).toBeTruthy()
  await act(() => publish({ ...state, items, blocked: true }))
  expect(host.querySelector('[data-chat-entry="think"]')).toBeTruthy()
  await act(() => publish({ ...state, items }))
  const workSummary = host.querySelector('.qn-work-group summary')
  expect(workSummary?.textContent).toContain('工作了 1m 47s')
  expect(workSummary?.querySelector('svg + time')?.getAttribute('datetime')).toBe('2026-12-12T15:20:00.000Z')
  expect(host.querySelector('[data-chat-entry="reply"]')?.textContent).toContain('一条回复')
})

it('终端聊天从空环更新用量，查看分项时保留草稿且不提交命令', async () => {
  const send = vi.fn()
  const methods = ['showModal', 'close'] as const
  for (const method of methods) Object.defineProperty(HTMLDialogElement.prototype, method, { configurable: true, value: vi.fn() })
  let publish!: (value: TerminalChatState) => void
  try {
    createChat.mockImplementation((_rpc, _screen, push) => {
      publish = push
      return { start: () => push({ ...state, tokenUsage: null }), send, dispose() {} }
    })
    await mount('chat')
    await act(() => flushXterm())
    expect(button('查看对话用量').textContent).toBe('')
    await act(() => editMessage('草稿'))
    await act(() => publish({ ...state, model: 'claude-sonnet-5-5', effort: 'high', effortPicker: true,
      items: [{ kind: 'user', text: '你好', id: 'u' },
        { kind: 'command', id: 'cmd', status: 'completed', command: 'pwd', output: '' }],
      tokenUsage: { estimated: true, modelContextWindow: 200_000,
        last: { totalTokens: 8000, inputTokens: 7000, outputTokens: 1000, cachedInputTokens: 400, cacheWriteInputTokens: 100 } } }))
    await act(() => button('查看上下文，上下文已用 4%').click())
    const text = host.querySelector('[aria-label="对话用量"]')?.textContent
    expect(host.querySelector('.qn-ctx .qn-ctx-head')?.textContent).toContain('— tok/s')
    expect(text).toContain('其中缓存命中')
    expect(text).toContain('工具调用')
    expect(text).toContain('估算')
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="对话用量"] [aria-label="关闭"]')!.click())
    expect(send).not.toHaveBeenCalled()
    expect(chatInput().value).toBe('草稿')
  } finally {
    for (const method of methods) Reflect.deleteProperty(HTMLDialogElement.prototype, method)
  }
})

it('终端用量面板空闲时直接压缩，运行中按目标能力排队，保留正文和图片', async () => {
  const send = vi.fn().mockResolvedValue(true)
  const enqueue = vi.fn().mockResolvedValue(true)
  const methods = ['showModal', 'close'] as const
  for (const method of methods) Object.defineProperty(HTMLDialogElement.prototype, method, { configurable: true, value: vi.fn() })
  let publish!: (value: TerminalChatState) => void
  const idle = { ...state, tokenUsage: null }
  try {
    createChat.mockImplementation((_rpc, _screen, push) => {
      publish = push
      return { start: () => push(idle), send, enqueue, dispose() {} }
    })
    await mount('chat')
    flushXterm()
    await act(() => editMessage('尚未发送'))
    await attachPictures('photo')
    await act(() => button('查看对话用量').click())
    expect(button('压缩对话').disabled).toBe(false)
    for (const busy of [{ working: true }, { queueBusy: true }, { queued: ['待发'] }, { blocked: true }]) {
      await act(() => publish({ ...idle, ...busy }))
      expect(button('压缩对话').disabled).toBe(true)
    }
    expect(send).not.toHaveBeenCalled()
    await act(() => publish(idle))
    await act(() => button('压缩对话').click())
    expect(send).toHaveBeenCalledExactlyOnceWith('/compact', undefined)
    // 终端留有草稿时由 CLI 暂存，仍可压缩。
    await act(() => publish({ ...idle, writable: false }))
    await act(() => button('查看对话用量').click())
    expect(button('压缩对话').disabled).toBe(true)
    await act(() => publish({ ...idle, writable: false, canStashPrompt: true }))
    await act(() => button('压缩对话').click())
    expect(send).toHaveBeenCalledTimes(2)
    await act(() => publish({ ...idle, working: true, canQueue: true, queueCompact: true }))
    await act(() => button('查看对话用量').click())
    await act(() => button('排队压缩').click())
    expect(enqueue).toHaveBeenCalledExactlyOnceWith('/compact')
    expect(send).toHaveBeenCalledTimes(2)
    expect(chatInput().value).toBe('尚未发送 [photo.png]')
    expect(button('移除图片 photo.png')).toBeDefined()
  } finally {
    for (const method of methods) Reflect.deleteProperty(HTMLDialogElement.prototype, method)
  }
})

it('权限弹层直接切换当前会话的模式，保留草稿和聊天视图', async () => {
  const setPermissionMode = vi.fn(async () => true)
  const send = vi.fn()
  const dialog = HTMLDialogElement.prototype
  const methods = ['showModal', 'close'] as const
  for (const method of methods) Object.defineProperty(dialog, method, { configurable: true, value: vi.fn() })
  try {
    createChat.mockImplementation((_rpc, _screen, push) => ({
      start: () => push({ ...state, permissionMode: 'auto', canCyclePermission: true }),
      setPermissionMode, send, dispose() {},
    }))
    await mount('chat')
    flushXterm()
    await act(() => editMessage('草稿'))
    await act(() => button('权限设置').click())
    expect(button('替我批准').getAttribute('aria-pressed')).toBe('true')
    expect(button('替我批准').querySelector('.text-qn-warn')).toBeTruthy()
    expect(button('替我批准').querySelector('.text-qn-accent')).toBeTruthy()
    expect(button('请求批准').getAttribute('aria-pressed')).toBe('false')
    await act(() => button('请求批准').click())
    expect(setPermissionMode).toHaveBeenCalledExactlyOnceWith('default')
    expect(send).not.toHaveBeenCalled()
    expect(chatInput().value).toBe('草稿')
    expect(host.querySelector('.qn-terminal-chat')?.hasAttribute('inert')).toBe(false)
  } finally {
    for (const method of methods) Reflect.deleteProperty(dialog, method)
  }
})

it('终端聊天使用普通对话字号，回复模型只在消息操作中显示', async () => {
  const methods = ['showModal', 'close'] as const
  for (const method of methods) Object.defineProperty(HTMLDialogElement.prototype, method, { configurable: true, value: vi.fn() })
  try {
    localStorage.setItem('qn.mobile.chatFontSize', '21')
    createChat.mockImplementation((_rpc, _screen, push) => ({
      start: () => push({ ...state, model: 'claude-sonnet-5-5', items: [
        { kind: 'agent', id: 'a', text: '历史回复', streaming: false, model: 'claude-opus-5-5' },
      ] }),
      dispose() {},
    }))
    await mount('chat')
    const surface = host.querySelector<HTMLElement>('.qn-terminal-chat.qn-chat-surface')!
    expect(surface.style.getPropertyValue('--chat-font')).toBe('21px')
    expect(surface.textContent).toContain('历史回复')
    expect(surface.textContent).not.toContain('claude-opus-5-5')
    await act(() => button('消息操作').click())
    expect(host.querySelector('dialog')?.textContent).toContain('回复模型：Opus 5.5')
  } finally {
    await act(() => root.render(null))
    for (const method of methods) Reflect.deleteProperty(HTMLDialogElement.prototype, method)
  }
})

it('运行中的 Opus 5.5 收到主轮强度前只显示模型，收到后显示实际档位', async () => {
  let publish!: (value: TerminalChatState) => void
  const busy = { ...state, model: 'Opus 5.5', effortPicker: true, working: true }
  createChat.mockImplementation((_rpc, _screen, push) => {
    publish = push
    return { start: () => push(busy), dispose() {} }
  })
  await mount('chat')
  flushXterm()
  expect(button('切换模型').disabled).toBe(false)
  expect(button('切换模型').textContent).toBe('Opus 5.5')
  await act(() => publish({ ...busy, effort: 'xhigh' }))
  expect(button('切换模型').querySelector('.qn-composer-effort')?.textContent).toBe('超高')
})

it('模型弹层按目标展示已确认模型，只向当前终端发送合法模型和思考强度命令', async () => {
  const send = vi.fn().mockResolvedValue(true)
  const methods = ['showModal', 'close'] as const
  for (const method of methods) Object.defineProperty(HTMLDialogElement.prototype, method, { configurable: true, value: vi.fn() })
  try {
    createChat.mockImplementation((_rpc, _screen, push) => ({
      start: () => push({ ...state, model: 'custom-v2', modelIds: true, effortPicker: true }),
      send, dispose() {},
    }))
    await mount('chat')
    flushXterm()
    await act(() => useApp.setState({
      ensureOpen: vi.fn(async () => true),
      models: { [sessionKey('local', 'claude')]: { loading: false, error: null, models: toModelOptions([
        { model: 'vendor/V2', displayName: '工作模型', resolvedModel: 'custom-v2' },
        { model: 'sonnet', displayName: 'Sonnet' },
        { model: 'bad /logout' }, { model: 'hidden', hidden: true },
      ], 'claude') } },
    }))
    await act(() => editMessage('保留草稿'))
    expect(button('切换模型').firstElementChild?.textContent).toBe('工作模型')
    expect(button('切换模型').textContent).toBe('工作模型')
    expect(button('切换模型').querySelector('.qn-composer-effort')).toBeNull()
    expect(button('切换模型').getAttribute('aria-description')).not.toContain('推理强度')
    await act(() => button('切换模型').click())
    const options = [...host.querySelectorAll<HTMLElement>('[role="option"]')]
    expect(options).toHaveLength(2)
    const current = options.find((option) => option.textContent === '工作模型')!
    expect(current.getAttribute('aria-selected')).toBe('true')
    await act(() => current.click())
    expect(send).not.toHaveBeenCalled()
    await act(() => options.find((option) => option.textContent === 'Sonnet')!.click())
    expect(send).toHaveBeenLastCalledWith('/model sonnet', undefined)
    expect(current.getAttribute('aria-selected')).toBe('true')
    expect(button('确认切换')).toBeUndefined()
    expect(host.querySelector('.qn-terminal-raw')?.hasAttribute('inert')).toBe(true)
    expect(chatInput().value).toBe('保留草稿')
    await act(() => button('在终端中调整思考强度').click())
    expect(send).toHaveBeenLastCalledWith('/effort', undefined)
    expect(host.querySelector('.qn-terminal-raw')?.hasAttribute('inert')).toBe(true)
    expect(chatInput().value).toBe('保留草稿')
  } finally {
    for (const method of methods) Reflect.deleteProperty(HTMLDialogElement.prototype, method)
  }
})

it('在聊天内调整会话强度并确认或取消模型切换，保留草稿且不显示原始终端', async () => {
  const send = vi.fn().mockResolvedValue(true)
  const pickCommand = vi.fn().mockResolvedValue(true)
  const ready = { ...state, model: 'vendor/custom-v2', commandPicker: true, effortPicker: true }
  let publish!: (value: TerminalChatState) => void
  const methods = ['showModal', 'close'] as const
  for (const method of methods) Object.defineProperty(HTMLDialogElement.prototype, method, { configurable: true, value: vi.fn() })
  try {
    createChat.mockImplementation((_rpc, _screen, push) => {
      publish = push
      return { start: () => push(ready), send, pickCommand, dispose() {} }
    })
    await mount('chat')
    flushXterm()
    await act(() => editMessage('保留草稿'))
    await act(() => button('切换模型').click())
    expect(host.textContent).toContain('当前终端模型为 vendor/custom-v2。')
    expect(button('切换模型').querySelector('.qn-composer-effort')?.textContent).toBe('档位待确认')
    await act(() => button('查看当前思考强度').click())
    expect(send).toHaveBeenCalledExactlyOnceWith('/effort', undefined)
    await act(() => publish({ ...ready, writable: false,
      picker: { kind: 'effort', levels: ['low', 'medium', 'high'], selected: 'high' },
    }))
    expect(button('高').getAttribute('aria-pressed')).toBe('true')
    expect(button('发送').disabled).toBe(true)
    await act(() => button('中').click())
    expect(pickCommand).toHaveBeenLastCalledWith('medium')
    await act(() => publish({ ...ready, effort: 'medium' }))
    expect(button('切换模型').querySelector('.qn-composer-effort')?.textContent).toBe('中')
    const confirm = { ...ready, writable: false,
      picker: { kind: 'confirm', setting: 'model', target: 'opus' },
    } satisfies TerminalChatState
    await act(() => publish(confirm))
    await act(() => button('取消').click())
    expect(pickCommand).toHaveBeenLastCalledWith('cancel')
    await act(() => publish({ ...confirm, sending: true }))
    expect(button('确认切换').disabled).toBe(true)
    await act(() => publish(confirm))
    await act(() => button('确认切换').click())
    expect(pickCommand).toHaveBeenLastCalledWith('confirm')
    await act(() => publish({ ...ready, model: 'opus' }))
    expect(button('转到终端')).toBeUndefined()
    expect(host.querySelector('.qn-command-panel')).toBeNull()
    expect(host.querySelector('.qn-terminal-raw')?.hasAttribute('inert')).toBe(true)
    expect(chatInput().value).toBe('保留草稿')
  } finally {
    for (const method of methods) Reflect.deleteProperty(HTMLDialogElement.prototype, method)
  }
})

it('模型弹层在当前会话直接选强度，快速模式先确认，取消时不发送', async () => {
  const setModelOption = vi.fn().mockResolvedValue(true)
  const ready = { ...state, model: 'Opus 5.5', modelIds: true, effortPicker: true, commandPicker: true,
    effort: 'high', fastModeCommand: true, fastMode: false }
  let publish!: (value: TerminalChatState) => void
  const methods = ['showModal', 'close'] as const
  for (const method of methods) Object.defineProperty(HTMLDialogElement.prototype, method, { configurable: true, value: vi.fn() })
  try {
    createChat.mockImplementation((_rpc, _screen, push) => {
      publish = push
      return { start: () => push(ready), setModelOption, dispose() {} }
    })
    await mount('chat')
    flushXterm()
    await act(() => useApp.setState({
      ensureOpen: vi.fn(async () => true),
      models: { [sessionKey('local', 'claude')]: { loading: false, error: null, models: toModelOptions([
        { model: 'opus', displayName: 'Opus 5.5', supportsFastMode: true,
          supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }] },
      ], 'claude') } },
    }))
    await act(() => editMessage('保留草稿'))
    await act(() => button('切换模型').click())
    expect(host.querySelector('[role="option"]')?.getAttribute('aria-selected')).toBe('true')
    expect(button('高').getAttribute('aria-checked')).toBe('true')
    expect(button('标准').getAttribute('aria-checked')).toBe('true')
    await act(() => button('快速').click())
    expect(host.querySelector('dialog[aria-label="模型与推理强度"]')).toBeNull()
    expect(host.querySelector('dialog[aria-label="速度"]')?.textContent).toContain('额外计费')
    await act(() => button('取消').click())
    expect(setModelOption).not.toHaveBeenCalled()
    await act(() => button('切换模型').click())
    await act(() => button('中').click())
    expect(setModelOption).toHaveBeenCalledExactlyOnceWith('Opus 5.5', { effort: 'medium' })
    expect(button('高').getAttribute('aria-checked')).toBe('true')
    expect(button('确认切换')).toBeUndefined()
    await act(() => publish({ ...ready, writable: false, sending: true }))
    expect(button('中').disabled).toBe(true)
    await act(() => publish({ ...ready, effort: 'medium' }))
    expect(button('中').getAttribute('aria-checked')).toBe('true')
    expect(chatInput().value).toBe('保留草稿')
  } finally {
    await act(() => root.render(null))
    for (const method of methods) Reflect.deleteProperty(HTMLDialogElement.prototype, method)
  }
})

it('终端聊天只补全当前会话技能，点选后允许带入参数并提交', async () => {
  const send = vi.fn().mockResolvedValue(true)
  const loadSkills = vi.fn()
  createChat.mockImplementation((_rpc, _screen, push) => ({
    start: () => push({ ...state, skills: [{ name: 'qn-package', description: '打包', scope: 'repo', path: '/work/.claude/skills/qn-package/SKILL.md', argumentHint: '[target]' }] }),
    send, loadSkills, dispose() {},
  }))
  await mount('chat')
  flushXterm()
  await act(() => editMessage('/qn'))
  expect(loadSkills).toHaveBeenCalledOnce()
  expect(button('/qn-package').textContent).toContain('[target]')
  expect(button('/qn-package').querySelector('.qn-mono.font-normal')?.textContent).toBe('/qn-package')
  await act(() => button('/qn-package').click())
  expect(chatInput().value).toBe('/qn-package ')
  await act(() => editMessage('/qn-package all'))
  // 与电脑端一致：开头和正文中段的已知技能名在输入框里都显示为技能标签，路径片段和 Shell 命令除外。
  const skillTag = () => host.querySelector('.qn-terminal-chat .qn-composer-mirror [data-inline-code="/qn-package"]')
  expect(skillTag()?.classList.contains('qn-composer-skill-reference')).toBe(true)
  await act(() => editMessage('先看 /qn-package 再发布'))
  expect(skillTag()?.classList.contains('qn-composer-skill-reference')).toBe(true)
  // 点击标签打开目标机上的技能文件。
  const openFile = vi.spyOn(useApp.getState(), 'openFile').mockResolvedValue(undefined)
  await act(() => (skillTag() as HTMLElement).click())
  expect(openFile).toHaveBeenCalledWith({ path: '/work/.claude/skills/qn-package/SKILL.md' }, expect.objectContaining({ cwd: expect.any(String) }))
  openFile.mockRestore()
  for (const text of ['先看 docs/qn-package', '先看 /qn-package/a.md', '!ls /qn-package']) {
    await act(() => editMessage(text))
    expect(skillTag()).toBeNull()
  }
  // 正文中段同样能补全技能名，只替换光标前的片段，不列出内置命令。
  await act(() => editMessage('先看 /mod'))
  expect(host.querySelector('.qn-terminal-chat [role="option"]')).toBeNull()
  await act(() => editMessage('先看 /qn'))
  await act(() => button('/qn-package').click())
  expect(chatInput().value).toBe('先看 /qn-package ')
  await act(() => editMessage('/qn-package all'))
  expect(skillTag()).not.toBeNull()
  const before = useToasts.getState().items
  await act(() => button('发送').click())
  // 技能与普通消息一样立即移出输入框，迟到回执只清除同一份草稿。
  expect(send).toHaveBeenCalledExactlyOnceWith('/qn-package all', undefined, expect.any(Function))
  expect(chatInput().value).toBe('')
  expect(useToasts.getState().items).toBe(before)
  await act(() => editMessage('/login'))
  await act(() => button('发送').click())
  expect(host.textContent).toContain('请在终端中输入命令。')
  expect(send).toHaveBeenCalledOnce()
  expect(chatInput().value).toBe('/login')
})

it('手输模型命令失败时显示错误并保留草稿，提交后清空草稿并继续聊天', async () => {
  const send = vi.fn().mockRejectedValueOnce(new Error('命令提交超时')).mockResolvedValueOnce(true)
  createChat.mockImplementation((_rpc, _screen, push) => ({
    start: () => push(state), send, dispose() {},
  }))
  await mount('chat')
  flushXterm()
  await act(() => editMessage(' /model opus '))
  await act(() => button('发送').click())
  expect(chatInput().value).toBe(' /model opus ')
  expect(host.textContent).toContain('命令提交超时')
  expect(host.querySelector('.qn-terminal-raw')?.hasAttribute('inert')).toBe(true)
  await act(() => button('发送').click())
  expect(send).toHaveBeenCalledTimes(2)
  expect(chatInput().value).toBe('')
  expect(host.querySelector('.qn-terminal-raw')?.hasAttribute('inert')).toBe(true)
})

it.each([false, true])('终端草稿可暂存时允许发送新消息，切换模型仍受限（手写 %s）', async (manual) => {
  const send = vi.fn().mockResolvedValue(true)
  const text = '> /branch 没有参数。\n按推荐实施'
  createChat.mockImplementation((_rpc, _screen, push) => ({
    start: () => push({ ...state, writable: false, resumeText: manual ? undefined : text, canStashPrompt: manual,
      skills: [{ name: 'commit-push', description: '', scope: 'user' }] }), send, dispose() {},
  }))
  await mount('chat')
  flushXterm()
  await act(() => editMessage('/model opus'))
  expect(button('发送').disabled).toBe(true)
  await act(() => editMessage(text + '改'))
  expect(button('发送').disabled).toBe(!manual)
  if (!manual) await act(() => editMessage(text))
  expect(button('切换模型').disabled).toBe(true)
  expect(button('发送').disabled).toBe(false)
  await act(() => button('发送').click())
  expect(send).toHaveBeenCalledExactlyOnceWith(manual ? text + '改' : text, undefined, expect.any(Function))
  expect(chatInput().value).toBe('')
  await act(() => editMessage('/commit-push all    打包'))
  expect(button('发送').disabled).toBe(!manual)
  if (manual) {
    await act(() => button('发送').click())
    expect(send).toHaveBeenLastCalledWith('/commit-push all    打包', undefined, expect.any(Function))
  }
})

it('普通消息未确认送达时把草稿放回空输入框', async () => {
  let finish!: (sent: boolean) => void
  const send = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve }))
  createChat.mockImplementation((_rpc, _screen, push) => ({ start: () => push(state), send, dispose() {} }))
  await mount('chat')
  flushXterm()
  await act(() => editMessage('未送达的正文'))
  await act(() => button('发送').click())
  expect(chatInput().value).toBe('')
  await act(() => finish(false))
  expect(chatInput().value).toBe('未送达的正文')
})

it('发送时立即绘制用户气泡，加载图标位于气泡下，收到正式回显后仅保留一条', async () => {
  const item = { kind: 'user', id: 'pending-user', text: '立即显示的正文', pending: true } as const
  let publish!: (value: TerminalChatState) => void
  let finish!: (sent: boolean) => void
  const send = vi.fn(() => new Promise<boolean>((resolve) => {
    finish = resolve
    publish({ ...state, submission: { item }, sending: true, delivery: 'sending' })
  }))
  createChat.mockImplementation((_rpc, _screen, push) => {
    publish = push
    return { start: () => push(state), send, dispose() {} }
  })
  await mount('chat')
  flushXterm()
  await act(() => editMessage(item.text))
  await act(() => button('发送').click())
  const row = host.querySelector('[data-chat-entry="pending-user"]')!
  expect(row.querySelector('.qn-user-bubble')?.textContent).toContain(item.text)
  expect(row.querySelector('.qn-user-actions [role="status"][aria-label="发送中"]')).toBeTruthy()
  // 与普通对话一致，正文立即移出输入框，发送状态只由气泡下的加载图标表示。
  expect(chatInput().value).toBe('')
  expect(button('发送').disabled).toBe(true)
  expect(host.querySelector('.qn-terminal-chat .qn-composer-footer')?.textContent).not.toContain('正在发送…')
  await act(() => {
    publish({ ...state, items: [...state.items, { ...item, id: 'confirmed-user', pending: false }], delivery: 'verified' })
    finish(true)
  })
  expect(host.querySelector('[data-chat-entry="pending-user"]')).toBeNull()
  expect(host.querySelector('[data-chat-entry="confirmed-user"] .qn-user-bubble')?.textContent).toContain(item.text)
  expect(host.querySelector('[aria-label="发送中"]')).toBeNull()
  expect(chatInput().value).toBe('')
})

it('权限切换显示目标并锁定发送，思考强度按服务能力展示，命令失败留在聊天', async () => {
  let publish!: (value: TerminalChatState) => void
  const send = vi.fn().mockResolvedValue(false)
  createChat.mockImplementation((_rpc, _screen, push) => {
    publish = push
    return { start: () => publish(state), send, dispose() {} }
  })
  await mount('chat')
  flushXterm()
  await act(() => editMessage('/ef'))
  expect(button('/effort')).toBeUndefined()
  await act(() => publish({ ...state, sending: true, permissionTarget: 'plan' }))
  expect(host.textContent).toContain('正在切换到「计划模式」')
  expect(button('发送').disabled).toBe(true)
  await act(() => publish({ ...state, effortPicker: true }))
  await act(() => button('/effort').click())
  await act(() => button('发送').click())
  expect(send).toHaveBeenCalledOnce()
  expect(chatInput().value.trim()).toBe('/effort')
  expect(host.querySelector('.qn-terminal-chat')?.hasAttribute('inert')).toBe(false)
})

it('同一 PTY 在两种视图切换时保留 xterm、草稿和滚动，等回放结束才读屏', async () => {
  const send = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const stop = vi.fn().mockResolvedValue(undefined)
  const earlier = vi.fn().mockResolvedValue(undefined)
  const dispose = vi.fn()
  const setVisible = vi.fn()
  const setConnection = vi.fn()
  const stopWaiting = vi.fn()
  let publish!: (value: TerminalChatState) => void
  createChat.mockImplementation((_rpc: TerminalChatRpc, _screen: () => string[] | null, push: typeof publish) => {
    publish = push
    return { start: () => publish(state), send, stop, earlier, dispose, setVisible, setConnection, stopWaiting }
  })

  await mount('terminal')
  expect(button('终端').getAttribute('aria-pressed')).toBe('true')
  expect(createChat).not.toHaveBeenCalled()
  const rawInput = host.querySelector<HTMLTextAreaElement>('.qn-terminal-host textarea')!
  rawInput.focus()
  await act(() => button('聊天').click())
  expect(host.querySelectorAll('[role="group"][aria-label="终端视图"]')).toHaveLength(1)
  expect(host.querySelector('.qn-chat-header [aria-label="终端视图"] button[aria-pressed="true"]')?.textContent).toBe('聊天')
  expect(document.activeElement).not.toBe(rawInput)
  expect(createChat.mock.calls[0]?.[3]).toEqual({ termId: terminal.termId, sessionId: 'session-a' })
  const screen = createChat.mock.calls[0]![1]
  expect(screen()).toBeNull()
  expect(setVisible).toHaveBeenLastCalledWith(true, expect.any(Boolean))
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
  expect(host.querySelector('.qn-terminal-toolbar [aria-label="终端视图"] button[aria-pressed="true"]')?.textContent).toBe('终端')
  expect(document.activeElement).not.toBe(chatInput())
  expect(host.querySelector('.qn-terminal-chat')?.hasAttribute('inert')).toBe(true)
  expect(setVisible).toHaveBeenLastCalledWith(false, expect.any(Boolean))
  await act(() => button('聊天').click())
  expect(openXterm).toHaveBeenCalledTimes(1)
  expect(createChat).toHaveBeenCalledTimes(1)
  expect(chatInput().value).toBe('原会话草稿')
  expect(host.querySelector('.qn-terminal-chat .qn-scroll')?.scrollTop).toBe(13)
  expect(setVisible).toHaveBeenLastCalledWith(true, expect.any(Boolean))

  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  document.dispatchEvent(new Event('visibilitychange'))
  expect(setVisible).toHaveBeenLastCalledWith(false, expect.any(Boolean))
  await act(() => button('发送').click())
  expect(send).not.toHaveBeenCalled()
  hidden.mockRestore()
  document.dispatchEvent(new Event('visibilitychange'))
  expect(setVisible).toHaveBeenLastCalledWith(true, expect.any(Boolean))

  await act(() => button('查看更早消息').click())
  expect(earlier).toHaveBeenCalledOnce()
  await act(() => button('发送').click())
  expect(chatInput().value).toBe('原会话草稿')
  await act(() => button('发送').click())
  expect(send).toHaveBeenLastCalledWith('原会话草稿', undefined, expect.any(Function))
  expect(chatInput().value).toBe('')

  await act(() => publish({ ...state, working: true, writable: false }))
  let finishStop!: () => void
  stop.mockImplementationOnce(() => new Promise<void>((resolve) => { finishStop = resolve }))
  await act(() => button('停止运行').click())
  expect(stop).toHaveBeenCalledOnce()
  await act(() => publish({ ...state, working: true, writable: false, sending: true }))
  expect(button('正在中断').disabled).toBe(true)
  expect(button('发送中')).toBeUndefined()
  await act(() => finishStop())
  await act(() => publish({ ...state, blocked: true }))
  expect(host.querySelector('.qn-terminal-raw')?.hasAttribute('inert')).toBe(true)
  expect(button('发送').disabled).toBe(true)
  await act(() => button('转到终端').click())
  expect(button('终端').getAttribute('aria-pressed')).toBe('true')

  await act(() => button('聊天').click())
  await act(() => editMessage('只给 A 的草稿'))
  await act(() => publish({ ...state, writable: false, sending: true, slowSend: true }))
  expect(host.textContent).toContain('终端响应较慢，仍在等待…')
  await act(() => publish({ ...state, writable: false, sending: true, slowSend: true, delivery: 'submitted' }))
  expect(host.textContent).toContain('消息已提交，正在等待会话记录。请勿重复发送。')
  await act(() => button('停止等待').click())
  expect(stopWaiting).toHaveBeenCalledOnce()
  await act(() => publish(state))
  await act(() => useApp.setState({ eventsConnected: false }))
  expect(screen()).toBeNull()
  expect(setVisible).toHaveBeenLastCalledWith(false, expect.any(Boolean))
  // 断线不等于离开聊天，正在进行的发送可等连接恢复。
  expect(setConnection).toHaveBeenLastCalledWith(true, false)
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
  await mount()
  expect(host.querySelector('.qn-terminal-stage > .qn-chat-header + .qn-chat-surface')).not.toBeNull()
  flushXterm()
  await terminalAction('上传文件')
  await act(async () => {
    const input = host.querySelector<HTMLInputElement>('input[type="file"]:not([accept])')!
    Object.defineProperty(input, 'files', { value: [new File(['x'], 'a.txt'), new File(['x'], 'a.png', { type: 'image/png' })] })
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await vi.waitFor(() => expect(request.mock.calls.filter(([, method]) => method === 'mobile.term.upload')).toHaveLength(2))
  })
  expect(chatInput().value).toBe('@"/work/pasted files/a.txt" [a.png]')
  expect(button('移除图片 a.png')).toBeDefined()
  await act(() => button('发送').click())
  expect(send).toHaveBeenCalledWith('@"/work/pasted files/a.txt" [a.png]', ['/work/pasted files/a.png'],
    expect.any(Function), ['data:image/png;base64,eA=='])
  expect(button('移除图片 a.png')).toBeUndefined()
})

it('粘贴和拖入的文件上传后放进输入框，剪贴板带文字时按文字粘贴', async () => {
  createChat.mockImplementation((_rpc, _screen, push) => ({ start: () => push(state), dispose() {} }))
  await mount()
  flushXterm()
  const transfer = (type: string, key: 'clipboardData' | 'dataTransfer', files: File[], text = '') => {
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, key, { value: { files, types: files.length ? ['Files'] : [], getData: () => text } })
    host.querySelector('.qn-composer')!.dispatchEvent(event)
    return event.defaultPrevented
  }
  const uploads = () => request.mock.calls.filter(([, method]) => method === 'mobile.term.upload')
  await act(async () => {
    expect(transfer('paste', 'clipboardData', [new File(['x'], 'cell.png', { type: 'image/png' })], '表格文字')).toBe(false)
  })
  expect(uploads()).toHaveLength(0)
  await act(async () => {
    expect(transfer('paste', 'clipboardData', [new File(['x'], 'a.txt')])).toBe(true)
    await vi.waitFor(() => expect(uploads()).toHaveLength(1))
  })
  await act(async () => {
    expect(transfer('dragover', 'dataTransfer', [new File(['x'], 'b.txt')])).toBe(true)
    expect(transfer('drop', 'dataTransfer', [new File(['x'], 'b.txt')])).toBe(true)
    await vi.waitFor(() => expect(uploads()).toHaveLength(2))
  })
  expect(chatInput().value).toContain('a.txt')
  expect(chatInput().value).toContain('b.txt')
})

it('多张图片按正文引用顺序发送，预览顺序一致，正文不追加附图编号', async () => {
  const send = vi.fn().mockResolvedValue(true)
  createChat.mockImplementation((_rpc, _screen, push) => ({ start: () => push(state), send, dispose() {} }))
  await mount()
  flushXterm()
  await terminalAction('上传文件')
  await act(async () => {
    const input = host.querySelector<HTMLInputElement>('input[type="file"]:not([accept])')!
    Object.defineProperty(input, 'files', { value: [new File(['a'], 'a.png', { type: 'image/png' }), new File(['b'], 'b.png', { type: 'image/png' })] })
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await vi.waitFor(() => expect(request.mock.calls.filter(([, method]) => method === 'mobile.term.upload')).toHaveLength(2))
  })
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(chatInput(), '先看 [b.png] 再看 [a.png]')
    chatInput().dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(() => button('发送').click())
  expect(send).toHaveBeenCalledWith('先看 [b.png] 再看 [a.png]', ['/work/pasted files/b.png', '/work/pasted files/a.png'],
    expect.any(Function), ['data:image/png;base64,Yg==', 'data:image/png;base64,YQ=='])
})

it('窄屏用悬浮按钮切换视图，拖动只移动并记住落点，不触发切换', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(max-width: 460px)', addEventListener() {}, removeEventListener() {},
  }))
  vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(360)
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockReturnValue({ top: 0, right: 360, height: 800 } as DOMRect)
  createChat.mockImplementation((_rpc, _screen, push) => ({ start: () => push(state), dispose() {}, setVisible() {}, setConnection() {} }))
  try {
    await mount('chat')
    const float = () => host.querySelector<HTMLButtonElement>('.qn-view-float')!
    expect(host.querySelector('[aria-label="终端视图"]')).toBeNull()
    expect(float().getAttribute('aria-label')).toBe('切换到终端')
    expect([float().style.top, float().style.right]).toEqual(['60px', '0px'])

    const pointer = (type: string, clientX: number, clientY: number) => act(() => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY })
      Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } })
      float().dispatchEvent(event)
    })
    const click = () => act(() => { float().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
    await pointer('pointerdown', 340, 80)
    await pointer('pointermove', 280, 180)
    await pointer('pointerup', 280, 180)
    await click()
    expect(float().getAttribute('aria-label')).toBe('切换到终端')
    expect([float().style.top, float().style.right]).toEqual(['160px', '60px'])

    // 手指轻微抖动仍算点按，切换后落点不变。
    await pointer('pointerdown', 280, 180)
    await pointer('pointermove', 283, 182)
    await pointer('pointerup', 283, 182)
    await click()
    expect(float().getAttribute('aria-label')).toBe('切换到聊天')
    expect([float().style.top, float().style.right]).toEqual(['160px', '60px'])

    await pointer('pointerdown', 280, 180)
    await pointer('pointermove', 350, 180)
    await pointer('pointerup', 350, 180)
    expect(float().style.right).toBe('0px')
    expect(JSON.parse(localStorage.getItem('qn.mobile.terminalViewFloat')!)).toEqual({ top: 160, right: 0 })
    await click()

    // 贴边后保持半隐藏，滑动内容前后都不动；点一下滑出，再点才切换，切换后仍贴边。
    const docked = () => float().hasAttribute('data-docked')
    expect(docked()).toBe(true)
    expect(float().style.transform).toBe('translateX(18px)')
    const touch = (type: string) => act(() => { host.querySelector('.qn-terminal-stage')!.dispatchEvent(new Event(type, { bubbles: true })) })
    vi.useFakeTimers()
    await touch('touchmove')
    await touch('touchend')
    await act(() => { vi.advanceTimersByTime(1000) })
    expect(docked()).toBe(true)
    await click()
    expect(docked()).toBe(false)
    expect(float().getAttribute('aria-label')).toBe('切换到聊天')
    await act(() => { vi.advanceTimersByTime(3000) })
    expect(docked()).toBe(true)
    await click()
    await click()
    expect(float().getAttribute('aria-label')).toBe('切换到终端')
    expect(float().style.right).toBe('0px')
    expect(docked()).toBe(true)
    expect(float().style.transform).toBe('translateX(18px)')
  } finally {
    vi.useRealTimers()
    rect.mockRestore()
    vi.restoreAllMocks()
  }
})

it('终端回放超出缓冲时只在终端视图提示，聊天仍可翻阅历史', async () => {
  request.mockImplementation(async (_project, method) => {
    if (method === 'mobile.term.list') return { terminals: [terminal] }
    if (method === 'mobile.term.attach') return {
      ...terminal, mode: 'resync', lastSeq: 20, chunks: [{ seq: 20, data: btoa('abc') }],
    }
    return {}
  })
  const earlier = vi.fn().mockResolvedValue(undefined)
  createChat.mockImplementation((_rpc, _screen, push) => ({
    start: () => push(state), earlier, setVisible: vi.fn(), dispose: vi.fn(),
  }))

  await mount('chat')
  await act(() => flushXterm())
  const warning = '部分历史超出目标的输出缓冲'
  expect(host.textContent).not.toContain(warning)
  await act(() => button('查看更早消息').click())
  expect(earlier).toHaveBeenCalledOnce()
  await terminalAction('转到终端')
  expect(host.textContent).toContain(warning)
  await act(() => button('聊天').click())
  expect(host.textContent).not.toContain(warning)
  expect(host.querySelector('.qn-terminal-chat strong')?.textContent).toBe('一条回复')
})

it.each([
  ['补读到铺满首屏为止', 2, 2],
  ['读取失败时只试一次，保留手动入口', 0, 1],
] as const)('打开历史会话内容不足一屏时%s', async (_name, pages, calls) => {
  let loaded = 0
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => 400 + loaded * 100)
  try {
    let publish!: (value: TerminalChatState) => void
    const earlier = vi.fn(async () => {
      // 补读期间不闪出翻页按钮。
      expect(button('查看更早消息')).toBeUndefined()
      if (loaded >= pages) return
      loaded++
      publish({ ...state, historyBefore: 'page-' + loaded, items: [
        ...Array.from({ length: loaded }, (_, index) => ({ kind: 'agent' as const, id: 'old-' + (loaded - index), text: '更早', streaming: false })), ...state.items] })
    })
    createChat.mockImplementation((_rpc, _screen, push) => {
      publish = push
      return { start: () => push({ ...state, historyBefore: 'page-0' }), earlier, setVisible: vi.fn(), dispose: vi.fn() }
    })
    await mount('chat')
    flushXterm()
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(earlier).toHaveBeenCalledTimes(calls)
    expect(button('查看更早消息')).toBeDefined()
  } finally {
    vi.restoreAllMocks()
  }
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
  expect(setVisible).toHaveBeenLastCalledWith(true, expect.any(Boolean))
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
  { label: '新建对话', launch: { kind: 'claude', newChat: true }, saved: false },
  { label: '新建分支', launch: { kind: 'claude', from: 'session-a', fork: true, forkName: '原对话（分支）' }, saved: true },
] as const)('$label 等待目标终端时不接回或显示已有聊天', async ({ launch, saved }) => {
  const created: TermInfo = { ...terminal, args: [], termId: 'new-pty', agent: { ...launch, sessionId: 'new-id' } }
  const newChat = 'newChat' in launch
  const opening = Promise.withResolvers<typeof created>()
  const refreshing = Promise.withResolvers<{ terminals: TermInfo[] }>()
  // 新建聊天和分支都不等终端列表返回。
  let listResponse: Promise<{ terminals: TermInfo[] }> | undefined = refreshing.promise
  if (saved) saveTerminalPreferences(`qn.mobile.terminals:${JSON.stringify(['desktop', project.targetId, project.id, project.path])}`,
    { selectedId: terminal.termId, names: {} })
  const previous = request.getMockImplementation()!
  request.mockImplementation(async (...args) => {
    if (args[1] === 'mobile.term.list' && listResponse) return listResponse
    if (args[1] === 'mobile.term.open') return opening.promise
    if (args[1] === 'mobile.term.attach' && args[2]?.termId === created.termId) {
      return { ...created, mode: 'replay', chunks: [{ seq: 1, data: btoa('abc') }] }
    }
    return previous(...args)
  })
  let publishChat: ((state: TerminalChatState) => void) | undefined
  const blank = { ...state, items: [], hasEarlier: false }
  createChat.mockImplementation((_rpc, _screen, publish) => {
    publishChat = publish
    return { start: () => publish(newChat ? { ...blank, writable: false, starting: true } : blank), dispose: vi.fn() }
  })
  await mount('chat', launch)
  expect(request.mock.calls.filter(([, method]) => method === 'mobile.term.open').map(([, , params]) => params?.agent)).toEqual([launch])
  expect(host.textContent).toContain(newChat ? '新建等待中' : '正在新建终端…')
  // 创建终端与等 CLI 就绪共用同一处整页等待，不在两个阶段各显示一次。
  const wait = host.querySelector('.qn-launch-wait')
  expect(!!wait).toBe(newChat)
  expect(host.textContent).not.toContain('正在读取可接回的项目终端…')
  expect(host.textContent).not.toContain('一条回复')
  expect(createChat).not.toHaveBeenCalled()
  expect(request.mock.calls.some(([, method]) => method === 'mobile.term.attach')).toBe(false)

  await act(() => useApp.setState({ eventsConnected: false }))
  listResponse = refreshing.promise
  await act(() => useApp.setState({ eventsConnected: true }))
  await act(() => opening.resolve(created))
  listResponse = Promise.resolve({ terminals: [{ ...terminal, args: [] }, created] })
  await act(() => refreshing.resolve({ terminals: [{ ...terminal, args: [] }] }))

  expect(request.mock.calls.filter(([, method]) => method === 'mobile.term.attach').map(([, , params]) => params?.termId)).toEqual([created.termId])
  expect(createChat.mock.calls.map(([, , , binding]) => binding)).toEqual([{ termId: 'new-pty', sessionId: 'new-id' }])
  expect(host.querySelector('.qn-terminal-stage[data-chat] > .qn-chat-header')).not.toBeNull()
  expect(host.querySelector('.qn-terminal-stage[data-chat] > .qn-chat-surface:not([data-covered])')).not.toBeNull()
  expect(chatInput().value).toBe('')
  expect(host.textContent).not.toContain('一条回复')
  if (newChat) {
    expect(host.textContent?.match(/新建等待中/g)).toHaveLength(1)
    expect(host.querySelectorAll('.qn-launch-wait')).toHaveLength(1)
    expect(host.textContent).not.toContain('正在接回终端…')
    await act(() => { flushXterm(); publishChat?.(blank) })
    expect(host.textContent).not.toContain('新建等待中')
    expect(host.querySelector('.qn-launch-wait')).toBeNull()
  }
})

it.each([true, false])('新聊天首条消息送达后先在对话列表占位（新聊天 %s）', async (newChat) => {
  const rememberSentThread = vi.fn()
  const send = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
  const previousRemember = useApp.getState().rememberSentThread
  const previous = request.getMockImplementation()!
  request.mockImplementation(async (...args) => args[1] === 'mobile.term.list'
    ? { terminals: [{ ...terminal, agent: { ...terminal.agent!, ...(newChat ? { newChat: true } : {}) } }] } : previous(...args))
  createChat.mockImplementation((_rpc, _screen, push) => ({ start: () => push(state), send, dispose() {} }))
  useApp.setState({ rememberSentThread })
  try {
    await mount('chat')
    flushXterm()
    await act(() => editMessage('看看日志'))
    await act(() => button('发送').click())
    // 未确认送达时不占位，避免列表里出现不存在的对话。
    expect(rememberSentThread).not.toHaveBeenCalled()
    await act(() => button('发送').click())
    expect(send).toHaveBeenCalledTimes(2)
    expect(rememberSentThread.mock.calls).toEqual(newChat
      ? [[{ desktopId: 'desktop', targetId: project.targetId, agent: 'claude', threadId: 'session-a' }, project.path, '看看日志']] : [])
  } finally {
    useApp.setState({ rememberSentThread: previousRemember })
  }
})

it('手机聊天复用项目文件搜索，触摸与键盘选中后按 CLI 规则引用，不直接提交', async () => {
  const send = vi.fn().mockResolvedValue(true)
  createChat.mockImplementation((_rpc, _screen, push) => ({ start: () => push(state), send, dispose() {} }))
  const file = { name: 'a b.ts', path: 'src/a b.ts', kind: 'file', mtimeMs: 1, size: 20 } as const
  vi.mocked(suggestFiles).mockResolvedValue([file, { ...file, path: 'test/a.ts' }])
  await mount('chat')
  flushXterm()
  expect(chatInput().placeholder).toBe('和 Claude 一起工作')
  await act(() => {
    chatInput().focus()
    editMessage('分析 @a')
  })
  await act(() => chatInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })))
  expect(send).not.toHaveBeenCalled()
  await act(async () => vi.waitFor(() => expect(suggestFiles).toHaveBeenCalledOnce()))
  expect(suggestFiles).toHaveBeenCalledWith(project, 'a', expect.any(AbortSignal), 'desktop')
  await act(() => button(file.path).click())
  expect(chatInput().value).toBe('分析 @"src/a b.ts" ')
  expect(button(file.path)).toBeUndefined()
  await act(() => editMessage('再看 @test'))
  await act(async () => vi.waitFor(() => expect(suggestFiles).toHaveBeenCalledTimes(2)))
  const key = (name: string, isComposing = false) => {
    chatInput().dispatchEvent(new KeyboardEvent('keydown', { key: name, isComposing, bubbles: true, cancelable: true }))
  }
  await act(() => key('Enter', true))
  expect(chatInput().value).toBe('再看 @test')
  await act(() => key('ArrowDown'))
  await act(() => key('Enter'))
  expect(chatInput().value).toBe('再看 @test/a.ts ')
  expect(send).not.toHaveBeenCalled()
  await act(() => button('发送').click())
  expect(send).toHaveBeenCalledWith('再看 @test/a.ts ', undefined, expect.any(Function))
})

it('退到终端时取消文件查找，未支持的命令保留草稿并提供终端入口', async () => {
  const send = vi.fn()
  createChat.mockImplementation((_rpc, _screen, push) => ({ start: () => push({ ...state, pathMessages: true }), send, dispose() {} }))
  vi.mocked(suggestFiles).mockResolvedValue([])
  await mount('chat')
  flushXterm()
  await act(() => editMessage('@tmp'))
  await act(async () => vi.waitFor(() => expect(suggestFiles).toHaveBeenCalledOnce()))
  expect(host.textContent).toContain('没有匹配的文件')
  const signal = vi.mocked(suggestFiles).mock.calls[0]![2]
  await terminalAction('转到终端')
  expect(signal?.aborted).toBe(true)
  await act(() => button('聊天').click())
  await act(() => editMessage('/unknown'))
  expect(host.textContent).not.toContain('请在终端中输入命令。')
  await act(() => button('发送').click())
  expect(host.textContent).toContain('请在终端中输入命令。')
  await act(() => button('转到终端').click())
  expect(chatInput().value).toBe('/unknown')
  expect(send).not.toHaveBeenCalled()
  await act(() => button('聊天').click())
  await act(() => editMessage('/server-mgmt/ccusage 新增重启'))
  expect(button('发送').disabled).toBe(false)
  expect(host.textContent).not.toContain('请在终端中输入命令。')
})

it('技能名后直接写中文参数时可发送，并在发送时补空格', async () => {
  const send = vi.fn(async () => true)
  createChat.mockImplementation((_rpc, _screen, push) => ({ start: () => push({ ...state,
    skills: [{ name: 'sshctl', description: '', scope: 'user' }] }), send, dispose() {} }))
  await mount('chat')
  flushXterm()
  await act(() => editMessage('/sshctl关闭服务'))
  expect(host.textContent).not.toContain('请在终端中输入命令。')
  await act(() => button('发送').click())
  expect(send).toHaveBeenCalledWith('/sshctl 关闭服务', undefined, expect.any(Function))
})

it('迟到的回执只清除原草稿，不影响重新输入的相同内容', async () => {
  const send = vi.fn().mockResolvedValue(false)
  createChat.mockImplementation((_rpc, _screen, push) => ({ start: () => push(state), send, dispose() {} }))
  await mount('chat')
  flushXterm()
  await act(() => editMessage('旧草稿'))
  await act(() => button('发送').click())
  expect(chatInput().value).toBe('旧草稿')
  await act(() => send.mock.calls[0]![2]())
  expect(chatInput().value).toBe('')
  await act(() => editMessage('第二条'))
  await act(() => button('发送').click())
  await act(() => editMessage('新的草稿'))
  await act(() => editMessage('第二条'))
  await act(() => send.mock.calls[1]![2]())
  expect(chatInput().value).toBe('第二条')
  expect(send).toHaveBeenCalledTimes(2)
})

it('引用斜杠命令时使用聊天引文格式，不调用终端命令', async () => {
  const send = vi.fn().mockResolvedValue(true)
  const dialog = HTMLDialogElement.prototype
  const methods = ['showModal', 'close'] as const
  for (const method of methods) Object.defineProperty(dialog, method, { configurable: true, value: vi.fn() })
  try {
    createChat.mockImplementation((_rpc, _screen, push) => ({
      start: () => push({ ...state, items: [{ ...state.items[0]!, text: '/permissions' }],
        skills: [{ name: 'sshctl', description: '', scope: 'user', multilineArgs: true }] }),
      send, dispose() {},
    }))
    await mount('chat')
    flushXterm()
    const quoteCommand = async () => {
      await act(() => button('消息操作').click())
      expect(button('回复')).toBeUndefined()
      for (const selector of ['dialog[aria-label="消息操作"]', 'dialog[aria-label="引用"]', '.qn-quote-draft']) {
        await act(() => [...host.querySelectorAll<HTMLButtonElement>(selector + ' button')].find(item => item.textContent === '引用')!.click())
      }
    }
    await quoteCommand()
    expect(chatInput().value).toBe('')
    expect(send).not.toHaveBeenCalled()
    await act(() => button('发送').click())
    expect(send).toHaveBeenCalledWith('> /permissions', undefined, expect.any(Function))
    // 技能带引用时 /技能名 仍在开头，引用接在参数后面。
    await quoteCommand()
    await act(() => editMessage('/sshctl 检查'))
    await act(() => button('发送').click())
    expect(send).toHaveBeenLastCalledWith('/sshctl 检查\n\n> /permissions', undefined, expect.any(Function))
    expect(host.querySelector('.qn-terminal-stage > .qn-chat-header + .qn-chat-surface')).not.toBeNull()
  } finally {
    for (const method of methods) Reflect.deleteProperty(dialog, method)
  }
})

it('手机终端聊天不保留顶部工具栏，定位引用时展开查找栏', async () => {
  createChat.mockImplementation((_rpc, _screen, push) => ({
    start: () => push({
      ...state, items: [{ kind: 'user', id: 'u', text: '> 原文\n评论' }], rewindPicker: true,
      history: { hasUser: true, editable: new Set(['u']) },
    }), dispose() {},
  }))
  await mount('chat')
  flushXterm()
  const toolbar = () => host.querySelector('.qn-terminal-chat [role="search"]')
  expect(toolbar()).toBeNull()
  for (const label of ['分支与回退', '任务树', '查找对话正文']) expect(button(label)).toBeUndefined()
  await act(() => button('查找引用原文').click())
  expect(toolbar()?.querySelector('input')?.value).toBe('原文')
  await act(() => button('关闭对话查找').click())
  expect(toolbar()).toBeNull()
})

it('未启用 SDK 时，从终端操作复制完整对话只读终端会话记录', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }))
  createChat.mockImplementation((_rpc, _screen, push) => ({ start: () => push(state), dispose() {} }))
  await mount('chat')
  const base = request.getMockImplementation()!
  request.mockImplementation(async (...args) => args[1] === 'mobile.term.chatRead'
    ? { entries: [{ kind: 'user', id: 'u', text: '检查项目' }, { kind: 'assistant', id: 'a', text: '已完成' }], writable: true, revision: '0' }
    : base(...args))
  await terminalAction('复制完整对话为 Markdown')
  await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('# 未命名对话\n\n## 用户\n\n检查项目\n\n## Claude\n\n已完成\n'))
  expect(request).toHaveBeenCalledWith(project, 'mobile.term.chatRead', { termId: 'claude-pty', sessionId: 'session-a' }, 'desktop')
})

it('从终端操作触屏查找正文，切回终端只提供输出搜索，草稿不变', async () => {
  const methods = ['showModal', 'close'] as const
  for (const name of methods) Object.defineProperty(HTMLDialogElement.prototype, name, {
    configurable: true, value(this: HTMLDialogElement) { this.open = name === 'showModal' },
  })
  try {
    createChat.mockImplementation((_rpc, _screen, push) => ({ start: () => push(state), dispose() {} }))
    await mount('chat')
    flushXterm()
    await act(() => editMessage('保留草稿'))
    await act(() => button('终端操作').click())
    expect(button('搜索输出')).toBeUndefined()
    await act(() => button('查找对话正文').click())
    expect(host.querySelector('dialog')).toBeNull()
    expect(document.activeElement).toBe(host.querySelector('[role="search"] input'))
    await terminalAction('转到终端')
    await act(() => button('终端操作').click())
    expect(button('查找对话正文')).toBeUndefined()
    expect(button('搜索输出')).toBeDefined()
    expect(chatInput().value).toBe('保留草稿')
  } finally {
    await act(() => root.render(null))
    for (const name of methods) Reflect.deleteProperty(HTMLDialogElement.prototype, name)
  }
})

it('手机终端历史消息可以继续和回退重发，保留原草稿', async () => {
  const send = vi.fn().mockResolvedValue(true)
  const resend = vi.fn().mockResolvedValue(false)
  const methods = ['showModal', 'close'] as const
  for (const name of methods) Object.defineProperty(HTMLDialogElement.prototype, name, {
    configurable: true, value(this: HTMLDialogElement) { this.open = name === 'showModal' },
  })
  try {
    createChat.mockImplementation((_rpc, _screen, push) => ({
      start: () => push({
        ...state, canRewindTo: true, items: [{ kind: 'user', id: 'u', text: '原始问题' }], rewindPicker: true,
        history: { hasUser: true, editable: new Set(['u']), interruptedUserId: 'u' },
      }), send, resend, dispose() {},
    }))
    await mount('chat')
    flushXterm()
    const sendButton = () => host.querySelector<HTMLButtonElement>('.qn-terminal-chat .qn-send-button')!
    expect(sendButton().ariaLabel).toBe('继续')
    await act(() => sendButton().click())
    expect(send).toHaveBeenCalledExactlyOnceWith('继续')
    send.mockClear()
    await act(() => editMessage('未发送的草稿'))
    expect(sendButton().ariaLabel).toBe('发送')
    await act(() => button('继续').click())
    expect(send).toHaveBeenCalledExactlyOnceWith('继续')
    await act(() => button('编辑消息').click())
    const field = host.querySelector<HTMLTextAreaElement>('.qn-revision-editor textarea')!
    expect(field.value).toBe('原始问题')
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '新一轮问题')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(() => button('重新发送').click())
    expect(resend).toHaveBeenCalledExactlyOnceWith('u', '新一轮问题', undefined, expect.any(Function), undefined)
    expect(send).toHaveBeenCalledOnce()
    expect(field.value).toBe('新一轮问题')
    await act(() => resend.mock.calls.at(-1)![3]())
    expect(host.querySelector('.qn-revision-editor')).toBeNull()
    expect(chatInput().value).toBe('未发送的草稿')
  } finally {
    for (const name of methods) Reflect.deleteProperty(HTMLDialogElement.prototype, name)
  }
})

it('编辑带图的已发消息时显示缩略图和图片标签，移除后只重新上传剩余图片', async () => {
  const long = '12345678901234567890abcdefg.png'
  const urls = ['YQ==', 'Yg==', 'Yw=='].map((data) => `data:image/png;base64,${data}`)
  const note = (names: string[]) => '\n\n附图编号（按本条消息中图片的先后顺序）：\n' + names.map((name, index) => `${index + 1}. [${name}]`).join('\n')
  const resend = vi.fn().mockResolvedValue(true)
  createChat.mockImplementation((_rpc, _screen, push) => ({
    start: () => push({ ...state, canRewindTo: true, history: { hasUser: true, editable: new Set(['u']) },
      items: [{ kind: 'user', id: 'u', text: `看 [a.png] [${long}] [c.png]${note(['a.png', long, 'c.png'])}`, images: urls }] }),
    resend, dispose() {},
  }))
  await mount('chat')
  flushXterm()
  await act(() => button('编辑消息').click())
  const dialog = host.querySelector('dialog[aria-label="编辑并重发"]')!
  const field = dialog.querySelector<HTMLTextAreaElement>('.qn-revision-editor textarea')!
  const labels = () => [...dialog.querySelectorAll<HTMLElement>('.qn-composer-image-reference [data-label]')].map((item) => item.dataset.label)
  expect(field.value).toBe(`看 [a.png] [${long}] [c.png]`)
  expect(labels()).toEqual(['a.png', '12345678…abcdefg.png', 'c.png'])
  expect([...dialog.querySelectorAll('.qn-composer-image img')].map((image) => image.getAttribute('src'))).toEqual(urls)
  await act(() => dialog.querySelector<HTMLElement>('[data-inline-code="[c.png]"]')!.click())
  expect(host.querySelector('[aria-label="图片位置"]')?.textContent).toBe('3 / 3')
  await act(() => host.querySelector<HTMLButtonElement>('dialog[aria-label="c.png"] button[aria-label="关闭"]')!.click())
  await act(() => dialog.querySelector<HTMLButtonElement>('[aria-label="移除图片 a.png"]')!.click())
  expect(field.value).toBe(`看 [${long}] [c.png]`)
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, `只看 [${long}]`)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(dialog.querySelectorAll('.qn-composer-image')).toHaveLength(1)
  await act(() => button('重新发送').click())
  await vi.waitFor(() => expect(resend).toHaveBeenCalledOnce())
  expect(resend).toHaveBeenCalledWith('u', `只看 [${long}]`, [`/work/pasted files/${long}`], expect.any(Function), [urls[1]])
})

it('编辑已发消息时粘贴的图片显示缩略图和标签，与正文一起上传重发，也可移除', async () => {
  const resend = vi.fn().mockResolvedValue(true)
  const urls = ['data:image/png;base64,YQ==', 'data:image/png;base64,Yg==']
  const prepare = vi.spyOn(browserImages, 'prepareBrowserImages').mockResolvedValue({ skipped: 1, heifUnsupported: 0, overLimit: 0,
    images: [{ name: 'a.png', mime: 'image/png', dataUrl: urls[0]! }, { name: 'b.png', mime: 'image/png', dataUrl: urls[1]! }] })
  createChat.mockImplementation((_rpc, _screen, push) => ({
    start: () => push({ ...state, canRewindTo: true, history: { hasUser: true, editable: new Set(['u']) }, items: [{ kind: 'user', id: 'u', text: 'fix' }] }),
    resend, dispose() {},
  }))
  await mount('chat')
  flushXterm()
  await act(() => button('编辑消息').click())
  const dialog = host.querySelector('dialog[aria-label="编辑并重发"]')!
  const field = dialog.querySelector<HTMLTextAreaElement>('.qn-revision-editor textarea')!
  try {
    await act(async () => {
      const event = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', { value: { files: [new File(['x'], 'a.png')], getData: () => '' } })
      field.dispatchEvent(event)
    })
    expect(field.value).toContain('[a.png] [b.png]')
    expect(dialog.textContent).toContain('有 1 张图片无法添加')
    expect([...dialog.querySelectorAll('.qn-composer-image img')].map((image) => image.getAttribute('src'))).toEqual(urls)
    await act(() => dialog.querySelector<HTMLButtonElement>('[aria-label="移除图片 a.png"]')!.click())
    expect(field.value).not.toContain('a.png')
    await act(() => button('重新发送').click())
    await vi.waitFor(() => expect(resend).toHaveBeenCalledOnce())
    expect(resend).toHaveBeenCalledWith('u', expect.stringMatching(/fix.*\[b\.png\]|\[b\.png\].*fix/), ['/work/pasted files/b.png'], expect.any(Function), [urls[1]])
  } finally {
    prepare.mockRestore()
  }
})

it('手机发送途中切到其他终端，之后收到送达确认时清除原终端的草稿', async () => {
  const other = { ...terminal, termId: 'other-pty', agent: { kind: 'claude', sessionId: 'session-b' } }
  const previous = request.getMockImplementation()!
  request.mockImplementation(async (...args) => {
    if (args[1] === 'mobile.term.list') return { terminals: [terminal, other] }
    if (args[1] === 'mobile.term.attach' && args[2]?.termId === other.termId) return { ...other, mode: 'replay', chunks: [] }
    return previous(...args)
  })
  let finish!: (sent: boolean) => void
  const send = vi.fn((_text: string, _images?: string[], _confirm?: () => void) => new Promise<boolean>((resolve) => { finish = resolve }))
  createChat.mockImplementation((_rpc, _screen, push) => ({ start: () => push(state), send, dispose() {} }))
  const switchTerminal = async () => {
    await act(() => button('切换终端').click())
    await act(() => host.querySelector<HTMLButtonElement>('.qn-terminal-option button[aria-pressed="false"]')!.click())
    flushXterm()
  }
  await mount('chat')
  flushXterm()
  await act(() => editMessage('优化UI'))
  await act(() => button('发送').click())
  await switchTerminal()
  await act(() => finish(false))
  await switchTerminal()
  expect(chatInput().value).toBe('优化UI')
  await switchTerminal()
  await act(() => send.mock.calls[0]![2]!())
  await switchTerminal()
  expect(chatInput().value).toBe('')
})

it('手机切回已读的终端对话时保留原记录，后台只读取新增消息', async () => {
  const { createTerminalChat } = await vi.importActual<typeof import('@qn/codex-client')>('@qn/codex-client')
  createChat.mockImplementation(createTerminalChat)
  const a = { ...terminal, termId: 'history-pty-a', agent: { kind: 'claude', sessionId: 'history-a' } }
  const b = { ...a, termId: 'history-pty-b', agent: { kind: 'claude', sessionId: 'history-b' } }
  let finishRead!: (page: TerminalChatReadResult) => void
  const pending = new Promise<TerminalChatReadResult>((resolve) => { finishRead = resolve })
  request.mockImplementation(async (_project, method, params) => {
    if (method === 'mobile.term.list') return { terminals: [a, b] }
    if (method === 'mobile.term.attach') return { ...(params?.termId === a.termId ? a : b), mode: 'replay', chunks: [] }
    if (method === 'mobile.term.chatRead') {
      if (params?.after) return pending
      const session = params?.sessionId
      return {
        entries: [{ kind: 'user', id: session, text: '手机正文 ' + session }],
        after: session + '-cursor', writable: false, revision: '0',
      }
    }
    return {}
  })
  const switchTerminal = async () => {
    await act(() => button('切换终端').click())
    await act(() => host.querySelector<HTMLButtonElement>('.qn-terminal-option button[aria-pressed="false"]')!.click())
  }
  await mount('chat')
  expect(host.textContent).toContain('手机正文 history-a')
  await switchTerminal()
  expect(host.textContent).toContain('手机正文 history-b')
  expect(host.textContent).not.toContain('手机正文 history-a')
  await switchTerminal()
  expect(host.textContent).toContain('手机正文 history-a')
  expect(host.textContent).not.toContain('手机正文 history-b')
  expect(request).toHaveBeenCalledWith({ id: project.id, targetId: project.targetId }, 'mobile.term.chatRead',
    expect.objectContaining({ sessionId: 'history-a', after: 'history-a-cursor' }), 'desktop')
  await act(() => finishRead({
    entries: [{ kind: 'assistant', id: 'history-a-new', text: '手机补读的回复' }],
    after: 'new-cursor', writable: false, revision: '1',
  }))
  expect(host.textContent).toContain('手机正文 history-a')
  expect(host.textContent).toContain('手机补读的回复')
})

it.each(['终端操作', '消息操作'])('手机从「%s」新开分支终端，切回来源会话还能继续原草稿', async (entry) => {
  const created = { ...terminal, termId: 'forked-pty', agent: { kind: 'claude', from: 'session-a', fork: true, sessionId: 'session-b' } }
  const previous = request.getMockImplementation()!
  let opened = false
  request.mockImplementation(async (...args) => {
    if (args[1] === 'mobile.term.open') {
      opened = true
      return { ...created, created: true }
    }
    if (opened && args[1] === 'mobile.term.list') return { terminals: [terminal, created] }
    if (args[1] === 'mobile.term.attach' && args[2]?.termId === created.termId) {
      return { ...created, mode: 'replay', chunks: [] }
    }
    return previous(...args)
  })
  createChat.mockImplementation((_rpc, _screen, push) => ({
    start: () => push({ ...state, working: true, history: { hasUser: true, editable: new Set() }, items: [
      { kind: 'user', id: 'u1', text: '第一个问题' }, ...state.items,
      { kind: 'user', id: 'u2', text: '正在处理的问题' },
    ] }), dispose() {},
  }))
  await mount(entry === '终端操作' ? 'chat' : undefined)
  if (entry === '消息操作') await act(() => button('聊天').click())
  flushXterm()
  await act(() => editMessage('来源草稿'))
  const methods = ['showModal', 'close'] as const
  for (const name of methods) Object.defineProperty(HTMLDialogElement.prototype, name, {
    configurable: true, value(this: HTMLDialogElement) { this.open = name === 'showModal' },
  })
  try {
    await act(() => button(entry).click())
    const action = entry === '消息操作' ? '新建对话继续' : '创建分支对话'
    const fork = [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((item) => item.textContent === action)!
    await act(() => fork.click())
    expect(host.querySelector('dialog')).toBeNull()
    expect(request.mock.calls.some(([, method]) => method === 'mobile.term.close')).toBe(false)
    const opens = request.mock.calls.filter(([, method]) => method === 'mobile.term.open')
    expect(opens).toHaveLength(1)
    expect(opens[0]?.[2]?.agent).toMatchObject({ kind: 'claude', from: 'session-a', fork: true })
    expect(chatInput().value).toBe('')
    expect(createChat.mock.calls.at(-1)?.[3]).toEqual({ termId: 'forked-pty', sessionId: 'session-b' })
    await act(() => button('切换终端').click())
    const source = host.querySelector<HTMLButtonElement>('.qn-terminal-option button[aria-pressed="false"]')!
    await act(() => source.click())
    expect(chatInput().value).toBe('来源草稿')
  } finally {
    await act(() => root.render(null))
    for (const name of methods) Reflect.deleteProperty(HTMLDialogElement.prototype, name)
  }
})

it('手机发送键排队并保留停止按钮，在独立编辑区保存修改不会覆盖主草稿', async () => {
  const methods = ['showModal', 'close'] as const
  for (const method of methods) Object.defineProperty(HTMLDialogElement.prototype, method, {
    configurable: true, value(this: HTMLDialogElement) { this.open = method === 'showModal' },
  })
  try {
    const enqueue = vi.fn().mockResolvedValue(true)
    const sendQueuedItem = vi.fn().mockResolvedValue(true)
    const beginQueueEdit = vi.fn().mockResolvedValue('v2')
    const finishQueueEdit = vi.fn().mockResolvedValue(true)
    let finishSteer!: (sent: boolean) => void
    const steer = vi.fn((text: string) => {
      publish({ ...busy, sending: true, delivery: 'sending', submission: { item: { kind: 'user', id: 'direct-steer', text, pending: true } } })
      return new Promise<boolean>((resolve) => { finishSteer = resolve })
    })
    const insert = vi.fn().mockResolvedValue(true)
    const busy = { ...state, working: true, canQueue: true, canSteer: true, canInsert: true }
    let publish!: (value: TerminalChatState) => void
    createChat.mockImplementation((_rpc, _screen, push) => {
      publish = push
      return { start: () => push(busy), enqueue, beginQueueEdit, finishQueueEdit, steer, insert, sendQueuedItem, dispose() {} }
    })
    await mount('chat')
    flushXterm()
    await act(() => editMessage('第一条'))
    expect(button('停止运行')).toBeDefined()
    expect(button('排队')).toBeDefined()
    await act(() => chatInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true })))
    expect(enqueue).toHaveBeenCalledExactlyOnceWith('第一条', [])
    expect(inputHistory.getEntries(JSON.stringify(['desktop', null, project.targetId, project.id]))[0]).toBe('第一条')
    expect(chatInput().value).toBe('')
    await act(() => editMessage('/compact'))
    expect(button('排队').disabled).toBe(true)
    await act(() => publish({ ...busy, queueCompact: true }))
    expect(button('排队').disabled).toBe(false)
    await act(() => editMessage('/commit-push all 打包'))
    await act(() => button('排队').click())
    expect(host.textContent).toContain('请在终端中输入命令。')
    expect(chatInput().value).toBe('/commit-push all 打包')
    await act(() => publish({ ...busy, queueSkills: true, skills: [{ name: 'commit-push', scope: 'user', description: '打包' }] }))
    expect(button('排队').disabled).toBe(false)
    await act(() => button('排队').click())
    expect(enqueue).toHaveBeenLastCalledWith('/commit-push all 打包', [])
    expect(chatInput().value).toBe('')
    await act(() => publish({ ...busy, queueItems: [{ text: '第一条', images: [] }], queueVersion: 'v1', queueItemDelivery: true }))
    await act(() => editMessage('保留这条'))
    const queue = host.querySelector('[aria-label="发送队列"]')!
    expect(queue.querySelector('summary')?.textContent).toContain('1 条消息排队')
    expect(queue.parentElement).toBe(chatInput().closest('.qn-composer-footer')?.parentElement)
    expect(queue.textContent).not.toMatch(/已暂停|继续排队|本端未安排发送/)
    await act(() => button('引导').click())
    expect(sendQueuedItem).toHaveBeenLastCalledWith(0, 'v1', 'steer')
    const item = { kind: 'user', id: 'steer-preview', text: '第一条', pending: true } as const
    const queueState = { ...busy, queueItems: [{ text: '第一条', images: [] }], queueVersion: 'v1', queueItemDelivery: true as const }
    await act(() => publish({ ...queueState, sending: true, delivery: 'sending', submission: { item } }))
    expect(host.querySelector('[data-chat-entry="steer-preview"] [aria-label="发送中"]')).toBeTruthy()
    await act(() => publish({ ...queueState, confirmedSteers: [{ item: { ...item, pending: false } }], delivery: 'queued' }))
    expect(host.querySelector('[data-chat-entry="steer-preview"] .qn-user-bubble')?.textContent).toContain(item.text)
    expect(host.querySelector('[data-chat-entry="steer-preview"] [aria-label="发送中"]')).toBeNull()
    await act(() => publish({ ...queueState, items: [{ ...item, id: 'steer-echo', pending: false }] }))
    expect(host.querySelector('[data-chat-entry="steer-preview"]')).toBeNull()
    expect(host.querySelector('[data-chat-entry="steer-echo"] .qn-user-bubble')?.textContent).toContain(item.text)
    await act(() => queue.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!.click())
    expect(host.querySelector('dialog[aria-label="排队消息"] blockquote')?.textContent).toBe('第一条')
    await act(() => button('插入').click())
    expect(sendQueuedItem).toHaveBeenLastCalledWith(0, 'v1', 'insert')
    expect(chatInput().value).toBe('保留这条')
    await act(() => queue.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!.click())
    await act(() => publish({ ...busy, queueItems: [{ text: '第一条', images: [] }], queueVersion: 'v2' }))
    expect(host.querySelector('dialog[aria-label="排队消息"]')).toBeNull()
    expect(beginQueueEdit).not.toHaveBeenCalled()
    await act(() => queue.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!.click())
    await act(() => button('重新编辑').click())
    expect(beginQueueEdit).toHaveBeenCalledExactlyOnceWith('v2')
    const field = host.querySelector<HTMLTextAreaElement>('[aria-label="排队消息正文"]')!
    expect(field.closest('.qn-composer')).not.toBeNull()
    expect(field.value).toBe('第一条')
    expect(button('引导')).toBeUndefined()
    expect(button('插入')).toBeUndefined()
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '修订')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(() => button('保存').click())
    expect(finishQueueEdit).toHaveBeenCalledWith([{ text: '修订', images: [] }], 'v2')
    expect(chatInput().value).toBe('保留这条')
    const send = () => host.querySelector<HTMLButtonElement>('.qn-terminal-chat .qn-send-button')!
    const chooseMode = async (label: string) => {
      await act(() => send().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
      const menu = host.querySelector('dialog[aria-label="发送方式"]')!
      const item = [...menu.querySelectorAll('button')].find((candidate) => candidate.textContent?.startsWith(label))
      expect(item).toBeDefined()
      await act(() => item!.click())
    }
    await chooseMode('引导')
    expect(steer).toHaveBeenCalledExactlyOnceWith('保留这条', expect.any(Function))
    expect(host.querySelector('[data-chat-entry="direct-steer"] .qn-user-bubble')?.textContent).toContain('保留这条')
    expect(chatInput().value).toBe('')
    await act(() => { publish(busy); finishSteer(false) })
    expect(chatInput().value).toBe('保留这条')
    await act(() => editMessage('换个方向'))
    await chooseMode('插入')
    expect(insert).toHaveBeenCalledExactlyOnceWith('换个方向', expect.any(Function))
    expect(chatInput().value).toBe('')
  } finally {
    for (const method of methods) Reflect.deleteProperty(HTMLDialogElement.prototype, method)
  }
})

it('重新编辑带图排队消息时显示短标签和缩略图，读不到的图片保留占位，标签与图片一起移除', async () => {
  const long = '12345678901234567890abcdefg.png'
  const images = ['/work/a/shot.png', '/work/b/shot.png', `/work/${long}`]
  const queued = { ...state, working: true, canQueue: true, queueItems: [{ text: `看 [shot.png] [shot-2.png] [${long}]`, images }], queueVersion: 'v1' }
  const finishQueueEdit = vi.fn().mockResolvedValue(true)
  createChat.mockImplementation((_rpc, _screen, push) => ({
    start: () => push(queued), beginQueueEdit: async () => 'v1', finishQueueEdit, dispose() {},
  }))
  const read = vi.spyOn(client.getGateway(), 'rpc').mockImplementation(async (_connection, _method, raw) => {
    const { path } = (raw as { params: { path: string } }).params
    if (path === images[1]) throw new Error('forbidden')
    return { path, content: 'YQ==', encoding: 'base64', size: 1, offset: 0, length: 1, truncated: false } as never
  })
  try {
    useApp.setState({ connections: [{ id: 'desktop', name: '电脑' }] as never })
    await mount('chat')
    flushXterm()
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="发送队列"] [aria-label="更多操作"]')!.click())
    await act(() => button('重新编辑').click())
    const field = host.querySelector<HTMLTextAreaElement>('[aria-label="排队消息正文"]')!
    const editor = field.closest('.qn-composer')!
    expect(field.value).toBe('看 [shot.png] [shot-2.png] [12345678…abcdefg.png]')
    expect(editor.querySelectorAll('.qn-composer-image-reference')).toHaveLength(3)
    expect(read).toHaveBeenCalledWith(expect.anything(), 'server.req',
      { targetId: 'local', method: 'fs.read', params: { path: images[0], encoding: 'base64' } })
    expect(editor.querySelectorAll('img.qn-composer-image-img')).toHaveLength(2)
    expect(editor.querySelector('[role="img"][aria-label="shot-2.png"]')).not.toBeNull()
    await act(() => button('移除图片 shot.png').click())
    expect(field.value).toBe('看 [shot-2.png] [12345678…abcdefg.png]')
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '改看 [12345678…abcdefg.png]')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(button('移除图片 shot-2.png')).toBeUndefined()
    await act(async () => {
      const paste = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(paste, 'clipboardData', { value: { files: [new File(['x'], 'log.txt')], getData: () => '' } })
      field.dispatchEvent(paste)
      expect(paste.defaultPrevented).toBe(true)
      await vi.waitFor(() => expect(request.mock.calls.some(([, method]) => method === 'mobile.term.upload')).toBe(true))
    })
    await act(() => button('保存').click())
    expect(finishQueueEdit).toHaveBeenCalledWith([{ text: `改看 [${long}]
@"/work/pasted files/log.txt"`, images: [images[2]] }], 'v1')
  } finally {
    read.mockRestore()
  }
})

it('手机上排队消息可能已送达时提示核对，不提供直接发送', async () => {
  const sendQueue = vi.fn().mockResolvedValue(true)
  const idle = { ...state, queueItems: [{ text: 'A', images: [] }], queued: ['A'], queueVersion: 'v1', queuePaused: true }
  let publish!: (value: TerminalChatState) => void
  createChat.mockImplementation((_rpc, _screen, push) => {
    publish = push
    return { start: () => push(idle), sendQueue, dispose() {} }
  })
  await mount('chat')
  flushXterm()
  expect(button('立即发送')).toBeDefined()
  expect(button('立即发送').closest('li')?.textContent).toContain('A')
  // 暂时不能写入时点按给出原因；终端留有草稿但可暂存时照常发送。
  await act(() => publish({ ...idle, writable: false }))
  await act(() => button('立即发送').click())
  expect(host.textContent).toContain('当前终端暂时无法输入')
  expect(sendQueue).not.toHaveBeenCalled()
  await act(() => publish({ ...idle, writable: false, canStashPrompt: true }))
  expect(button('立即发送').getAttribute('aria-disabled')).toBe('false')
  await act(() => button('立即发送').click())
  expect(sendQueue).toHaveBeenCalledOnce()
  expect(host.textContent).not.toContain('当前终端暂时无法输入')
  sendQueue.mockClear()
  await act(() => publish({ ...idle, working: true }))
  expect(button('立即发送')).toBeUndefined()
  expect(host.querySelector('[aria-label="发送队列"]')?.textContent).not.toMatch(/已暂停|继续排队|本端未安排发送/)
  await act(() => publish({ ...idle, queueUnverified: true }))
  expect(button('立即发送')).toBeUndefined()
  expect(host.textContent).toContain('上次排队消息可能已送达')
  expect(host.querySelector('[aria-label="发送队列"] summary')?.textContent).toContain('1 条消息排队')
  expect(button('移除排队消息 1').disabled).toBe(false)
  expect(sendQueue).not.toHaveBeenCalled()
})

async function attachPictures(...names: string[]) {
  await terminalAction('上传文件')
  await act(async () => {
    const picker = host.querySelector<HTMLInputElement>('input[type="file"]:not([accept])')!
    Object.defineProperty(picker, 'files', { value: names.map((name) => new File([name], name + '.png', { type: 'image/png' })) })
    picker.dispatchEvent(new Event('change', { bubbles: true }))
    await vi.waitFor(() => expect(request.mock.calls.filter(([, method]) => method === 'mobile.term.upload')).toHaveLength(names.length))
  })
}

it('技能可带图片发送；列表还没读到时先重读再发送', async () => {
  const skills = [{ name: 'agent-cli-x', description: '', scope: 'user' as const }]
  const send = vi.fn().mockResolvedValue(true)
  let publish!: (value: TerminalChatState) => void
  let loaded = false
  const loadSkills = vi.fn(async () => {
    if (!loaded) return undefined
    publish({ ...state, skills })
    return skills
  })
  createChat.mockImplementation((_rpc, _screen, push) => {
    publish = push
    return { start: () => push(state), send, loadSkills, dispose() {} }
  })
  await mount('chat')
  flushXterm()
  await attachPictures('a')
  await act(() => editMessage('/agent-cli-x 10.25 [a.png] fix'))
  loaded = true
  await act(async () => button('发送').click())
  const body = '/agent-cli-x 10.25 @"/work/pasted files/a.png" fix'
  expect(send).toHaveBeenCalledExactlyOnceWith(body, undefined, expect.any(Function))
  expect(chatInput().value).toBe('')
  expect(host.textContent).not.toContain('请在终端中输入命令。')
})

it('等待发送期间重新输入的相同文字也作为新草稿保留', async () => {
  let resolve!: (sent: boolean) => void
  const send = () => new Promise<boolean>((done) => { resolve = done })
  createChat.mockImplementation((_rpc, _screen, push) => ({ start: () => push(state), send, dispose() {} }))
  await mount('chat')
  flushXterm()
  await act(() => editMessage('继续'))
  await act(() => button('发送').click())
  await act(() => editMessage(''))
  await act(() => editMessage('继续'))
  await act(() => resolve(true))
  expect(chatInput().value).toBe('继续')
})

it('终端操作里的输入历史与同项目主聊共用，保留附件和草稿，确认前不记历史', async () => {
  const send = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
  createChat.mockImplementation((_rpc, _screen, push) => ({ start: () => push(state), send, dispose() {} }))
  const methods = ['showModal', 'close'] as const
  for (const name of methods) Object.defineProperty(HTMLDialogElement.prototype, name, {
    configurable: true, value(this: HTMLDialogElement) { this.open = name === 'showModal' },
  })
  const scope = JSON.stringify(['desktop', 'history-test', project.targetId, project.id])
  const press = (key: string) => act(() => {
    chatInput().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
  try {
    inputHistory.record(scope, '主聊的输入', [])
    inputHistory.record(JSON.stringify(['desktop', 'other', project.targetId, project.id]), '另一台电脑的输入', [])
    useApp.setState({ connections: [{ id: 'desktop', fp: 'history-test', name: '电脑', desktopName: '电脑', host: 'local', port: 38500, createdAt: 0 }] })
    await mount('chat')
    flushXterm()
    await press('ArrowUp')
    expect(chatInput().value).toBe('主聊的输入')
    await press('ArrowDown')
    expect(chatInput().value).toBe('')
    await act(() => editMessage('> 引文\n\n检查文件\n@"C:/my project/.qingcode/terminal-paste/001/doc.txt"'))
    await act(() => button('发送').click())
    expect(inputHistory.getEntries(scope)).toEqual(['主聊的输入'])
    await act(() => send.mock.calls[0]![2]())
    expect(inputHistory.getEntries(scope)).toEqual(['检查文件', '主聊的输入'])
    await act(() => editMessage('/usage'))
    await act(() => button('发送').click())
    expect(inputHistory.getEntries(scope)).toEqual(['检查文件', '主聊的输入'])
    await act(() => editMessage('已有草稿'))
    await attachPictures('photo')
    await act(() => button('终端操作').click())
    expect(button('创建分支对话')).toBeUndefined()
    await act(() => button('输入历史').click())
    expect(host.querySelector('dialog')?.textContent).not.toContain('另一台电脑的输入')
    await act(() => button('主聊的输入').click())
    expect(chatInput().value).toBe('已有草稿 [photo.png]\n\n主聊的输入')
    expect(button('移除图片 photo.png')).toBeDefined()
    expect(send).toHaveBeenCalledTimes(2)
    await terminalAction('转到终端')
    await act(() => button('终端操作').click())
    expect(button('输入历史')).toBeUndefined()
  } finally {
    await act(() => root.render(null))
    for (const name of methods) Reflect.deleteProperty(HTMLDialogElement.prototype, name)
  }
})

it('草稿图在正文显示文件名并可预览，移除时同步去掉标签，重开只恢复名称和路径', async () => {
  const send = vi.fn().mockResolvedValue(true)
  createChat.mockImplementation((_rpc, _screen, push) => ({ start: () => push(state), send, dispose() {} }))
  const methods = ['showModal', 'close'] as const
  for (const name of methods) Object.defineProperty(HTMLDialogElement.prototype, name, {
    configurable: true, value(this: HTMLDialogElement) { this.open = name === 'showModal' },
  })
  try {
    await mount('chat')
    flushXterm()
    await act(() => editMessage('看图'))
    await attachPictures('a', 'b')
    expect(chatInput().value).toBe('看图 [a.png] [b.png]')
    expect([...host.querySelectorAll('.qn-composer-image-reference')].map((item) => item.getAttribute('data-inline-code'))).toEqual(['[a.png]', '[b.png]'])
    expect(button('查看图片：a.png').querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,YQ==')
    expect(JSON.stringify(sessionStorage)).not.toContain('data:image')
    await act(() => button('查看图片：a.png').click())
    await act(() => button('下一张图片').click())
    expect(host.querySelector('[aria-label="图片位置"]')?.textContent).toBe('2 / 2')
    await act(() => host.querySelector<HTMLButtonElement>('dialog button[aria-label="关闭"]')!.click())
    await act(() => button('移除图片 a.png').click())
    expect(chatInput().value).toBe('看图 [b.png]')
    await act(() => root.render(null))
    await mount('chat')
    flushXterm()
    expect(button('查看图片：b.png')).toBeUndefined()
    expect(button('移除图片 b.png')).toBeDefined()
    expect(button('移除图片 a.png')).toBeUndefined()
    await act(() => button('发送').click())
    expect(send).toHaveBeenCalledExactlyOnceWith('看图 [b.png]', ['/work/pasted files/b.png'], expect.any(Function))
  } finally {
    await act(() => root.render(null))
    for (const name of methods) Reflect.deleteProperty(HTMLDialogElement.prototype, name)
  }
})

it('斜杠菜单按说明过滤，实体键盘和软键盘先补全，选词不提交', async () => {
  const send = vi.fn()
  useMobilePreferences.setState({ sendKey: 'send', terminalSendKey: 'newline' })
  createChat.mockImplementation((_rpc, _screen, push) => ({
    start: () => push({ ...state, skills: [{ name: 'demo', scope: 'repo', description: '检查用量' }] }), send, dispose() {},
  }))
  await mount('chat')
  flushXterm()
  const press = (key: string, isComposing = false) => act(() => {
    chatInput().dispatchEvent(new KeyboardEvent('keydown', { key, isComposing, bubbles: true, cancelable: true }))
  })
  await act(() => editMessage('/用量'))
  expect(button('/usage').textContent).toContain('用量')
  expect(button('/demo')).toBeDefined()
  await press('Enter', true)
  expect(chatInput().value).toBe('/用量')
  await press('ArrowDown')
  expect(button('/demo').getAttribute('aria-current')).toBe('true')
  await press('Tab')
  expect(chatInput().value).toBe('/demo ')
  await act(() => editMessage('/model'))
  await press('Enter')
  expect(chatInput().value).toBe('/model ')
  await act(() => editMessage('/us'))
  await press('Escape')
  expect(button('/usage')).toBeUndefined()
  expect(chatInput().value).toBe('/us')
  await act(() => editMessage('/demo'))
  await act(() => {
    chatInput().dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertLineBreak', bubbles: true, cancelable: true }))
  })
  expect(chatInput().value).toBe('/demo ')
  expect(send).not.toHaveBeenCalled()
})

it('终端聊天上翻后可划词引用并一键回到最新，保留已有草稿', async () => {
  let publish!: (value: TerminalChatState) => void
  createChat.mockImplementation((_rpc, _screen, push) => {
    publish = push
    return { start: () => push(state), dispose() {} }
  })
  await mount('chat')
  await act(() => editMessage('已有草稿'))
  const scroll = host.querySelector<HTMLElement>('.qn-terminal-chat .qn-scroll')!
  Object.defineProperties(scroll, { clientHeight: { value: 400 }, scrollHeight: { value: 1200 } })
  const move = (top: number) => act(() => {
    scroll.scrollTop = top
    scroll.dispatchEvent(new Event('scroll'))
  })
  await move(610)
  expect(button('回到最新消息')).toBeUndefined()
  await move(100)
  expect(button('回到最新消息')).toBeDefined()
  expect(scroll.querySelector('.qn-message-enter')).toBeNull()
  await act(() => publish({ ...state, items: [...state.items,
    { kind: 'agent', id: 'later', text: '第二条回复', streaming: false },
  ] }))
  expect(scroll.querySelector('.qn-message-enter')?.textContent).toContain('第二条回复')
  const selection = window.getSelection()!
  await act(() => {
    const text = scroll.querySelector('strong')!.firstChild!
    selection.setBaseAndExtent(text, 2, text, 4)
    document.dispatchEvent(new Event('selectionchange'))
  })
  await act(() => button('引用选中文字').click())
  expect(host.querySelector('.qn-quote-draft-text')?.textContent).toBe('回复')
  expect(chatInput().value).toBe('已有草稿')
  await act(() => host.querySelector<HTMLButtonElement>('.qn-quote-draft button')!.click())
  await act(() => button('1 条引用').click())
  expect(host.querySelector('.qn-sent-quote')?.textContent).toBe('回复')
  await act(() => button('删除引用').click())
  expect(button('1 条引用')).toBeUndefined()
  expect(chatInput().value).toBe('已有草稿')
  expect(button('引用选中文字')).toBeUndefined()
  expect(selection.toString()).toBe('')
  await act(() => button('回到最新消息').click())
  expect(scroll.scrollTop).toBe(1200)
  expect(button('回到最新消息')).toBeUndefined()
})

it('终端聊天链接与改动查看器跟随终端所在目标和 /cd 目录，不借用后台主聊的目标', async () => {
  createChat.mockImplementation((_rpc, _screen, push) => ({
    start: () => push({ ...state, working: true, items: [
      { kind: 'agent', id: 'a', text: '[入口](src/app.ts:12)', streaming: false },
      { kind: 'fileChange', id: 'c', status: 'completed', changes: [{ path: 'src/app.ts', kind: 'update', diff: '+hello' }] },
    ] }),
    dispose() {},
  }))
  const read = vi.spyOn(client, 'serverRpc').mockResolvedValue({ content: 'export {}' })
  try {
    useApp.setState({ selectedTargetId: 'other', connections: [
      { id: 'desktop', name: '电脑', desktopName: '电脑', host: 'local', port: 38500, fp: 'test', createdAt: 0 },
    ] })
    await mount('chat')
    const open = () => act(() => host.querySelector<HTMLElement>('.qn-terminal-chat .qn-path-link')!.click())
    await open()
    expect(useApp.getState().viewer).toMatchObject({ path: '/work/src/app.ts', line: 12, targetId: 'local' })
    await act(() => deliverTerminalEvent('desktop', {
      name: 'term.activity', targetId: project.targetId, projectId: project.id,
      payload: { termId: terminal.termId, busy: false, agentCwd: '/work/sub' },
    }))
    await open()
    expect(read).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      targetId: 'local', method: 'fs.read', params: expect.objectContaining({ path: '/work/sub/src/app.ts' }),
    }))
    const terminalSource = useApp.getState().viewer?.terminal
    expect(terminalSource).toEqual({ targetId: 'local', cwd: '/work/sub' })
    await act(async () => {
      host.querySelector<HTMLElement>('.qn-terminal-chat summary')!.click()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    })
    await act(() => button('查看 app.ts 的差异').click())
    expect(useApp.getState().viewer).toMatchObject({ mode: 'diff', diff: '+hello', targetId: 'local', cwd: '/work/sub' })
    expect(useApp.getState().selectedTargetId).toBe('other')
    expect(read).toHaveBeenCalledTimes(2)
  } finally {
    read.mockRestore()
  }
})

it.each(['permission', 'question'] as const)('用户主动在聊天内处理 %s，复用原终端且不代发按键', async (kind) => {
  const setVisible = vi.fn()
  const send = vi.fn()
  const requestOriginal = request.getMockImplementation()!
  const writes: string[] = []
  request.mockImplementation(async (...args) => {
    if (args[1] !== 'mobile.term.write') return requestOriginal(...args)
    expect(args[2]?.termId).toBe(terminal.termId)
    const data = atob(String(args[2]?.data))
    writes.push(data)
    return { acceptedBytes: data.length }
  })
  const { closeTopSheet } = await import('../workspace')
  createChat.mockImplementation((_rpc, _screen, push) => ({
    start: () => push({ ...state, blocked: true, writable: false, panel: { kind, text: '请自行选择' } }),
    send, setVisible, dispose() {},
  }))
  await mount('chat')
  flushXterm()
  const raw = host.querySelector<HTMLElement>('.qn-terminal-raw')!
  const scroll = host.querySelector<HTMLElement>('.qn-terminal-chat .qn-scroll')!
  scroll.scrollTop = 123
  await act(() => editMessage('未发送草稿'))
  expect(raw.hasAttribute('inert')).toBe(true)
  expect(button('转到终端')).toBeDefined()
  expect(button('收起终端')).toBeUndefined()
  await act(() => button('在此处理').click())
  expect(raw.hasAttribute('inert')).toBe(false)
  expect(raw.hasAttribute('data-inline')).toBe(true)
  expect(host.querySelector('.qn-terminal-chat')?.hasAttribute('inert')).toBe(true)
  expect(host.querySelector('.qn-terminal-stage > .qn-chat-header + .qn-chat-surface')).not.toBeNull()
  expect(setVisible).toHaveBeenLastCalledWith(false, expect.any(Boolean))
  expect(openXterm).toHaveBeenCalledTimes(1)
  expect(writes).toEqual([])
  await act(() => button('发送 下方向键').click())
  await act(() => button('发送 Enter').click())
  if (kind === 'permission') await act(() => button('收起终端').click())
  else await act(() => { expect(closeTopSheet()).toBe(true) })
  expect(writes).toEqual(['\x1b[B', '\r'])
  expect(send).not.toHaveBeenCalled()
  expect(openXterm).toHaveBeenCalledTimes(1)
  expect(raw.hasAttribute('inert')).toBe(true)
  expect(scroll.scrollTop).toBe(123)
  expect(setVisible).toHaveBeenLastCalledWith(true, expect.any(Boolean))
  expect(chatInput().value).toBe('未发送草稿')
  await act(() => button('在此处理').click())
  await act(() => useApp.setState({ eventsConnected: false }))
  expect(button('收起终端')).toBeUndefined()
  await act(() => useApp.setState({ eventsConnected: true }))
  expect(raw.hasAttribute('inert')).toBe(true)
})

it('历史编辑区禁止追加发送，仅支持且确认打开菜单时临时显示原终端', async () => {
  const send = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const resend = vi.fn().mockResolvedValue(true)
  const methods = ['showModal', 'close'] as const
  for (const name of methods) Object.defineProperty(HTMLDialogElement.prototype, name, {
    configurable: true, value(this: HTMLDialogElement) { this.open = name === 'showModal' },
  })
  const loaded = {
    ...state, items: [{ kind: 'user' as const, id: 'edit-rewind', text: '原问题' }],
    history: { hasUser: true, editable: new Set(['edit-rewind']) },
  }
  let publish!: (value: TerminalChatState) => void
  try {
    createChat.mockImplementation((_rpc, _screen, push) => {
      publish = push
      return { start: () => push(loaded), send, resend, dispose() {} }
    })
    await mount('chat')
    flushXterm()
    await act(() => editMessage('原聊天草稿'))
    await act(() => button('编辑消息').click())
    expect(host.textContent).toContain('当前终端无法自动回退')
    expect(button('重新发送').disabled).toBe(true)
    await act(() => button('重新发送').click())
    expect(send).not.toHaveBeenCalled()
    expect(resend).not.toHaveBeenCalled()
    expect(button('打开回退菜单')).toBeUndefined()
    await act(() => publish({ ...loaded, rewindPicker: true }))
    expect(host.textContent).toContain('恢复代码会修改工作目录中的文件。')
    await act(() => button('打开回退菜单').click())
    expect(button('收起终端')).toBeUndefined()
    await act(() => button('打开回退菜单').click())
    expect(send.mock.calls).toEqual([['/rewind'], ['/rewind']])
    expect(host.querySelector('.qn-terminal-stage > .qn-chat-header + .qn-chat-surface')).not.toBeNull()
    expect(host.querySelector('.qn-revision-editor')).toBeNull()
    expect(openXterm).toHaveBeenCalledTimes(1)
    await act(() => button('收起终端').click())
    expect(host.querySelector<HTMLTextAreaElement>('.qn-revision-editor textarea')?.value).toBe('原问题')
    // 目标支持按消息回退时，重发会替换这条消息及之后的对话。
    await act(() => publish({ ...loaded, rewindPicker: true, canRewindTo: true }))
    expect(host.textContent).toContain('这条消息及之后的对话将被替换，已改动的文件保持不变。')
    await act(() => button('重新发送').click())
    expect(resend).toHaveBeenCalledExactlyOnceWith('edit-rewind', '原问题', undefined, expect.any(Function), undefined)
    expect(send).toHaveBeenCalledTimes(2)
    expect(chatInput().value).toBe('原聊天草稿')
  } finally {
    for (const name of methods) Reflect.deleteProperty(HTMLDialogElement.prototype, name)
  }
})

it('终端聊天使用主聊编辑器和运行中发送偏好，长按菜单可改成单次插入，旧端回落到排队', async () => {
  const steer = vi.fn().mockResolvedValue(true)
  const enqueue = vi.fn().mockResolvedValue(true)
  const insert = vi.fn().mockResolvedValue(true)
  const running = { ...state, working: true, canQueue: true }
  let publish!: (value: TerminalChatState) => void
  useMobilePreferences.setState({ runningSend: 'steer' })
  createChat.mockImplementation((_rpc, _screen, push) => {
    publish = push
    return { start: () => push({ ...running, canSteer: true, canInsert: true }), steer, enqueue, insert, dispose() {} }
  })
  const dialog = HTMLDialogElement.prototype
  const methods = ['showModal', 'close'] as const
  for (const method of methods) Object.defineProperty(dialog, method, { configurable: true, value: vi.fn() })
  try {
    await mount('chat')
    flushXterm()
    const send = () => host.querySelector<HTMLButtonElement>('.qn-terminal-chat .qn-send-button')!
    expect(host.querySelector('.qn-terminal-chat .qn-composer-editor .qn-atomic-host')).not.toBeNull()
    await act(() => editMessage('补充信息'))
    expect(send().ariaLabel).toBe('引导')
    await act(() => send().click())
    expect(steer).toHaveBeenCalledExactlyOnceWith('补充信息', expect.any(Function))
    await act(() => editMessage('换一个任务'))
    await act(() => send().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    const immediate = [...host.querySelectorAll('dialog button')].find((button) => button.textContent?.includes('停止本轮后发送'))
    expect(immediate).toBeDefined()
    await act(() => immediate!.dispatchEvent(new PointerEvent('click', { bubbles: true, pointerType: 'touch' })))
    expect(insert).not.toHaveBeenCalled()
    await act(() => (immediate as HTMLButtonElement).click())
    expect(insert).toHaveBeenCalledExactlyOnceWith('换一个任务', expect.any(Function))
    await act(() => publish(running))
    await act(() => editMessage('延后发送'))
    expect(send().ariaLabel).toBe('排队')
    await act(() => send().click())
    expect(enqueue).toHaveBeenCalledExactlyOnceWith('延后发送', [])

    await act(() => publish({ ...running, writable: false, canAutoQueue: false, queuePaused: true }))
    await attachPictures('image')
    expect(chatInput().value).toBe('[image.png]')
    await act(() => editMessage('补充截图 [image.png]'))
    expect(send().ariaLabel).toBe('排队')
    expect(send().disabled).toBe(false)
    await act(() => send().click())
    expect(enqueue).toHaveBeenLastCalledWith('补充截图 [image.png]', ['/work/pasted files/image.png'])
  } finally {
    for (const method of methods) Reflect.deleteProperty(dialog, method)
  }
})

it.each(['permission', 'question'] as const)('聊天里出现 %s 卡片时固定在输入框上方，保留阅读位置', async (kind) => {
  const respond = vi.fn()
  const decision = {
    revision: 'rev', kind, title: '请选择', detail: '等待操作', singleChoice: kind === 'question',
    options: [{ value: '1', label: '选项一' }, { value: '2', label: '选项二' }],
  }
  let publish!: (value: TerminalChatState) => void
  createChat.mockImplementation((_rpc, _screen, push) => {
    publish = push
    return { start: () => push(state), respond, dispose() {} }
  })
  await mount('chat')
  flushXterm()
  const scroll = host.querySelector<HTMLElement>('.qn-terminal-chat .qn-body')!
  Object.defineProperties(scroll, { clientHeight: { value: 400 }, scrollHeight: { value: 1200 } })
  await act(() => {
    scroll.scrollTop = 100
    scroll.dispatchEvent(new Event('scroll'))
  })
  await act(() => publish({ ...state, blocked: true, writable: false, decision }))
  expect(scroll.scrollTop).toBe(100)
  if (kind === 'question') {
    const panel = host.querySelector('[data-question-panel]')!
    expect(panel.textContent).toContain('请选择')
    expect(scroll.contains(panel)).toBe(false)
    expect(scroll.querySelector('[role="radio"]')).toBeNull()
    await act(() => panel.querySelector('button')!.click())
    await act(() => [...scroll.querySelectorAll('button')].find((node) => node.textContent?.includes('去回答'))!.click())
    expect(panel.querySelector('button')!.getAttribute('aria-expanded')).toBe('true')
    expect(scroll.scrollTop).toBe(100)
  } else {
    expect(host.querySelector('.qn-approval-dock .qn-approval')!.textContent).toContain('请选择')
    expect(scroll.querySelector('.qn-approval')).toBeNull()
  }
  expect(respond).not.toHaveBeenCalled()
  await act(() => button('选项二').click())
  if (kind === 'question') {
    expect(respond).not.toHaveBeenCalled()
    await act(() => button('提交回答').click())
  }
  expect(respond).toHaveBeenCalledExactlyOnceWith(decision, '2')
})

it('提问卡片在终端短暂接回时不退回终端提示，恢复后才提交', async () => {
  const respond = vi.fn()
  const decision = { revision: 'rev', kind: 'question' as const, title: '请选择', detail: '等待操作', singleChoice: true,
    options: [{ value: '1', label: '选项一' }, { value: '2', label: '选项二' }] }
  createChat.mockImplementation((_rpc, _screen, push) => ({
    start: () => push({ ...state, blocked: true, writable: false, decision, panel: { kind: 'question', text: '终端原文' } }), respond, dispose() {},
  }))
  await mount('chat')
  await act(() => flushXterm())
  const card = host.querySelector('[data-question-panel]')
  expect(card).not.toBeNull()
  await act(() => button('选项二').click())
  // 漏掉一块输出后重新接回，期间暂不可写。
  const original = request.getMockImplementation()!
  let attach!: () => void
  request.mockImplementation((...args) => args[1] === 'mobile.term.attach'
    ? new Promise((resolve) => { attach = () => resolve({ ...terminal, lastSeq: 5, mode: 'replay', chunks: [2, 3, 4, 5].map((seq) => ({ seq, data: btoa('x') })) }) }) : original(...args))
  await act(() => deliverTerminalEvent('desktop', { targetId: 'local', projectId: project.id, name: 'term.data',
    payload: { termId: terminal.termId, seq: 5, data: btoa('x') } }))
  expect(attach).toBeDefined()
  expect(host.querySelector('[data-question-panel]')).toBe(card)
  expect(host.textContent).not.toContain('终端原文')
  expect(button('转到终端')).toBeUndefined()
  await act(() => button('提交回答').click())
  expect(respond).not.toHaveBeenCalled()
  await act(async () => attach())
  await act(() => flushXterm())
  expect(host.querySelector('[data-question-panel]')).toBe(card)
  await act(() => button('提交回答').click())
  expect(respond).toHaveBeenCalledExactlyOnceWith(decision, '2')
})

it('终端状态先于聊天回读到达时稍等卡片，迟迟没有才提示到终端处理', async () => {
  createChat.mockImplementation((_rpc, _screen, push) => ({ start: () => push({ ...state, working: true }), dispose() {} }))
  await mount('chat')
  await act(() => flushXterm())
  vi.useFakeTimers()
  try {
    await act(() => deliverTerminalEvent('desktop', { targetId: 'local', projectId: project.id, name: 'term.activity',
      payload: { termId: terminal.termId, status: { state: 'blocked', source: 'hook', kind: 'question' }, busy: false } }))
    expect(button('在此处理')).toBeUndefined()
    await act(() => vi.advanceTimersByTime(1300))
    expect(button('在此处理')).toBeDefined()
  } finally {
    vi.useRealTimers()
  }
})

it('Claude 的信任询问可在聊天里点选，在 QingCode 未信任的项目不提供', async () => {
  const respond = vi.fn()
  const decision = { revision: 'rev', kind: 'menu' as const, trust: true as const, title: 'Claude 询问是否信任此仓库', detail: 'D:/code/app',
    options: [{ value: 'yes', label: '信任此仓库' }, { value: 'no', label: '不信任并退出' }] }
  createChat.mockImplementation((_rpc, _screen, push) => ({
    start: () => push({ ...state, blocked: true, writable: false, decision, panel: { kind: 'menu', text: 'Trust this repository?' } }), respond, dispose() {},
  }))
  await mount('chat')
  await act(() => flushXterm())
  expect(host.querySelector('.qn-approval-dock')!.textContent).toContain('D:/code/app')
  await act(() => button('信任此仓库').click())
  expect(respond).toHaveBeenCalledExactlyOnceWith(decision, 'yes')
  await act(() => root.render(<TerminalPanel project={{ ...project, trusted: false }} />))
  expect(host.querySelector('.qn-approval-dock')).toBeNull()
  expect(host.textContent).toContain('Trust this repository?')
})

it('回退没做完就点空白处或离开后返回，都用 Esc 退出原生菜单', async () => {
  const menu = ['▔'.repeat(40), '  Rewind', '  enter to continue · esc to cancel']
  const idle = ['─'.repeat(40), '❯', '─'.repeat(40)]
  const writes: string[] = []
  const requestOriginal = request.getMockImplementation()!
  request.mockImplementation(async (...args) => {
    if (args[1] !== 'mobile.term.write') return requestOriginal(...args)
    const data = atob(String(args[2]?.data))
    writes.push(data)
    terminalScreen.lines = idle
    return { acceptedBytes: data.length }
  })
  createChat.mockImplementation((_rpc, _screen, push) => ({
    start: () => push({ ...state, blocked: true, writable: false }), dispose() {},
  }))
  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 200)))
  try {
    terminalScreen.lines = idle
    await mount('chat')
    flushXterm()
    await act(() => button('在此处理').click())
    const stage = host.querySelector<HTMLElement>('.qn-terminal-stage')!
    await act(() => stage.click())
    expect(button('收起终端')).toBeDefined()
    terminalScreen.lines = menu
    await act(() => host.querySelector<HTMLElement>('.qn-terminal-surface')!.click())
    expect(button('收起终端')).toBeDefined()
    await act(() => stage.click())
    expect(button('收起终端')).toBeUndefined()
    await settle()
    expect(writes).toEqual(['\x1b'])

    await act(() => button('在此处理').click())
    terminalScreen.lines = menu
    await act(() => root.unmount())
    root = createRoot(host)
    await mount('chat')
    flushXterm()
    await settle()
    expect(writes).toEqual(['\x1b', '\x1b'])
  } finally {
    terminalScreen.lines = undefined
  }
})

it.each(['新对话开始', '新对话继续'])('排队消息「%s」在新终端就绪后自动发送一次，改动过时由用户确认', async (label) => {
  const forked = { ...terminal, termId: 'next-pty', startedAt: 2, agent: { kind: 'claude', sessionId: 'session-b' } } as const
  const base = request.getMockImplementation()!
  request.mockImplementation(async (target, method, params, ...rest) =>
    method === 'mobile.term.open' ? forked : base(target, method, params, ...rest))
  const item = { text: '看这张图', images: ['/tmp/shot.png'] }
  const replaceQueue = vi.fn().mockResolvedValue(true)
  const booting = { ...state, items: [], hasEarlier: false, writable: false, starting: true as const }
  const ready = { ...state, items: [], hasEarlier: false }
  const send = vi.fn().mockResolvedValue(false)
  let publish!: (value: TerminalChatState) => void
  createChat.mockImplementation((_rpc, _screen, push, binding) => binding.sessionId === 'session-a'
    ? { start: () => push({ ...state, working: true, queueItems: [item], queueVersion: 'v1' }), replaceQueue, dispose() {} }
    : (publish = push, { start: () => push(booting), send, dispose() {} }))
  const move = async () => {
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="发送队列"] [aria-label="更多操作"]')!.click())
    await act(() => button(label).click())
    flushXterm()
    await act(async () => {})
  }
  await mount('chat')
  flushXterm()
  await act(async () => {})
  await move()
  expect(replaceQueue).toHaveBeenCalledExactlyOnceWith([], 'v1')
  expect(chatInput().value).toContain('看这张图')
  expect(send).not.toHaveBeenCalled()
  await act(() => publish(ready))
  expect(send).toHaveBeenCalledOnce()
  expect(send.mock.calls[0]!.slice(0, 2)).toEqual([expect.stringContaining('看这张图'), ['/tmp/shot.png']])
  // 未送达时放回输入框，再次就绪也不自动重发。
  expect(chatInput().value).toContain('看这张图')
  await act(() => publish(booting))
  await act(() => publish(ready))
  expect(send).toHaveBeenCalledOnce()
})

it('暂时读不到终端输入框时发送键保持可用，失败后保留草稿并可再次点击', async () => {
  const send = vi.fn().mockResolvedValue(false)
  let publish!: (value: TerminalChatState) => void
  createChat.mockImplementation((_rpc, _screen, push) => {
    publish = push
    return { start: () => push({ ...state, writable: false }), send, dispose() {} }
  })
  await mount('chat')
  flushXterm()
  await act(() => editMessage('按推荐实施'))
  expect(button('发送').disabled).toBe(true)
  await act(() => publish({ ...state, writable: false, canAttempt: true, notice: '暂时无法确认终端输入框的状态，仍可直接发送。' }))
  expect(host.textContent).toContain('仍可直接发送')
  // 只恢复手动点击，不代用户发送。
  expect(send).not.toHaveBeenCalled()
  for (const times of [1, 2]) {
    expect(button('发送').disabled).toBe(false)
    await act(() => button('发送').click())
    expect(send).toHaveBeenCalledTimes(times)
    expect(chatInput().value).toBe('按推荐实施')
  }
})

it('移到新对话的排队消息在就绪前改动过时不自动发送', async () => {
  const forked = { ...terminal, termId: 'next-pty', startedAt: 2, agent: { kind: 'claude', sessionId: 'session-b' } } as const
  const base = request.getMockImplementation()!
  request.mockImplementation(async (target, method, params, ...rest) =>
    method === 'mobile.term.open' ? forked : base(target, method, params, ...rest))
  const booting = { ...state, items: [], hasEarlier: false, writable: false, starting: true as const }
  const send = vi.fn().mockResolvedValue(true)
  let publish!: (value: TerminalChatState) => void
  createChat.mockImplementation((_rpc, _screen, push, binding) => binding.sessionId === 'session-a'
    ? { start: () => push({ ...state, working: true, queueItems: [{ text: '原文', images: [] }], queueVersion: 'v1' }),
        replaceQueue: vi.fn().mockResolvedValue(true), dispose() {} }
    : (publish = push, { start: () => push(booting), send, dispose() {} }))
  await mount('chat')
  flushXterm()
  await act(async () => {})
  await act(() => host.querySelector<HTMLButtonElement>('[aria-label="发送队列"] [aria-label="更多操作"]')!.click())
  await act(() => button('新对话继续').click())
  flushXterm()
  await act(async () => {})
  await act(() => editMessage('原文，再补充'))
  await act(() => publish({ ...booting, writable: true, starting: undefined }))
  expect(chatInput().value).toBe('原文，再补充')
  expect(send).not.toHaveBeenCalled()
})

it('终端聊天列出后台任务，空闲时确认后停止，不可停止时转到终端', async () => {
  let finish!: (stopped: boolean) => void
  const stopTask = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve }))
  const withTasks = { ...terminal, status: { state: 'done', backgroundTasks: 1 } }
  request.mockImplementation(async (_project, method) => method === 'mobile.term.list' ? { terminals: [withTasks] }
    : method === 'mobile.term.attach' ? { ...withTasks, mode: 'replay', chunks: [{ seq: 1, data: btoa('abc') }] } : {})
  const task = { id: 'dev', type: 'local_bash', description: '启动开发服务', startedAt: 2 }
  const view: TerminalChatState = { ...state, canStopTask: true, backgroundTasks: [task, { ...task, id: 'stale', description: '上个进程的任务', startedAt: 0 }] }
  let publish!: (next: TerminalChatState) => void
  createChat.mockImplementation((_rpc, _screen, receive) => {
    publish = receive
    return { start: () => receive(view), setVisible: vi.fn(), dispose: vi.fn(), stopTask }
  })
  await mount('chat')
  const find = (text: string) => [...document.querySelectorAll('button')].find((item) => item.textContent === text)
  const dock = () => host.querySelector<HTMLButtonElement>('.qn-status-dock[data-state="open"] [aria-label="后台任务（1）"]')
  expect(host.querySelector('.qn-run-strip')).toBeNull()
  expect(host.querySelector('.qn-chat-header')?.textContent).toContain('运行中')
  expect(host.textContent).not.toContain('后台任务仍在运行')
  await act(() => dock()!.click())
  expect(document.body.textContent).not.toContain('上个进程的任务')
  await act(() => document.querySelector<HTMLButtonElement>('[aria-label="查看任务 启动开发服务"]')!.click())
  await act(() => find('停止任务')!.click())
  expect(stopTask).not.toHaveBeenCalled()
  await act(() => find('确认停止')!.click())
  expect(stopTask).toHaveBeenCalledExactlyOnceWith('dev')
  // CLI 面板打开期间聊天不可写，仍显示正在停止。
  await act(() => publish({ ...view, canStopTask: false, sending: true }))
  expect(find('正在停止…')?.disabled).toBe(true)
  await act(async () => { finish(false); await Promise.resolve() })
  await act(() => publish({ ...view, canStopTask: false, working: true }))
  expect(find('停止任务')).toBeUndefined()
  expect(find('前往终端')).toBeDefined()
  await act(() => publish({ ...view, backgroundTasks: undefined }))
  expect(dock()).toBeNull()
  expect(find('停止任务')).toBeUndefined()
})
