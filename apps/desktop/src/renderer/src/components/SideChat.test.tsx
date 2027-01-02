// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { CodexRpc } from '@qn/codex-client'
import { sessionKey } from '../lib/agents'
import { BackendCodexTransport } from '../lib/codexTransport'
import { threadKey } from '../lib/threads'
import { pendingSendKey, useCodex } from '../store/codex'
import { threadListKey } from '../store/codexState'
import { useTargets } from '../store/targets'
import { useThreadPrefs } from '../store/threadPrefs'
import { TooltipProvider } from './primitives'
import { ThreadRow } from './shell/ThreadRow'
import { SideChat } from './SideChat'
import { AGENT_CAPABILITIES } from '@qn/codex-client'
// Claude 已只在终端运行（chat=false）。本文件借 Claude 的能力组合覆盖 Codex、pi 仍在用的通用对话机制，这里临时恢复对话能力；Claude 的终端入口见 agentConversation.test.ts。
;(AGENT_CAPABILITIES.claude as { chat: boolean }).chat = true

it('侧聊在工作区暂时测不到宽度时保留上次布局，恢复后跟随实际大小', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useCodex.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  let workspaceWidth = 900
  let resizeWorkspace = () => {}
  Object.defineProperty(host, 'clientWidth', { get: () => workspaceWidth })
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly onResize: () => void) {}
    observe(element: Element) {
      if (element === host) resizeWorkspace = this.onResize
    }
    disconnect() {}
  })
  const resize = (width: number) => act(() => {
    workspaceWidth = width
    resizeWorkspace()
  })
  try {
    useCodex.setState({ currentTargetId: 'local', currentAgent: 'codex', currentThreadId: 'parent', currentCwd: '/work', sideChats: {} })
    useCodex.getState().openSideChat()
    await act(() => root.render(<TooltipProvider><SideChat /></TooltipProvider>))
    const side = host.querySelector<HTMLElement>('.qn-side-chat')!
    expect(side.querySelector('header h2')?.textContent).toBe('侧边对话')
    // 900 px 工作区中，侧聊最多占 516 px，临时隐藏时仍保留该宽度。
    expect(side.style.width).toBe('516px')
    expect(side.classList.contains('relative')).toBe(true)

    await resize(0)
    expect(side.style.width).toBe('516px')
    expect(side.classList.contains('relative')).toBe(true)

    await resize(510)
    expect(side.style.width).toBe('382px')
    expect(side.classList.contains('absolute')).toBe(true)

    await resize(1200)
    expect(side.style.width).toBe('600px')
    expect(side.classList.contains('relative')).toBe(true)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(initial, true)
    vi.unstubAllGlobals()
  }
})

it.each([
  { running: true, queued: true }, { running: true, queued: false }, { running: false, queued: false },
])('关闭已建立的侧聊不需要确认（运行 $running，排队 $queued）', async ({ running, queued }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useCodex.getState()
  const chat = { targetId: 'local', agent: 'codex', threadId: 'side' } as const
  const key = sessionKey(chat.targetId, chat.agent)
  const transport = new BackendCodexTransport(chat.targetId, chat.agent)
  const rpc = new CodexRpc(transport)
  useCodex.setState({
    currentTargetId: chat.targetId, currentAgent: chat.agent, currentThreadId: 'parent', currentCwd: '/work',
    sessions: { [key]: {
      key, targetId: chat.targetId, agent: chat.agent, rpc, transport,
      state: { threads: { side: { id: 'side', status: running ? 'running' : 'idle', activeTurnId: running ? 'turn' : null,
        items: [{ id: 'question', kind: 'user', text: '> 主对话里的引用\n\n检查配置文件\n只需核对路径' }],
        pendingApprovals: [], error: running ? '503: {"message":"provider unavailable"}' : undefined } } },
      threadsAwaitingResume: new Set(), opened: true,
      openedConfig: { directory: undefined, accessModes: true, mcpStatus: true }, opening: false,
      openError: null, openFailure: null, agentVersion: null, lastSeq: null,
    } },
    pendingSends: queued ? { [pendingSendKey(chat)]: [{ id: 1, text: '排队消息', overrides: {}, input: [] }] } : {},
  })
  useCodex.getState().openSideChat()
  const state = useCodex.getState()
  const [sideKey, side] = Object.entries(state.sideChats)[0]!
  useCodex.setState({ sideChats: { [sideKey]: { ...side, threadId: chat.threadId, firstMessage: '> 主对话里的引用\n\n检查配置文件\n只需核对路径' } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider><SideChat /></TooltipProvider>))
    expect(host.querySelector('aside header h2')?.textContent).toBe('检查配置文件')
    expect(host.querySelector('aside header h2')?.getAttribute('data-qn-tip')).toBe('检查配置文件')
    const status = host.querySelector('aside header [role="status"]')!
    const labels = [...status.parentElement!.children].map((element) => element.textContent).filter(Boolean)
    expect(labels).toEqual(['Codex', '·', running ? '正在运行' : '分支对话'])
    expect(host.querySelector('[aria-label="原始错误"]')?.textContent).toBe(running ? '503: {"message":"provider unavailable"}' : undefined)
    expect(host.querySelector('button[aria-label="MCP 服务状态"]')).toBeNull()
    const composer = host.querySelector('.qn-vt-composer')!
    expect(composer.querySelector('button[aria-label^="访问模式"]')).not.toBeNull()
    expect(composer.querySelector('button[aria-label="添加附件"]')).not.toBeNull()
    expect(composer.firstElementChild?.lastElementChild?.getAttribute('aria-hidden')).toBe('true')
    expect(composer.firstElementChild?.lastElementChild?.textContent).toBe('')
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="关闭侧边对话"]')!.click())
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(host.querySelector('aside')).toBeNull()
    expect(useCodex.getState().sideChats[sideKey]).toMatchObject({ threadId: chat.threadId, closed: true })
    expect(useCodex.getState().sessions[key]?.state.threads.side?.status).toBe(running ? 'running' : 'idle')
    expect(useCodex.getState().pendingSends[pendingSendKey(chat)] ?? []).toHaveLength(queued ? 1 : 0)

    // 再次展开是空白侧聊，已关闭的从顶栏菜单重新打开。
    await act(() => useCodex.getState().openSideChat())
    expect(host.querySelector('aside header h2')?.textContent).toBe('侧边对话')
    await act(() => host.querySelector('aside button[aria-label="已关闭的侧聊"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    expect(items.map((item) => item.textContent)).toEqual([running ? '检查配置文件运行中' : '检查配置文件'])
    await act(() => items[0]!.click())
    expect(host.querySelector('aside header h2')?.textContent).toBe('检查配置文件')
    expect(host.querySelector('aside button[aria-label="已关闭的侧聊"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(initial, true)
    rpc.dispose()
    transport.dispose()
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude'] as const)('%s 侧聊折叠工作过程，支持从中断消息继续和编辑，可按普通对话永久删除', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useCodex.getState()
  const initialTargets = useTargets.getState()
  const chat = { targetId: 'local', agent, threadId: 'branch' } as const
  const initialPrefs = useThreadPrefs.getState().byTarget
  const key = sessionKey(chat.targetId, chat.agent)
  const transport = new BackendCodexTransport(chat.targetId, chat.agent)
  const rpc = new CodexRpc(transport)
  const send = vi.fn(async () => true)
  const forkThread = vi.fn(async () => true)
  const sendRevision = vi.fn(async () => true)
  const deleteThread = vi.fn(async () => true)
  useCodex.setState({
    currentTargetId: chat.targetId, currentAgent: chat.agent, currentThreadId: 'parent', currentCwd: '/work',
    sessions: { [key]: {
      key, targetId: chat.targetId, agent: chat.agent, rpc, transport,
      state: { threads: { branch: {
        id: 'branch', status: 'idle', activity: 'completed', activeTurnId: null, pendingApprovals: [],
        turns: [{ id: 'turn', itemIds: ['command', 'reply'], outcome: 'completed', startedAtMs: null, durationMs: null }],
        items: [
          { kind: 'command', id: 'command', command: 'node --version', output: 'v22', status: 'completed' },
          { kind: 'agent', id: 'reply', text: '已检查版本。', streaming: false },
        ],
        promptSuggestion: { turnId: 'turn', text: '继续检查配置' },
      } } },
      threadsAwaitingResume: new Set(), opened: true,
      openedConfig: { directory: undefined, accessModes: true, mcpStatus: true }, opening: false,
      openError: null, openFailure: null, agentVersion: null, lastSeq: null,
    } },
    pendingSends: { [pendingSendKey(chat)]: [{ id: 1, text: '排队消息', overrides: {}, input: [] }] },
    send, sendRevision, forkThread, deleteThread,
  })
  useTargets.setState({ states: { [chat.targetId]: { id: chat.targetId, state: 'ready' } } })
  useCodex.getState().openSideChat()
  useThreadPrefs.getState().setUnread(chat.targetId, threadKey(agent, chat.threadId), true)
  const [sideKey, side] = Object.entries(useCodex.getState().sideChats)[0]!
  useCodex.setState({ sideChats: { [sideKey]: { ...side, threadId: chat.threadId, title: '分支会话' } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider>
      <ThreadRow thread={{ id: chat.threadId, agent, title: '分支会话', preview: '', cwd: '/work', updatedAt: 0 }}
        targetId={chat.targetId} current={false} onActivate={() => {}} />
      <SideChat />
    </TooltipProvider>))
    expect(host.querySelector('aside header h2')?.textContent).toBe('分支会话')
    expect(host.querySelector('aside header [role="status"]')?.textContent).toBe('分支对话')
    await act(() => host.querySelector('aside button[aria-label="对话命令"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    const fork = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent === '创建分支对话')!
    await act(() => fork.click())
    expect(forkThread).toHaveBeenCalledExactlyOnceWith(chat.threadId, agent)
    const promote = host.querySelector<HTMLButtonElement>('button[aria-label="在主区打开分支"]')!
    expect(promote.getAttribute('aria-disabled')).toBe('false')
    expect(promote.getAttribute('data-qn-tip')).toBe('在主区打开分支')
    await act(() => useCodex.getState().setSideDraft('未发送'))
    expect(promote.getAttribute('aria-disabled')).toBe('true')
    expect(promote.getAttribute('data-qn-tip')).toBe('请先发送或清空侧聊中未发送的内容')
    await act(() => useCodex.getState().setSideDraft(''))
    const scope = { targetId: chat.targetId, cwd: '/work' }
    await act(() => useCodex.setState({ threadLists: { [threadListKey(scope)]: {
      ...scope, threads: [{ agent, id: chat.threadId, title: '同步后的标题', preview: '', cwd: scope.cwd, updatedAt: 0 }],
      loading: false, error: null,
    } } }))
    expect(host.querySelector('aside header h2')?.textContent).toBe('同步后的标题')
    await act(() => useThreadPrefs.getState().setLocalName(chat.targetId, threadKey(agent, chat.threadId), '新分支标题'))
    expect(host.querySelector('aside header h2')?.textContent).toBe('新分支标题')
    await act(() => useThreadPrefs.getState().setLocalName(chat.targetId, threadKey(agent, chat.threadId), null))
    expect(host.querySelector('[role="img"][aria-label="有新结果"]')).not.toBeNull()
    expect(host.querySelector('button[aria-label="MCP 服务状态"]')).toBeNull()
    expect(host.querySelector('summary')?.textContent).toBe('工作过程')
    expect(host.textContent).not.toContain('node --version')
    expect(host.textContent).not.toContain('继续检查配置')
    await act(() => useCodex.setState({ pendingSends: {} }))
    expect(host.textContent).toContain('继续检查配置')
    await act(() => host.querySelector<HTMLButtonElement>('aside button[aria-label="回复这条消息"]')!.click())
    const cancelReply = host.querySelector<HTMLButtonElement>('aside button[aria-label="取消回复"]')!
    expect(cancelReply.parentElement?.textContent).toBe('回复已检查版本。')
    await act(() => vi.waitFor(() => expect(document.activeElement?.matches('textarea[aria-label^="和 "]')).toBe(true)))
    await act(() => cancelReply.click())
    expect(useCodex.getState().sideChats[sideKey]!.annotations).toEqual([])
    const session = useCodex.getState().sessions[key]!
    const branchView = session.state.threads.branch!
    await act(() => useCodex.setState({ sessions: { [key]: { ...session, state: { threads: { branch: {
      ...branchView, status: 'error', activity: 'interrupted', items: [
        { kind: 'user', id: 'request', text: '检查配置' },
        { kind: 'user', id: 'resume', text: '继续', clientId: '00000000-5143-8000-8000-000000000000' },
      ], turns: [
        { id: 'turn', itemIds: ['request'], outcome: 'interrupted', startedAtMs: null, durationMs: 100 },
        { id: 'resumed', itemIds: ['resume'], outcome: 'interrupted', startedAtMs: null, durationMs: null },
      ],
    } } } } } }))
    const resume = host.querySelector<HTMLButtonElement>('[data-chat-item="request"] button[aria-label="继续"]')!
    expect(resume.disabled).toBe(false)
    expect(host.querySelector('[data-chat-item="resume"]')).toBeNull()
    await act(() => resume.click())
    expect(send).toHaveBeenCalledExactlyOnceWith(...(agent === 'claude'
      ? ['检查配置', { ...chat, sideKey, input: [{ type: 'text', text: '检查配置', text_elements: [] }] }]
      : ['继续', { ...chat, sideKey, continuation: true }]))
    const stoppedMessage = resume.closest('[data-chat-item]')!
    const edit = stoppedMessage.querySelector<HTMLButtonElement>('button[aria-label="编辑消息"]')!
    await act(() => edit.click())
    expect(stoppedMessage.querySelector('textarea')?.value).toBe('检查配置')
    await act(() => stoppedMessage.querySelector<HTMLButtonElement>('button[type="submit"]')!.click())
    expect(sendRevision).toHaveBeenCalledExactlyOnceWith(chat, 'request', [
      { type: 'text', text: '检查配置', text_elements: [] },
    ], { sideKey, mode: agent === 'claude' ? 'replace' : 'revert' })
    await act(() => useCodex.setState({ sessions: { [key]: session } }))
    await act(() => host.querySelector('aside button[aria-label="对话命令"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    await act(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent === '永久删除')!.click())
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('「同步后的标题」及其全部记录将从')
    expect(deleteThread).not.toHaveBeenCalled()
    await act(() => [...dialog.querySelectorAll('button')].find((button) => button.textContent === '永久删除')!.click())
    expect(deleteThread).toHaveBeenCalledExactlyOnceWith(chat.threadId, agent, { targetId: chat.targetId, allowRunning: true })

    await act(() => useThreadPrefs.getState().setUnread(chat.targetId, threadKey(agent, chat.threadId), true))
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="关闭侧边对话"]')!.click())
    expect(useCodex.getState().sideChats[sideKey]).toMatchObject({ closed: true, open: false })
    expect(useCodex.getState().sessions[key]?.state.threads.branch).toBeDefined()
    expect(host.querySelector('[role="img"][aria-label="有新结果"]')).toBeNull()
    const branch = [...host.querySelectorAll('button')].find((button) => button.textContent === '分支会话')!
    await act(() => branch.focus())
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('空闲')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(initial, true)
    useTargets.setState(initialTargets, true)
    useThreadPrefs.setState({ byTarget: initialPrefs })
    rpc.dispose()
    transport.dispose()
    vi.unstubAllGlobals()
  }
})

it('多个侧聊可分别关闭，关闭后台标签保留当前草稿，剩一条时恢复顶栏关闭按钮', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useCodex.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const tabs = () => [...host.querySelectorAll<HTMLButtonElement>('[role="toolbar"][aria-label="切换侧边对话"] button[aria-pressed]')]
  const close = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="关闭 ${name}"]`)!
  const headerClose = () => host.querySelector('header button[aria-label="关闭侧边对话"]')
  const confirm = () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
    .find((button) => button.textContent === '关闭')!
  try {
    useCodex.setState({ currentTargetId: 'local', currentAgent: 'codex', currentThreadId: 'parent', currentCwd: '/work', sideChats: {}, activeSides: {} })
    useCodex.getState().openSideChat()
    useCodex.getState().setSideDraft('检查配置')
    await act(() => root.render(<TooltipProvider><SideChat /></TooltipProvider>))
    expect(tabs()).toHaveLength(0)
    expect(headerClose()).toBeTruthy()
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="新建侧边对话"]')!.click())
    expect(tabs().map((tab) => tab.textContent)).toEqual(['检查配置', '侧边对话 2'])
    expect(headerClose()).toBeNull()
    expect(close('检查配置')).toBeTruthy()
    expect(close('侧边对话 2')).toBeTruthy()
    expect(tabs().map((tab) => tab.getAttribute('aria-pressed'))).toEqual(['false', 'true'])
    expect(host.querySelector<HTMLTextAreaElement>('.qn-composer-editor textarea')?.value).toBe('')
    await act(() => tabs()[0]!.click())
    expect(tabs().map((tab) => tab.getAttribute('aria-pressed'))).toEqual(['true', 'false'])
    expect(host.querySelector<HTMLTextAreaElement>('.qn-composer-editor textarea')?.value).toBe('检查配置')
    await act(() => close('侧边对话 2').click())
    // 空白侧聊没有可丢失的内容，直接关闭。
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(tabs()).toHaveLength(0)
    expect(headerClose()).toBeTruthy()
    expect(host.querySelector<HTMLTextAreaElement>('.qn-composer-editor textarea')?.value).toBe('检查配置')

    await act(() => useCodex.getState().addSideChat())
    await act(() => useCodex.getState().setSideDraft('另一条'))
    await act(() => close('另一条').click())
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('未发送的内容会被丢弃')
    await act(() => confirm().click())
    expect(headerClose()).toBeTruthy()
    expect(host.querySelector<HTMLTextAreaElement>('.qn-composer-editor textarea')?.value).toBe('检查配置')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(initial, true)
    vi.unstubAllGlobals()
  }
})
