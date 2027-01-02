// @vitest-environment jsdom
import { addOptimisticUser, applyNotification, CodexRpc, emptyState, loadRecentThreadHistory, parseAsyncQuestionReply, pendingSteerItem, toModelOptions, userItemFromInput, type ServerNotification, type Thread, type ThreadView } from '@qn/codex-client'
import { act, Profiler } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { parseMobileAgents } from '../agents'
import { startBrowserViewport } from '../browserViewport'
import { readChatFont, saveChatFont } from '../chatFont'
import * as clipboard from '../clipboard'
import * as client from '../client'
import * as projectApi from '../projectApi'
import { useMobilePreferences } from '../mobilePreferences'
import { UNCONFIRMED_QUEUED_SEND } from '../queuedSends'
import { skillsKey, useSkills } from '../skills'
import { draftKey } from '../state'
import { type AgentSession, useApp } from '../store'
import { selectedAccessMode } from '../store/chatState'
import { ACCESS_PREFS_STORAGE_KEY } from '../accessPrefs'
import { clearToasts, useToasts } from '../toast'
import { MobileCodexTransport } from '../transport'
import { closeTopSheet } from '../workspace'
import type { LocalConversationDraft } from '../offlineDrafts'
import { ChatPage } from './ChatPage'
import { Toaster } from './Toaster'
import { NativeRequestError } from '../native'

function stubDialogs() {
  const dialogMethods = Object.entries({
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false },
  }).map(([name, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name)
    Object.defineProperty(HTMLDialogElement.prototype, name, { value, configurable: true })
    return { name, descriptor }
  })
  return () => {
    for (const { name, descriptor } of dialogMethods) {
      if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor)
      else Reflect.deleteProperty(HTMLDialogElement.prototype, name)
    }
  }
}

it.each(['codex', 'claude', 'pi'] as const)('shows the selected %s conversation immediately and lets Back cancel the load', async agent => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    useApp.setState({
      page: 'chat', activeId: 'device', selectedTargetId: 'local', selectedThreadId: 'old', draftText: 'Old draft',
      openingThread: { desktopId: 'device', targetId: 'local', agent, threadId: 'new',
        listed: { id: 'new', title: 'New chat', preview: 'Saved excerpt', from: 'chat', agent, projectId: 'work', targetId: 'local' } },
    })
    await act(() => root.render(<ChatPage />))
    expect(host.querySelector('header')?.textContent).toContain('New chat')
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Saved excerpt')
    expect(host.querySelector('textarea')).toBeNull()
    await act(() => { expect(closeTopSheet()).toBe(true) })
    expect(useApp.getState()).toMatchObject({ selectedThreadId: 'old', openingThread: null, draftText: 'Old draft' })
    expect(host.textContent).not.toContain('Saved excerpt')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(initial, true)
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude'] as const)('手机 %s 后台任务只在右上角显示，点开可选择不同任务', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const restoreDialogs = stubDialogs()
  const initial = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const transport = new MobileCodexTransport('local', async () => undefined)
  const rpc = new CodexRpc(transport)
  const key = `${agent}:local`
  const thread: ThreadView = {
    id: 'bg', status: 'idle', activity: 'completed', activeTurnId: null, pendingApprovals: [],
    items: [{ kind: 'agent', id: 'reply', text: '已提交', streaming: false }],
    backgroundTasks: [{ id: 'build', type: 'local_bash', description: '编译' },
      { id: 'check', type: agent === 'claude' ? 'local_agent' : 'local_bash', description: '检查' }],
  }
  const session: AgentSession = {
    key, agent, targetId: 'local', rpc, transport, opened: true, opening: false, openError: null, lastSeq: null,
    backgroundTasksSupported: true, resumedCodexThreads: new Set(), loadedThreads: new Set(),
    queueHistoryPending: new Set(), state: { threads: { bg: thread } },
  }
  try {
    await act(() => {
      useApp.setState({ selectedTargetId: 'local', selectedThreadId: thread.id, selectedAgent: agent,
        eventsConnected: true, sessions: { [key]: session }, refreshBackgroundTasks: vi.fn() })
      root.render(<ChatPage />)
    })
    // Codex 这里只剩命令，显示本轮结果；Claude 还有子代理，显示等待中。
    expect(host.querySelector('header')?.textContent).toContain(agent === 'claude' ? '等待中' : '已完成')
    expect(host.querySelector('.qn-run-strip')).toBeNull()
    await act(() => host.querySelector<HTMLButtonElement>('.qn-status-dock [aria-label="后台任务（2）"]')!.click())
    expect(host.querySelectorAll('dialog[open] [aria-label^="查看任务 "]')).toHaveLength(2)
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="查看任务 检查"]')!.click())
    expect(host.querySelector('dialog[open]')?.textContent).toContain('检查')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(initial)
    rpc.dispose()
    restoreDialogs()
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('keeps one %s translation button in the composer after reconnecting', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const request = vi.spyOn(client, 'serverRpc').mockImplementation(async (_connection, { method }) => {
    if (method !== 'translation.read') return undefined
    return { configured: true, enabled: true, active: true, enabledAgents: [agent], language: 'English', model: 'test',
      override: null, skipNext: false, pending: false, requests: 0, tokens: 0 }
  })
  const initial = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const conn = { id: 'desktop', fp: 'fingerprint', name: 'PC', desktopName: 'PC', host: 'local', port: 38500, createdAt: 0 }
  const transport = new MobileCodexTransport('local', async () => undefined)
  const rpc = new CodexRpc(transport)
  const key = `${agent}:local`
  const thread: ThreadView = { id: 'chat', status: 'idle', activity: 'completed', activeTurnId: null, pendingApprovals: [], items: [] }
  const session: AgentSession = {
    key, agent, targetId: 'local', rpc, transport, opened: true, opening: false, openError: null, lastSeq: null,
    resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(), state: { threads: { chat: thread } },
  }
  const buttons = () => host.querySelectorAll('.qn-composer-tools > .qn-icon-button').length
  try {
    await act(() => {
      useApp.setState({ connections: [conn], activeId: conn.id, selectedTargetId: 'local', selectedThreadId: thread.id, selectedAgent: agent,
        targetStates: { local: { id: 'local', state: 'ready' } }, eventsConnected: true, sessions: { [key]: session }, refreshBackgroundTasks: vi.fn() })
      root.render(<ChatPage />)
    })
    expect(buttons()).toBe(1)
    expect(host.querySelector('.qn-composer-model + .qn-icon-button .lucide-languages')).toBeTruthy()
    for (let i = 0; i < 2; i++) {
      await act(() => useApp.setState({ eventsConnected: false }))
      expect(buttons()).toBe(0)
      await act(() => useApp.setState({ eventsConnected: true }))
      expect(buttons()).toBe(1)
    }
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(initial, true)
    rpc.dispose()
    request.mockRestore()
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('手机 %s 首发气泡在提交与回显之间持续可见', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const conn = { id: 'submit-desktop', fp: 'submit-fingerprint', name: '电脑', desktopName: '电脑', host: 'local', port: 38500, createdAt: 0 }
  const project = { id: 'project', targetId: 'local', name: '项目', path: '/project', lastOpenedAt: 0 }
  const pending = { createId: 'create', sendId: 'send', text: '首条消息', annotations: [], delegate: false, attachments: [],
    prefs: { model: null, effort: null, serviceTier: null } }
  const optimistic = userItemFromInput(pending.sendId, [{ type: 'text', text: pending.text, text_elements: [] }])
  const localKey = draftKey(conn.id, 'local', project.id, agent, 'draft:draft', conn.fp)
  const threadKey = draftKey(conn.id, 'local', project.id, agent, 'thread', conn.fp)
  const transport = new MobileCodexTransport('local', async () => undefined)
  const rpc = new CodexRpc(transport)
  const key = `${agent}:local`
  const start = applyNotification(emptyState(), { method: 'turn/started', params: {
    threadId: 'thread', turn: {
      id: 'turn', rootTurnId: null, status: 'inProgress', items: [], itemsView: 'full',
      error: null, startedAt: null, completedAt: null, durationMs: null,
    },
  } })
  const session: AgentSession = {
    key, agent, targetId: 'local', rpc, transport, opened: true, opening: false, openError: null, lastSeq: null,
    resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(), state: start,
  }
  const bubble = () => host.querySelector('.qn-user-bubble')
  const spinner = () => host.querySelector('.qn-user-actions [role="status"][aria-label="发送中"] svg')
  const progress = () => host.querySelector('.qn-run-strip')
  try {
    await act(() => {
      useApp.setState({ page: 'chat', connections: [conn], activeId: conn.id, eventsConnected: true,
        projects: [project], selectedProjectId: project.id, selectedTargetId: 'local', selectedAgent: agent,
        selectedThreadId: null, selectedLocalDraftId: 'draft', sessions: { [key]: session },
        localDrafts: { draft: { id: 'draft', desktopId: conn.id, fp: conn.fp, project, agent } },
        sendPreviews: { [localKey]: optimistic } })
      root.render(<ChatPage />)
    })
    expect(bubble()?.textContent).toBe('首条消息')
    expect(spinner()).not.toBeNull()
    expect(host.querySelector('.qn-queue')).toBeNull()
    expect(progress()).toBeNull()
    expect(host.textContent).not.toContain('正在提交首条消息')

    await act(() => useApp.setState((state) => ({ sendPreviews: {},
      localDrafts: { draft: { ...state.localDrafts.draft!, pending } } })))
    expect(bubble()?.textContent).toBe('首条消息')
    expect(spinner()).not.toBeNull()
    expect(host.querySelector('.qn-queue')).toBeNull()
    expect(progress()).toBeNull()

    await act(() => useApp.setState({ selectedThreadId: 'thread', selectedLocalDraftId: null,
      sendPreviews: { [threadKey]: { ...optimistic, awaitingFirstEcho: true } } }))
    expect(bubble()?.textContent).toBe('首条消息')
    expect(spinner()).toBeNull()
    expect(host.querySelector('.qn-queue')).toBeNull()
    expect(bubble()?.compareDocumentPosition(progress()!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)

    const echo: ServerNotification = { method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', completedAtMs: 123,
      item: { id: 'remote-message', clientId: null, type: 'userMessage', content: [{ type: 'text', text: pending.text, text_elements: [] }] } } }
    const received = applyNotification(start, echo)
    await act(() => useApp.setState({ sessions: { [key]: { ...session, state: received } } }))
    expect(host.querySelectorAll('.qn-user-bubble')).toHaveLength(1)
    expect(bubble()?.compareDocumentPosition(progress()!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(useApp.getState().sendPreviews[threadKey]).toBeUndefined()

    // 电脑代发已有对话时，轮次先开始，用户气泡和回复正文稍后回显。
    await act(() => useApp.setState({ sessions: { [key]: { ...session, state: start } } }))
    expect(bubble()).toBeNull()
    expect(host.querySelector('header')?.textContent).toContain('运行中')
    expect(progress()?.textContent).toContain('正在思考…')
    // 思考条目在消息区隐藏，输入框上方仍保留提示。
    const thinking = applyNotification(start, { method: 'item/started', params: { threadId: 'thread', turnId: 'turn', startedAtMs: 100,
      item: { type: 'reasoning', id: 'reasoning', summary: [], content: [] } } })
    await act(() => useApp.setState({ sessions: { [key]: { ...session, state: thinking } } }))
    expect(bubble()).toBeNull()
    expect(progress()?.textContent).toContain('正在思考…')
    const active = thinking.threads.thread!
    const withHistory: typeof thinking = { threads: { thread: {
      ...active, items: [{ kind: 'user', id: 'older-message', text: '上一轮消息' }, ...active.items],
    } } }
    await act(() => useApp.setState({ sessions: { [key]: { ...session, state: withHistory } } }))
    expect(bubble()?.textContent).toBe('上一轮消息')
    expect(progress()?.textContent).toContain('正在思考…')
    const echoed = applyNotification(withHistory, echo)
    await act(() => useApp.setState({ sessions: { [key]: { ...session, state: echoed } } }))
    const echoedBubble = host.querySelectorAll('.qn-user-bubble').item(1)
    expect(echoedBubble?.textContent).toBe('首条消息')
    expect(echoedBubble?.closest('.qn-message-enter')).toBeNull()
    expect(echoedBubble?.compareDocumentPosition(progress()!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    const replying = applyNotification(echoed, { method: 'item/agentMessage/delta', params: {
      threadId: 'thread', turnId: 'turn', itemId: 'reply', delta: '收到',
    } })
    await act(() => useApp.setState({ sessions: { [key]: { ...session, state: replying } } }))
    expect(progress()?.textContent).toContain('正在回复…')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(initial, true)
    rpc.dispose()
    vi.unstubAllGlobals()
  }
})

it.each([
  ['codex', 0], ['claude', 0], ['pi', 0],
  ['codex', 240], ['claude', 240], ['pi', 240],
] as const)('手机 %s 在有 %i 条历史消息的空闲对话发送时，只显示气泡，不闪现排队卡片', async (agent, historySize) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const conn = { id: `preview-${agent}-${historySize}`, fp: 'fp', name: '电脑', desktopName: '电脑', host: 'local', port: 38500, createdAt: 0 }
  const targetId = 'local'
  const threadId = 'long'
  const key = agent + ':local'
  const text = historySize ? '这是新发出的长消息。'.repeat(2000) : '首条消息'
  const transport = new MobileCodexTransport(targetId, async () => undefined, agent)
  const rpc = new CodexRpc(transport)
  const thread: ThreadView = { id: threadId, status: 'idle', activeTurnId: null, pendingApprovals: [],
    items: Array.from({ length: historySize }, (_, i) => ({ kind: 'user', id: 'old-' + i, text: '之前的消息' })) }
  const session: AgentSession = {
    key, agent, targetId, rpc, transport, opened: true, opening: false, openError: null, lastSeq: null, accessSupported: true,
    claudeSdk: agent === 'claude', resumedCodexThreads: new Set(), loadedThreads: new Set([threadId]), queueHistoryPending: new Set(),
    state: { threads: { [threadId]: thread } },
  }
  let saved!: () => void
  const writing = new Promise<void>(resolve => { saved = resolve })
  let resumed!: () => void
  const resuming = new Promise<void>(resolve => { resumed = resolve })
  vi.spyOn(rpc, 'request').mockImplementation(async (method) => {
    if (method !== 'thread/resume') return { data: [], nextCursor: null }
    await resuming
    return { thread: { id: threadId, status: { type: 'idle' }, turns: [] } } as Awaited<ReturnType<typeof rpc.request>>
  })
  const gateway = client.createGateway()
  const put = vi.spyOn(gateway, 'rpc').mockResolvedValue({ ok: true })
  const storage = vi.spyOn(gateway, 'storageSet').mockImplementation(async key => {
    if (key === 'queuedSends') await writing
  })
  client.setGateway(gateway)
  const bubbles = () => [...host.querySelectorAll('.qn-user-bubble .qn-sent-text')].filter(node => node.textContent === text)
  const receipt = (sentIds: string[], remaining: number, error?: string) => useApp.getState().handleGatewayEvent({ name: 'mobile.queue',
    payload: { targetId, threadId, agent, session: 'desktop', sentIds, remaining, error } })
  try {
    await act(() => {
      useApp.setState({ page: 'chat', activeId: conn.id, connections: [conn], eventsConnected: true,
        selectedAgent: agent, selectedTargetId: targetId, selectedThreadId: threadId, sessions: { [key]: session },
        agentSettings: parseMobileAgents({ backgroundQueue: true, queueStatus: true, queueSession: 'desktop', claudeDefaultView: 'sdk' }),
        draftText: text })
      root.render(<ChatPage />)
    })
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click())
    expect(host.querySelector('textarea')?.value).toBe('')
    expect(bubbles()).toHaveLength(1)
    expect(host.querySelector('.qn-queue')).toBeNull()
    expect(put.mock.calls.some(([, method]) => method === 'mobile.queue.put')).toBe(false)
    await act(() => saved())
    if (agent === 'codex') {
      expect(vi.mocked(rpc.request).mock.calls.some(([method]) => method === 'thread/resume')).toBe(true)
      expect(bubbles()).toHaveLength(1)
      expect(host.querySelector('.qn-queue')).toBeNull()
      await act(() => resumed())
    }
    const request = put.mock.calls.find(([, method]) => method === 'mobile.queue.put')?.[2] as { id: string }
    expect(request?.id).toBeTruthy()
    expect(bubbles()).toHaveLength(1)
    expect(host.querySelector('.qn-queue')).toBeNull()
    expect(host.querySelector('.qn-user-actions [aria-label="发送中"]')).toBeTruthy()
    expect(host.querySelector('.qn-send-button[aria-busy="true"]')).toBeNull()
    const stop = vi.fn()
    await act(() => useApp.setState({ slowSends: {
      [JSON.stringify([conn.id, targetId, agent, threadId])]: { clientId: request.id, stop },
    } }))
    expect(host.textContent?.match(/等待确认…/g)).toHaveLength(1)
    expect(host.querySelector('.qn-user-actions [aria-label="发送中"]')).toBeNull()
    const action = [...host.querySelectorAll<HTMLButtonElement>('.qn-user-actions button')].find(button => button.textContent === '停止等待')!
    await act(() => action.click())
    expect(stop).toHaveBeenCalledOnce()
    await act(() => useApp.setState({ slowSends: {} }))
    if (agent === 'pi') {
      await act(() => useApp.setState({ eventsConnected: false }))
      expect(host.querySelector('.qn-queue-item')?.textContent).toContain(text)
      await act(() => useApp.setState({ eventsConnected: true }))
      expect(host.querySelector('.qn-queue')).toBeNull()
      await act(() => receipt([], 1, '代发暂停'))
      expect(bubbles()).toHaveLength(0)
      expect(host.querySelector('.qn-queue-item')?.textContent).toContain(text)
      expect(host.textContent).toContain('代发暂停')
      return
    }
    if (agent === 'codex') {
      // 回执未到时又发一条相同正文，只有后一条在等待，不能让它越过队首。
      await act(async () => { await useApp.getState().send(text) })
      expect(host.querySelector('.qn-queue summary')?.textContent).toContain('1 条消息排队')
      expect(host.querySelectorAll('.qn-queue-item')).toHaveLength(1)
      expect(host.querySelector('.qn-queue')?.textContent).not.toContain('立即发送')
      expect(bubbles()).toHaveLength(1)
      await act(() => receipt([request.id], 1))
    }
    expect(bubbles()).toHaveLength(1)
    await act(() => useApp.setState(({ sessions }) => ({ sessions: { [key]: { ...session,
      state: applyNotification(sessions[key]!.state, { method: 'item/completed', params: { threadId, turnId: 'turn', completedAtMs: 123,
        item: { type: 'userMessage', id: 'remote', clientId: request.id, content: [{ type: 'text', text, text_elements: [] }] } } }),
    } } })))
    if (agent === 'claude') {
      expect(host.querySelector('.qn-queue')).toBeNull()
      await act(() => receipt([request.id], 0))
    } else {
      expect(host.querySelector('.qn-queue summary')?.textContent).toContain('1 条消息排队')
    }
    expect(bubbles()).toHaveLength(1)
    expect(host.querySelector('.qn-user-actions [aria-label="发送中"]')).toBeNull()
  } finally {
    saved()
    resumed()
    await act(() => root.unmount())
    host.remove()
    useApp.setState(initial, true)
    rpc.dispose()
    storage.mockRestore()
    put.mockRestore()
    client.setGateway(null)
    vi.unstubAllGlobals()
  }
})

it('首发待核对时可以从提示打开原对话', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const project = { id: 'project', targetId: 'local', name: '项目', path: '/project', lastOpenedAt: 0 }
  const pending = { createId: 'create', sendId: 'send', createAttempt: 'legacy' as const, threadId: 'original',
    text: '首条消息', error: '发送结果待核对', annotations: [], attachments: [], delegate: false,
    prefs: { model: null, effort: null, serviceTier: null } }
  const continueLocalDraftConversation = vi.fn(async () => true)
  try {
    await act(() => {
      useApp.setState({ page: 'chat', activeId: 'desktop', selectedLocalDraftId: 'draft', selectedThreadId: null,
        selectedTargetId: 'local', selectedProjectId: project.id, selectedAgent: 'claude', projects: [project],
        localDrafts: { draft: { id: 'draft', desktopId: 'desktop', fp: 'fp', project, agent: 'claude', pending } },
        continueLocalDraftConversation })
      root.render(<ChatPage />)
    })
    expect(host.querySelector('.qn-user-bubble')?.textContent).toBe('首条消息')
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent === '打开原对话')
    expect(button).toBeDefined()
    await act(() => button!.click())
    expect(continueLocalDraftConversation).toHaveBeenCalledTimes(1)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(initial, true)
    vi.unstubAllGlobals()
  }
})

it('手机版从右上角菜单回填输入历史，三个 Agent 共用同项目记录并按项目和电脑隔离', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const restoreDialogs = stubDialogs()
  const initial = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const first = { id: 'history-desktop-a', fp: 'history-a', name: '电脑 A', desktopName: '电脑 A', host: 'local', port: 38500, createdAt: 0 }
  const second = { ...first, id: 'history-desktop-b', fp: 'history-b' }
  const project = { id: 'history-project', targetId: 'local', name: '项目', path: '/history-project', lastOpenedAt: 0 }
  const otherProject = { ...project, id: 'other-project', path: '/other-project' }
  const send = vi.fn(async () => {
    useApp.setState({ draftText: '' })
    return true
  })
  const textarea = () => host.querySelector('textarea')!
  const pressUp = () => act(() => {
    textarea().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
  })
  const clickHeaderMenu = (label: string) => act(() => {
    host.querySelector<HTMLButtonElement>(`.qn-chat-header button[aria-label="${label}"]`)!.click()
  })
  const historyAction = () => Array.from(host.querySelectorAll<HTMLButtonElement>('dialog button'))
    .find((button) => button.textContent === '输入历史')
  const closeMenu = () => act(() => host.querySelector<HTMLButtonElement>('dialog button[aria-label="关闭"]')!.click())
  try {
    await act(() => {
      useApp.setState({ activeId: first.id, connections: [first, second], selectedTargetId: project.targetId,
        selectedProjectId: project.id, selectedThreadId: null, selectedAgent: 'codex', projects: [project, otherProject],
        draftText: '跨 Agent 的输入', setDraftText: (draftText) => useApp.setState({ draftText }), send })
      root.render(<ChatPage />)
    })
    await clickHeaderMenu('项目 的项目工具')
    expect(historyAction()).toBeUndefined()
    await closeMenu()
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click())
    expect(send).toHaveBeenCalledOnce()
    expect(host.querySelector('.qn-composer-toolbar button[aria-label="输入历史"]')).toBeNull()

    for (const selectedAgent of ['claude', 'pi'] as const) {
      await act(() => useApp.setState({ selectedAgent, draftText: '' }))
      await clickHeaderMenu('项目 的项目工具')
      await act(() => historyAction()!.click())
      expect(host.querySelectorAll('dialog')).toHaveLength(1)
      const dialog = host.querySelector('dialog[aria-label="输入历史"]')!
      const entry = dialog.querySelector('li button') as HTMLButtonElement
      expect(entry.textContent).toBe('跨 Agent 的输入')
      await act(() => entry.click())
      expect(host.querySelector('dialog')).toBeNull()
      expect(textarea().value).toBe('跨 Agent 的输入')
      await act(() => useApp.setState({ draftText: '' }))
      await pressUp()
      expect(textarea().value).toBe('跨 Agent 的输入')
    }

    await act(() => useApp.setState({ selectedProjectId: otherProject.id, draftText: '' }))
    await clickHeaderMenu('项目 的项目工具')
    expect(historyAction()).toBeUndefined()
    await closeMenu()
    await act(() => useApp.setState({ activeId: second.id, selectedProjectId: project.id }))
    await clickHeaderMenu('项目 的项目工具')
    expect(historyAction()).toBeUndefined()
    await closeMenu()
    await pressUp()
    expect(textarea().value).toBe('')

    await act(() => useApp.setState({ selectedProjectId: null, draftText: '无项目的输入' }))
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click())
    await clickHeaderMenu('对话操作')
    await act(() => historyAction()!.click())
    expect(host.querySelector('dialog[aria-label="输入历史"] li button')?.textContent).toBe('无项目的输入')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(initial, true)
    restoreDialogs()
    vi.unstubAllGlobals()
  }
})

it('手机技能按配对电脑和当前会话通道隔离，断线旧回包不能恢复缓存', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useApp.getState()
  const previousSkills = useSkills.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const targetId = 'local'
  const cwd = '/project'
  const connection = { id: 'skills-desktop', fp: 'fp-a', name: '电脑', desktopName: '电脑', host: 'local', port: 38500, createdAt: 0 }
  const transport = new MobileCodexTransport(targetId, async () => undefined)
  const firstRpc = new CodexRpc(transport)
  const replacementRpc = new CodexRpc(transport)
  const reply = (name: string) => ({ data: [{ skills: [{ name, path: `${cwd}/${name}/SKILL.md` }] }] })
  const firstRequest = vi.spyOn(firstRpc, 'request').mockResolvedValue(reply('first') as never)
  let finishObsolete!: (result: never) => void
  const replacementRequest = vi.spyOn(replacementRpc, 'request')
    .mockResolvedValueOnce(reply('replacement') as never)
    .mockReturnValueOnce(new Promise((resolve) => { finishObsolete = resolve }))
    .mockResolvedValue(reply('reconnected') as never)
  const session: AgentSession = {
    key: 'codex:local', agent: 'codex', targetId, rpc: firstRpc, transport, state: emptyState(),
    opened: true, opening: false, openError: null, lastSeq: null, resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(),
  }
  const namesFor = (fp: string) => useSkills.getState().lists[skillsKey(connection.id, fp, targetId, 'codex', cwd)]?.items?.map(({ name }) => name)
  try {
    await act(() => {
      useApp.setState({
        activeId: connection.id, connections: [connection], eventsConnected: true, selectedAgent: 'codex',
        selectedTargetId: targetId, selectedThreadId: null, selectedProjectId: 'skills-project',
        projects: [{ id: 'skills-project', targetId, name: '项目', path: cwd, lastOpenedAt: 0 }],
        sessions: { [session.key]: session }, loadModels: async () => {},
      })
      root.render(<ChatPage />)
    })
    expect(firstRequest).toHaveBeenCalledExactlyOnceWith('skills/list', { cwds: [cwd] })
    expect(namesFor('fp-a')).toEqual(['first'])

    const replacement = { ...session, rpc: replacementRpc }
    await act(() => useApp.setState({ sessions: { [session.key]: replacement } }))
    expect(namesFor('fp-a')).toEqual(['replacement'])

    await act(() => useApp.setState({ connections: [{ ...connection, fp: 'fp-b' }] }))
    expect(replacementRequest).toHaveBeenCalledTimes(2)
    expect(namesFor('fp-b')).toBeUndefined()
    await act(() => useApp.getState().handleGatewayEvent({ name: 'target.state', payload: { id: targetId, state: 'idle' } }))
    await act(() => finishObsolete(reply('obsolete') as never))
    expect(namesFor('fp-b')).toBeUndefined()
    expect(replacementRequest).toHaveBeenCalledTimes(2)

    await act(() => useApp.setState({ sessions: { [session.key]: replacement } }))
    expect(namesFor('fp-b')).toEqual(['reconnected'])
    expect(replacementRequest).toHaveBeenCalledTimes(3)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(initial, true)
    useSkills.setState(previousSkills, true)
    firstRpc.dispose()
    replacementRpc.dispose()
    vi.unstubAllGlobals()
  }
})

it('手机 /model 复用模型列表，模型按钮随速度档位显示对应闪电', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const restoreDialogs = stubDialogs()
  const initial = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const transport = new MobileCodexTransport('local', async () => undefined, 'codex')
  const rpc = new CodexRpc(transport)
  const loadModels = vi.fn().mockResolvedValue(undefined)
  const session: AgentSession = {
    key: 'codex:local', agent: 'codex', targetId: 'local', rpc, transport, state: emptyState(),
    opened: true, opening: false, openError: null, lastSeq: null, resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(),
  }
  const models = toModelOptions([{ model: 'sol', serviceTiers: [
    { id: 'priority', name: 'Fast' }, { id: 'ultrafast', name: 'Ultra Fast' },
  ] }])
  try {
    await act(() => {
      useApp.setState({
        activeId: 'speed-test-desktop', selectedAgent: 'codex', selectedTargetId: 'local', selectedThreadId: 'speed-test',
        eventsConnected: true,
        draftText: '', setDraftText: (draftText) => useApp.setState({ draftText }),
        modelPrefs: {}, sessions: { [session.key]: session }, loadModels,
        models: { [session.key]: { models, loading: false, error: null } },
      })
      root.render(<ChatPage />)
    })
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="选择模型与推理强度"]')!
    const input = host.querySelector('textarea')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '/mo')
      input.dispatchEvent(new InputEvent('input', { bubbles: true }))
    })
    const option = host.querySelector<HTMLButtonElement>('[aria-label="对话命令"] button')!
    expect(option.textContent).toContain('/model')
    loadModels.mockClear()
    await act(() => option.click())
    expect(loadModels).toHaveBeenCalledExactlyOnceWith('local', 'codex')
    const speeds = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="速度"] button')]
    expect(speeds.map((button) => button.textContent)).toEqual(['标准', '快速', '超快'])
    for (const index of [2, 1, 0]) {
      await act(() => speeds[index]!.click())
      expect(trigger.querySelectorAll('.lucide-zap')).toHaveLength(index === 1 ? 1 : 0)
      expect(trigger.querySelectorAll('svg.qn-ultrafast-icon')).toHaveLength(index === 2 ? 1 : 0)
      expect(trigger.getAttribute('aria-description')?.split(' · ').at(-1)).toBe(speeds[index]!.textContent)
    }
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(initial, true)
    rpc.dispose()
    restoreDialogs()
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('同目标的后台 %s 对话输出不重绘当前聊天室', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const transport = new MobileCodexTransport('local', async () => undefined, agent)
  const rpc = new CodexRpc(transport)
  const render = vi.fn()
  const makeThread = (id: string): ThreadView => ({
    id, status: 'running', activeTurnId: 'turn', pendingApprovals: [],
    items: [{ id: 'reply', kind: 'agent', text: '输出', streaming: true }],
  })
  const session: AgentSession = {
    key: `${agent}:local`, agent, targetId: 'local', rpc, transport, opened: false, opening: false, openError: null,
    lastSeq: null, resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(),
    state: { threads: { front: makeThread('front'), back: makeThread('back') } },
  }
  const append = (threadId: string) => act(() => useApp.setState(({ sessions }) => {
    const current = sessions[session.key]!
    return { sessions: { [session.key]: { ...current, state: applyNotification(current.state, {
      method: 'item/agentMessage/delta', params: { threadId, turnId: 'turn', itemId: 'reply', delta: '继续' },
    }) } } }
  }))
  try {
    await act(() => {
      useApp.setState({ selectedAgent: agent, selectedTargetId: 'local', selectedThreadId: 'front',
        sessions: { [session.key]: session } })
      root.render(<Profiler id="chat" onRender={render}><ChatPage /></Profiler>)
    })
    render.mockClear()
    await append('back')
    expect(render).not.toHaveBeenCalled()
    await append('front')
    expect(render).toHaveBeenCalled()
    expect(host.querySelector('.qn-body')?.textContent).toContain('输出继续')
    expect(host.querySelector('.qn-streaming')).toBeNull()
    await act(() => useApp.setState(({ sessions }) => ({
      sessions: { [session.key]: { ...sessions[session.key]!, openError: '连接失败' } },
    })))
    expect(host.querySelector('.qn-body')?.textContent).toContain('连接失败')
    await act(() => host.querySelector<HTMLButtonElement>('.qn-body .qn-note-close')!.click())
    expect(host.querySelector('.qn-body')?.textContent).not.toContain('连接失败')
    expect(useApp.getState().sessions[session.key]?.openError).toBe('连接失败')
    const next = agent === 'pi' ? '未找到 pi；请先由用户本人在目标机安装并登录 pi' : '打开对话超时'
    await act(() => useApp.setState({ sessions: { [session.key]: { ...session, openError: next } } }))
    expect(host.querySelector('.qn-body')?.textContent?.includes(next)).toBe(agent !== 'pi')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(initial, true)
    rpc.dispose()
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('手机版 %s 从对话菜单预览开发服务并保留复制操作', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const restoreDialogs = stubDialogs()
  const initial = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const project = { id: 'project', targetId: 'local', name: 'QingCode', path: '/work/QingCode', lastOpenedAt: 0 }
  const transport = new MobileCodexTransport(project.targetId, async () => undefined, agent)
  const rpc = new CodexRpc(transport)
  const thread: ThreadView = { id: 'menu-chat', status: 'running', activeTurnId: 'turn', pendingApprovals: [],
    items: [{ id: 'command', kind: 'command', command: 'pnpm dev', output: 'Local: http://localhost:5173/\n', status: 'inProgress' }] }
  const session: AgentSession = {
    key: `${agent}:${project.targetId}`, agent, targetId: project.targetId, rpc, transport,
    opened: true, opening: false, openError: null, lastSeq: null, claudeSdk: agent === 'claude',
    resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(), state: { threads: { [thread.id]: thread } },
  }
  const conversationActions = ['创建分支对话', '复制完整对话为 Markdown', '复制对话存储路径']
  const openMenu = async (label: string) => {
    await act(() => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click())
    return [...host.querySelectorAll('dialog .qn-sheet-action-label')].map((item) => item.textContent)
  }
  try {
    await act(() => {
      useApp.setState({ activeId: 'menu-desktop', selectedAgent: agent, selectedTargetId: project.targetId,
        selectedThreadId: thread.id, selectedProjectId: project.id, projects: [project], sessions: { [session.key]: session },
        agentSettings: parseMobileAgents({ webPreview: true, claudeDefaultView: 'sdk' }) })
      root.render(<ChatPage />)
    })
    expect(host.querySelector('.qn-chat-header button[aria-label="预览开发服务"]')).toBeNull()
    expect(await openMenu('QingCode 的项目工具')).toEqual([
      '复制项目路径', '置顶（仅此手机）', '浏览项目文件', '预览开发服务', '打开项目终端', '已归档对话', ...conversationActions,
    ])
    const previewAction = [...host.querySelectorAll<HTMLButtonElement>('dialog .qn-sheet-action')]
      .find((button) => button.textContent === '预览开发服务')!
    await act(() => previewAction.click())
    expect(host.querySelectorAll('dialog')).toHaveLength(1)
    const picker = host.querySelector('dialog[aria-label="预览开发服务"]')!
    expect(picker.querySelector('input[aria-label="端口"]')).not.toBeNull()
    expect(picker.querySelector('.qn-sheet-action')?.textContent).toContain('5173')
    await act(() => picker.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click())

    await act(() => useApp.setState({ selectedProjectId: null }))
    expect(await openMenu('对话操作')).toEqual(conversationActions)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(initial, true)
    rpc.dispose()
    restoreDialogs()
    vi.unstubAllGlobals()
  }
})

it('Claude 从 /plan 进入计划模式并恢复权限，弹层只显示三档', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const restoreDialogs = stubDialogs()
  const initial = useApp.getState()
  const saved = localStorage.getItem(ACCESS_PREFS_STORAGE_KEY)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const agent = 'claude'
  const targetId = 'local'
  const threadId = 'plan-chat'
  const transport = new MobileCodexTransport(targetId, async () => undefined, agent)
  const rpc = new CodexRpc(transport)
  const send = vi.fn()
  const thread: ThreadView = { id: threadId, status: 'idle', activeTurnId: null, pendingApprovals: [], items: [] }
  const session: AgentSession = {
    key: 'claude:local', agent, targetId, rpc, transport, state: { threads: { [threadId]: thread } },
    opened: true, opening: false, openError: null, lastSeq: null, accessSupported: true,
    resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(),
  }
  try {
    await act(() => {
      useApp.setState({
        page: 'chat', activeId: 'desktop', connections: [{ id: 'desktop', name: '电脑', host: 'local', port: 38500,
          fp: 'test', desktopName: '电脑', createdAt: 0 }],
        selectedAgent: agent, selectedTargetId: targetId, selectedThreadId: threadId, eventsConnected: true,
        sessions: { [session.key]: session }, send, draftText: '',
        setDraftText: (draftText) => useApp.setState({ draftText }),
      })
      useApp.getState().setAccessMode('auto')
      root.render(<ChatPage />)
    })
    const shield = host.querySelector<HTMLButtonElement>('button[aria-label^="访问模式"]')!
    await act(() => shield.click())
    expect([...document.querySelectorAll('dialog [aria-pressed] .font-medium')].map((row) => row.textContent))
      .toEqual(['请求批准', '替我批准', '完全访问'])
    await act(() => closeTopSheet())
    const input = host.querySelector('textarea')!
    const type = (text: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
      input.setSelectionRange(text.length, text.length)
      input.dispatchEvent(new InputEvent('input', { bubbles: true }))
    })
    await type('/plan')
    const entry = host.querySelector<HTMLButtonElement>('[aria-label="对话命令"] button')!
    expect(entry.textContent).toContain('/plan')
    await act(() => entry.click())
    expect(selectedAccessMode(useApp.getState())).toBe('plan')
    expect(input.value).toBe('')
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="退出计划模式"]')!.click())
    expect(selectedAccessMode(useApp.getState())).toBe('auto')
    await type('/plan 保留任务')
    await act(() => host.querySelector<HTMLButtonElement>('.qn-send-button')!.click())
    expect(selectedAccessMode(useApp.getState())).toBe('plan')
    expect(input.value).toBe('保留任务')
    expect(send).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    useApp.setState(initial, true)
    if (saved === null) localStorage.removeItem(ACCESS_PREFS_STORAGE_KEY)
    else localStorage.setItem(ACCESS_PREFS_STORAGE_KEY, saved)
    restoreDialogs()
    vi.unstubAllGlobals()
  }
})

it('Claude 新对话草稿按当前项目信任判断是否允许进入计划模式', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const restoreDialogs = stubDialogs()
  const initial = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const agent = 'claude'
  const transport = new MobileCodexTransport('local', async () => undefined, agent)
  const rpc = new CodexRpc(transport)
  const project = { id: 'project', targetId: 'local', name: '项目', path: '/project', lastOpenedAt: 0 }
  const session: AgentSession = {
    key: 'claude:local', agent, targetId: 'local', rpc, transport, state: emptyState(),
    opened: true, opening: false, openError: null, lastSeq: null, accessSupported: true,
    resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(),
  }
  const draft = { id: 'draft', desktopId: 'desktop', fp: 'test', project: { ...project, trusted: false }, agent, access: 'auto' } as const
  const setAccessMode = vi.fn()
  const show = (value: LocalConversationDraft) => act(() => useApp.setState({ localDrafts: { draft: value } }))
  try {
    await act(() => {
      useApp.setState({
        page: 'chat', activeId: 'desktop', connections: [{ id: 'desktop', name: '电脑', host: 'local', port: 38500,
          fp: 'test', desktopName: '电脑', createdAt: 0 }],
        agentSettings: parseMobileAgents({ projectTrustOnEdit: true }),
        projects: [draft.project], selectedProjectId: project.id, selectedAgent: agent, selectedTargetId: 'local',
        selectedThreadId: null, selectedLocalDraftId: 'draft', localDrafts: { draft }, eventsConnected: true,
        sessions: { [session.key]: session }, draftText: '', setAccessMode,
        setDraftText: (draftText) => useApp.setState({ draftText }),
      })
      root.render(<ChatPage />)
    })
    const input = host.querySelector('textarea')!
    const submitPlan = async () => {
      await act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '/plan 保留任务')
        input.setSelectionRange(input.value.length, input.value.length)
        input.dispatchEvent(new InputEvent('input', { bubbles: true }))
      })
      await act(() => host.querySelector<HTMLButtonElement>('.qn-send-button')!.click())
    }
    const shield = () => host.querySelector<HTMLButtonElement>('.qn-access-chip')!
    await act(() => shield().click())
    expect(host.querySelector('dialog')?.textContent).toContain('信任此项目？')
    expect(host.querySelector('dialog')?.textContent).toContain(project.path)
    await act(() => [...host.querySelectorAll<HTMLButtonElement>('dialog button')].find((button) => button.textContent === '取消')!.click())
    await submitPlan()
    expect(setAccessMode).not.toHaveBeenCalled()
    await act(() => useApp.setState({ projects: [{ ...project, trusted: true }] }))
    await act(() => shield().click())
    await act(() => host.querySelector<HTMLButtonElement>('dialog button[aria-label="请求批准"]')!.click())
    expect(setAccessMode).toHaveBeenCalledTimes(1)
    setAccessMode.mockClear()
    await submitPlan()
    expect(setAccessMode).toHaveBeenCalledExactlyOnceWith('plan')
    expect(input.value).toBe('保留任务')

    await show({ ...draft, access: 'plan', planReturn: 'auto' })
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="退出计划模式"]')!.click())
    expect(setAccessMode).toHaveBeenLastCalledWith('auto')
    await act(() => useApp.setState({ projects: [{ ...project, trusted: false }] }))
    setAccessMode.mockClear()
    await submitPlan()
    expect(setAccessMode).not.toHaveBeenCalled()
    await act(() => shield().click())
    expect(host.querySelector('dialog')?.textContent).toContain('信任此项目？')
    await act(() => useApp.setState({ projects: [{ ...project, path: '/different', trusted: false }] }))
    expect(host.querySelector('dialog')).toBeNull()
    expect(shield().disabled).toBe(true)
    await act(() => useApp.setState({ projects: [{ ...project, trusted: false }] }))
    expect(host.querySelector('dialog')).toBeNull()
  } finally {
    await act(() => root.unmount())
    restoreDialogs()
    host.remove()
    rpc.dispose()
    transport.dispose()
    useApp.setState(initial, true)
    vi.unstubAllGlobals()
  }
})

it('宽屏左栏拖动时限制宽度，松手保存，窄屏继续使用抽屉', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  let wide = true
  let change: (() => void) | undefined
  vi.stubGlobal('matchMedia', () => ({
    get matches() { return wide },
    addEventListener: (_: string, callback: () => void) => { change = callback },
    removeEventListener: () => {},
  }))
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const preferences = useMobilePreferences.getState()
  const storageKey = 'qn.mobile.preferences'
  const saved = localStorage.getItem(storageKey)
  let stopViewport: (() => void) | undefined
  let restoreLayoutWidth: (() => void) | undefined
  const layout = () => host.querySelector<HTMLElement>('.qn-chat-layout')!
  const handle = () => host.querySelector<HTMLElement>('.qn-session-resizer')!
  const width = () => layout().style.getPropertyValue('--qn-chat-sidebar-width')
  const preview = () => layout().style.getPropertyValue('--qn-chat-sidebar-preview-width')
  const pointer = (type: string, clientX: number, pointerId = 1) => act(() => {
    handle().dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX }), { pointerId }))
  })
  const key = (value: string) => act(() => handle().dispatchEvent(
    new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: value }),
  ))
  try {
    useMobilePreferences.setState({ chatSidebarWidth: 300 })
    await act(() => root.render(<ChatPage />))
    handle().setPointerCapture = vi.fn()
    expect(width()).toBe('300px')
    expect(handle().getAttribute('aria-controls')).toBe('qn-chat-session-sidebar')

    await pointer('pointerdown', 300)
    await pointer('pointermove', 100)
    expect(preview()).toBe('240px')
    expect(width()).toBe('300px')
    await pointer('pointermove', 900, 2)
    expect(preview()).toBe('240px')
    await pointer('pointermove', 900)
    expect(preview()).toBe('400px')
    await pointer('pointerup', 900)
    expect(preview()).toBe('')
    expect(width()).toBe('400px')
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toMatchObject({ chatSidebarWidth: 400 })

    await pointer('pointerdown', 400)
    await pointer('pointermove', 350)
    expect(preview()).toBe('350px')
    await pointer('pointercancel', 350)
    expect(preview()).toBe('')
    expect(width()).toBe('400px')

    await key('ArrowLeft')
    expect(width()).toBe('390px')
    await key('Home')
    expect(width()).toBe('240px')
    await key('Enter')
    expect(width()).toBe('300px')
    await key('End')
    await pointer('pointerdown', 400)
    await pointer('pointermove', 360)
    expect(preview()).toBe('360px')

    await act(() => { wide = false; change?.() })
    expect(handle()).toBeNull()
    expect(width()).toBe('')
    expect(preview()).toBe('')
    expect(host.querySelector('[aria-label="切换对话"]')).not.toBeNull()
    await act(() => { wide = true; change?.() })
    expect(width()).toBe('400px')
    expect(handle().getAttribute('aria-valuenow')).toBe('400')

    const phoneViewport = Object.assign(new EventTarget(), { width: 980, height: 1900, scale: 393 / 980 })
    vi.stubGlobal('visualViewport', phoneViewport)
    const layoutWidth = vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(980)
    restoreLayoutWidth = () => layoutWidth.mockRestore()
    await act(() => { stopViewport = startBrowserViewport() })
    expect(handle()).toBeNull()
    layoutWidth.mockReturnValue(1280)
    // 触屏浏览器采用桌面布局宽度时，依据实际窗口切换。键盘只影响高度，搜索框不应重建。
    const resize = (width: number, height: number) => act(() => {
      Object.assign(phoneViewport, { width: 1280, height: height * 1280 / width, scale: width / 1280 })
      phoneViewport.dispatchEvent(new Event('resize'))
    })
    await resize(768, 1024)
    expect(handle()).toBeNull()
    await resize(1024, 768)
    const search = host.querySelector<HTMLInputElement>('.qn-session-sidebar input')!
    search.focus()
    await resize(1024, 384)
    expect(document.activeElement).toBe(search)
    expect(document.documentElement.style.getPropertyValue('--qn-viewport-height')).toBe('384px')
    expect(width()).toBe('400px')
    await resize(540, 768)
    expect(handle()).toBeNull()
    expect(host.querySelector('[aria-label="切换对话"]')).not.toBeNull()
  } finally {
    await act(() => root.unmount())
    stopViewport?.()
    restoreLayoutWidth?.()
    useMobilePreferences.setState(preferences)
    if (saved === null) localStorage.removeItem(storageKey)
    else localStorage.setItem(storageKey, saved)
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('对话使用保存的字号，双指张合不会改变字号', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const preference = 'qn.mobile.chatFontSize'
  const previous = localStorage.getItem(preference)
  try {
    saveChatFont(21)
    await act(() => root.render(<ChatPage />))
    const surface = host.querySelector<HTMLElement>('.qn-chat-surface')!
    const font = () => surface.style.getPropertyValue('--chat-font')
    const touch = (type: string, positions: number[]) => surface.dispatchEvent(
      Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
        touches: positions.map((clientX, identifier) => ({ identifier, clientX, clientY: 0, target: surface })),
      }),
    )
    expect(font()).toBe('21px')
    await act(() => {
      touch('touchstart', [10, 110])
      touch('touchmove', [10, 250])
      expect(font()).toBe('21px')
      touch('touchmove', [10, 30])
      expect(font()).toBe('21px')
      touch('touchend', [])
    })
    expect(readChatFont()).toBe(21)
  } finally {
    await act(() => root.unmount())
    host.remove()
    if (previous === null) localStorage.removeItem(preference)
    else localStorage.setItem(preference, previous)
    vi.unstubAllGlobals()
  }
})

it('输入斜杠后可触摸执行命令，命令文本不会作为消息发送', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const newThread = vi.fn().mockResolvedValue(true)
  const send = vi.fn()
  try {
    await act(() => {
      useApp.setState({ selectedTargetId: 'local', selectedAgent: 'pi', draftText: '', newThread, send,
        setDraftText: (draftText) => useApp.setState({ draftText }) })
      root.render(<ChatPage />)
    })
    const input = host.querySelector('textarea')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '/ne')
      input.dispatchEvent(new InputEvent('input', { bubbles: true }))
    })
    const option = host.querySelector<HTMLButtonElement>('[aria-label="对话命令"] button')
    expect(option?.textContent).toContain('/new')
    await act(() => option?.click())
    expect(newThread).toHaveBeenCalledExactlyOnceWith()
    expect(send).not.toHaveBeenCalled()
    expect(input.value).toBe('')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(initial)
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('首次打开已完成的 %s 对话可点按历史建议填入草稿', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const transport = new MobileCodexTransport('local', async () => undefined, agent)
  const rpc = new CodexRpc(transport)
  const send = vi.fn()
  const thread = { id: 'desktop-chat', status: { type: 'idle' }, turns: [{
    id: 'saved-turn', status: 'completed', promptSuggestion: '继续跑测试',
    items: [{ type: 'agentMessage', id: 'reply', text: '已检查' }],
  }] } as unknown as Thread
  const session: AgentSession = {
    key: `${agent}:local`, agent, targetId: 'local', rpc, transport,
    opened: true, opening: false, openError: null, lastSeq: null,
    resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(), state: loadRecentThreadHistory(emptyState(), thread, null, undefined),
  }
  try {
    await act(() => {
      useApp.setState({ selectedTargetId: 'local', selectedAgent: agent, selectedThreadId: thread.id,
        draftText: '', eventsConnected: true, sessions: { [session.key]: session }, send,
        setDraftText: (draftText) => useApp.setState({ draftText }) })
      root.render(<ChatPage />)
    })
    const suggestion = host.querySelector<HTMLButtonElement>('[aria-label="填入建议：继续跑测试"]')
    expect(suggestion).not.toBeNull()
    await act(() => suggestion!.click())
    expect(host.querySelector('textarea')?.value).toBe('继续跑测试')
    expect(send).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    useApp.setState(initial)
    vi.unstubAllGlobals()
  }
})

it('轮次结束后仍可回答 Codex 异步提问，回显后显示已发送的答案', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useApp.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const transport = new MobileCodexTransport('local', async () => undefined)
  const rpc = new CodexRpc(transport)
  const send = vi.fn<(text: string) => Promise<boolean>>().mockResolvedValue(true)
  const threadId = 'async-question-thread'
  const turnId = 'turn'
  const title = '你说的「三端」具体指哪三个？'
  const choices = ['Windows、Linux 桌面和 Android', 'Windows、macOS 桌面和 Android', 'Codex、Claude、pi 三个 Agent']
  const question = {
    type: 'agentMessage', id: 'question', text: [title, ...choices].join('\n\n'),
    delivery: 'async', questions: [{ title, options: choices }],
  }
  const history = [
    { type: 'userMessage', id: 'hello', content: [{ type: 'text', text: '支持三端' }] },
    { type: 'reasoning', id: 'thinking', summary: ['检查范围'] },
    question,
    { type: 'agentMessage', id: 'final', text: '等你选好后继续。' },
  ]
  const note = (method: string, params: object) => ({ method, params: { threadId, turnId, ...params } }) as ServerNotification
  const finished = applyNotification(emptyState(), note('turn/completed', {
    turn: { id: turnId, items: history, status: 'completed' },
  }))
  const session: AgentSession = {
    key: 'codex:local', agent: 'codex', targetId: 'local', rpc, transport,
    opened: true, opening: false, openError: null, lastSeq: null,
    resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(), state: finished,
  }
  try {
    await act(() => {
      useApp.setState({ selectedTargetId: 'local', selectedAgent: 'codex', selectedThreadId: threadId,
        eventsConnected: true, sessions: { [session.key]: session }, send })
      root.render(<ChatPage />)
    })
    const options = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    expect(options.map((option) => option.textContent)).toEqual(choices)
    const submit = [...host.querySelectorAll('button')].find((button) => button.textContent === '提交回答')!
    expect(submit.disabled).toBe(true)
    await act(() => options[0]!.click())
    await act(() => submit.click())
    const reply = send.mock.calls[0]![0]
    expect(parseAsyncQuestionReply(reply)).toEqual([{
      questionItemId: '["request_user_input_async","question",0]', question: title, answer: choices[0],
    }])
    expect(send).toHaveBeenCalledExactlyOnceWith(reply, [], false, 'steer', { keepDraft: true })

    await act(() => useApp.setState({ activeId: 'desktop', queuedSends: {
      [JSON.stringify(['desktop', 'local', 'codex', threadId])]: [{
        id: 'retained', text: reply, annotations: [], attachments: [], delegate: false, overrides: {}, error: UNCONFIRMED_QUEUED_SEND,
      }],
    } }))
    expect(host.textContent).toContain('回答已保留')
    expect(host.querySelector('.qn-queue-item')?.textContent).toContain(choices[0])
    expect([...host.querySelectorAll('button')].find((button) => button.textContent === '继续发送')?.disabled).toBe(false)

    await act(() => useApp.setState({ sessions: { [session.key]: { ...session, state: applyNotification(finished,
      note('item/completed', { item: { type: 'userMessage', id: 'answer', content: [{ type: 'text', text: reply }] } })),
    } }, queuedSends: {} }))
    expect(host.querySelector('[role="radio"]')).toBeNull()
    const answer = [...host.querySelectorAll('.qn-user-bubble')].at(-1)
    expect(answer?.querySelector('blockquote')?.textContent).toBe(title)
    expect(answer?.querySelector('.qn-sent-response')?.textContent).toBe(choices[0])
    expect(host.textContent).not.toContain('send_user_message_question_reply')
  } finally {
    await act(() => root.unmount())
    rpc.dispose()
    useApp.setState(initial)
    vi.unstubAllGlobals()
  }
})

it.each(['claude', 'codex', 'pi'] as const)('%s 引导在对话内显示加载，收到回显后保留一条消息', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useApp.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const transport = new MobileCodexTransport('local', async () => undefined)
  const rpc = new CodexRpc(transport)
  const address = { desktopId: 'desktop', targetId: 'local', agent, threadId: 'thread' } as const
  const turnId = 'turn'
  const item = {
    type: 'userMessage' as const, id: 'steer', clientId: 'steer',
    ...(agent === 'codex' ? {} : { steering: 'currentTurn' }),
    content: [{ type: 'text' as const, text: '补充要求', text_elements: [] }],
  }
  const state = applyNotification(emptyState(), { method: 'turn/started', params: {
    threadId: address.threadId, turn: {
      id: turnId, rootTurnId: null, items: [], itemsView: 'full', status: 'inProgress',
      error: null, startedAt: null, completedAt: null, durationMs: null,
    },
  } })
  const pending = addOptimisticUser(state, address.threadId, pendingSteerItem(agent, item.id, item.content))
  const session: AgentSession = {
    key: `${agent}:local`, agent, targetId: 'local', rpc, transport,
    opened: true, opening: false, openError: null, lastSeq: null,
    resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(), state: pending,
  }
  try {
    await act(() => {
      useApp.setState({ activeId: address.desktopId, selectedTargetId: address.targetId, selectedAgent: address.agent,
        selectedThreadId: address.threadId, sessions: { [session.key]: session }, eventsConnected: true,
      })
      root.render(<ChatPage />)
    })
    expect(host.querySelector('.qn-user-bubble')?.textContent).toContain('补充要求')
    expect(host.querySelector('.qn-send-mode [role="status"]')?.textContent).toBe('引导中…')
    const received = applyNotification(pending, { method: 'item/completed',
      params: { threadId: address.threadId, turnId, item, completedAtMs: Date.now() } })
    await act(() => useApp.setState({ sessions: { [session.key]: { ...session, state: received } } }))
    expect(received.threads[address.threadId]?.activeTurnId).toBe(turnId)
    expect(host.textContent).not.toContain('引导中…')
    expect(host.querySelectorAll('.qn-user-bubble')).toHaveLength(1)
    const badge = host.querySelector<HTMLButtonElement>('.qn-send-mode')!
    expect(badge.textContent).toBe('引导')
    await act(() => badge.click())
    expect(host.textContent).toContain('已补充到正在执行的任务中。')
  } finally {
    await act(() => root.unmount())
    rpc.dispose()
    useApp.setState(initial)
    vi.unstubAllGlobals()
  }
})

it('最终回复所在分页保留工作用时和回复时间，展开后显示完整工作步骤', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useApp.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const transport = new MobileCodexTransport('local', async () => undefined)
  const rpc = new CodexRpc(transport)
  const completedAtMs = new Date(2026, 10, 27, 15, 52).getTime()
  const thread: ThreadView = {
    id: 'timed', status: 'idle', activeTurnId: null, pendingApprovals: [],
    turns: [{ id: 'turn', outcome: 'completed', startedAtMs: completedAtMs - 544_000, durationMs: 544_000,
      itemIds: ['user', 'interim', 'thinking', 'command', 'file', 'reply'] }],
    items: [
      { kind: 'user', id: 'user', text: '开始' },
      { kind: 'agent', id: 'interim', text: '先梳理引用点', streaming: false },
      { kind: 'reasoning', id: 'thinking', summary: '检查文件', streaming: false },
      { kind: 'command', id: 'command', command: 'git status --short', output: '', status: 'completed', exitCode: 0 },
      { kind: 'fileChange', id: 'file', changes: [{ path: 'app.ts', kind: 'update' }], status: 'completed' },
      { kind: 'agent', id: 'reply', text: '检查完成', completedAtMs, streaming: false },
      // 让默认分页起点正好落在最终回复，验证用时摘要一起显示。
      ...Array.from({ length: 30 }, (_, index) => [
        { kind: 'user', id: `next-${index}`, text: `问题 ${index}` } as const,
        ...(index < 29 ? [{ kind: 'agent', id: `next-reply-${index}`, text: `后续记录 ${index}`, streaming: false } as const] : []),
      ]).flat(),
    ],
  }
  const session: AgentSession = {
    key: 'codex:local', agent: 'codex', targetId: 'local', rpc, transport,
    opened: true, opening: false, openError: null, lastSeq: null,
    resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(), state: { threads: { timed: thread } },
  }
  try {
    await act(() => {
      useApp.setState({ selectedTargetId: 'local', selectedThreadId: thread.id, sessions: { [session.key]: session } })
      root.render(<ChatPage />)
    })
    const summary = host.querySelector('summary')!
    expect(summary.textContent).toContain('工作了 9m 4s')
    expect(summary.querySelector('time')?.dateTime).toBe(new Date(completedAtMs).toISOString())
    expect(host.querySelectorAll('time')).toHaveLength(1)
    expect(host.textContent!.indexOf('工作了 9m 4s')).toBeLessThan(host.textContent!.indexOf('检查完成'))
    expect(host.textContent).not.toContain('先梳理引用点')
    expect(host.textContent).not.toContain('已运行 1 条命令')
    await act(() => {
      const details = summary.closest('details')!
      details.open = true
      details.dispatchEvent(new Event('toggle'))
    })
    expect(host.textContent).toContain('先梳理引用点')
    expect(host.textContent).toContain('已运行 1 条命令')
    expect(host.textContent).toContain('改动 1 个文件')
    const toolSummary = [...host.querySelectorAll('summary')].find((entry) => entry.textContent?.includes('已运行 1 条命令'))!
    await act(() => {
      const details = toolSummary.closest('details')!
      details.open = true
      details.dispatchEvent(new Event('toggle'))
    })
    const thought = [...host.querySelectorAll('summary')].find((entry) => entry.textContent === '思考过程')
    expect(thought?.querySelector('.lucide-lightbulb')).toBeTruthy()
  } finally {
    await act(() => root.unmount())
    useApp.setState(initial)
    rpc.dispose()
    vi.unstubAllGlobals()
  }
})

it('Android 点安装包链接先显示文件名和大小，取消不下载，确认后仅下载所选文件', async () => {
  clearToasts()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const restoreDialogs = stubDialogs()
  const initial = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const transport = new MobileCodexTransport('local', async () => undefined)
  const rpc = new CodexRpc(transport)
  const conn = { id: 'desktop', fp: 'test', name: '电脑', desktopName: '电脑', host: 'localhost', port: 38500, createdAt: 0 }
  const thread: ThreadView = {
    id: 'files', status: 'idle', activeTurnId: null, pendingApprovals: [],
    items: [{ kind: 'agent', id: 'reply', streaming: false,
      text: '[Windows 安装包](sandbox:/mnt/data/app.exe) · [Android APK](sandbox:/mnt/data/app.apk)' }],
  }
  const session: AgentSession = {
    key: 'codex:local', agent: 'codex', targetId: 'local', rpc, transport,
    opened: true, opening: false, openError: null, lastSeq: null,
    resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(), state: { threads: { files: thread } },
  }
  const read = vi.spyOn(projectApi, 'projectRpc').mockResolvedValue({ size: 2 * 1024 * 1024 })
  const device = vi.spyOn(client, 'callDevice').mockResolvedValue(null)
  const dialog = () => host.querySelector('dialog[open]')
  const action = (label: string) => [...dialog()!.querySelectorAll('button')].find((button) => button.textContent === label)!
  try {
    await act(() => {
      useApp.setState({ page: 'chat', connections: [conn], activeId: conn.id, selectedTargetId: 'local',
        selectedAgent: 'codex', selectedThreadId: thread.id, sessions: { [session.key]: session } })
      root.render(<><ChatPage /><Toaster /></>)
    })
    const [exe, apk] = host.querySelectorAll<HTMLElement>('[role="link"]')
    await act(() => exe!.click())
    expect(device).not.toHaveBeenCalledWith('download.start', expect.anything(), expect.anything())
    expect(dialog()?.textContent).toContain('app.exe')
    expect(dialog()?.textContent).toContain('2 MiB')
    await act(() => action('取消').click())
    expect(dialog()).toBeNull()
    // 先点的 EXE 回包较晚时，不能替换已经选中的 APK。
    let finish!: () => void
    read.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve({ size: 200 * 1024 * 1024 }) }))
    await act(() => exe!.click())
    await act(() => apk!.click())
    await act(() => finish())
    expect(dialog()?.textContent).toContain('app.apk')
    expect(device).not.toHaveBeenCalledWith('download.start', expect.anything(), expect.anything())
    // 确认期间另一个下载占位，开始时还没有可读的快照，随后恢复进度。
    vi.useFakeTimers()
    const active = { id: 'existing', state: 'running', path: 'old.apk', name: 'old.apk', size: 100, written: 30, auto: true }
    device.mockRejectedValueOnce(new NativeRequestError('请先完成或取消当前下载', 'download_busy'))
      .mockResolvedValueOnce(null).mockResolvedValueOnce(active)
    await act(() => action('下载').click())
    await act(() => vi.advanceTimersByTimeAsync(250))
    expect(dialog()).toBeNull()
    expect(device.mock.calls.filter(([method]) => method === 'download.start')).toEqual([
      ['download.start', expect.objectContaining({ targetId: 'local', projectId: 'qn-sandbox-download', path: 'app.apk', name: 'app.apk' }), 300_000],
    ])
    const notice = () => host.querySelector('.qn-toast')
    expect(notice()?.textContent).toContain('正在下载 old.apk · 30%')
    expect(notice()?.textContent).not.toContain('请先完成或取消')
    await act(() => notice()!.querySelector<HTMLButtonElement>('[aria-label="关闭提示"]')!.click())
    device.mockResolvedValueOnce({ ...active, written: 50 })
    await act(() => vi.advanceTimersByTimeAsync(1000))
    expect(notice()).toBeNull()
    // 重新点附件无需再访问电脑，取消只针对实际在下载的任务。
    read.mockClear()
    device.mockResolvedValueOnce({ ...active, written: 60 })
    await act(() => apk!.click())
    expect(read).not.toHaveBeenCalled()
    expect(notice()?.textContent).toContain('60%')
    expect(dialog()).toBeNull()
    await act(() => notice()!.querySelector<HTMLButtonElement>('.qn-note-action')!.click())
    expect(device).toHaveBeenCalledWith('download.cancel', { id: 'existing' }, 5_000)
    expect(notice()?.textContent).toContain('正在取消下载 old.apk')
    device.mockResolvedValueOnce({ ...active, state: 'cancelled' })
    await act(() => vi.advanceTimersByTimeAsync(1000))
    expect(notice()).toBeNull()
    await act(() => apk!.click())
    expect(dialog()?.textContent).toContain('app.apk')
    expect(device.mock.calls.filter(([method]) => method === 'download.start')).toHaveLength(1)
    await act(() => action('下载').click())
    expect(device.mock.calls.filter(([method]) => method === 'download.start')).toHaveLength(2)
  } finally {
    await act(() => root.unmount())
    vi.useRealTimers()
    clearToasts()
    host.remove()
    read.mockRestore()
    device.mockRestore()
    restoreDialogs()
    useApp.setState(initial, true)
    rpc.dispose()
    vi.unstubAllGlobals()
  }
})

it('长会话先显示最新消息，可以逐批查看完整历史', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useApp.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const transport = new MobileCodexTransport('local', async () => undefined)
  const rpc = new CodexRpc(transport)
  const thread: ThreadView = {
    id: 'long', status: 'idle', activeTurnId: null, pendingApprovals: [],
    items: Array.from({ length: 125 }, (_, i) => ({ kind: 'agent', id: String(i), text: `记录[${i}]`, streaming: false })),
  }
  const session: AgentSession = {
    key: 'codex:local', agent: 'codex', targetId: 'local', rpc, transport,
    opened: true, opening: false, openError: null, lastSeq: null,
    resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(), state: { threads: { long: thread } },
  }
  const earlier = () => [...host.querySelectorAll('button')].find((button) => button.textContent === '查看更早消息')
  try {
    await act(() => {
      useApp.setState({
        selectedTargetId: 'local', selectedThreadId: thread.id, eventsConnected: true,
        sessions: { [session.key]: session },
      })
      root.render(<ChatPage />)
    })
    expect(host.textContent).toContain('记录[124]')
    expect(host.querySelector('button[aria-label="访问模式：请求批准（跟随总控）"]')).not.toBeNull()
    expect(host.textContent).toContain('记录[65]')
    expect(host.textContent).not.toContain('记录[64]')
    await act(() => earlier()?.click())
    expect(host.textContent).toContain('记录[5]')
    expect(host.querySelector('[aria-label="回到最新"]')).toBeNull()
    expect(host.textContent).not.toContain('记录[4]')
    await act(() => earlier()?.click())
    expect(host.textContent).toContain('记录[0]')
    expect(earlier()).toBeUndefined()
  } finally {
    await act(() => root.unmount())
    useApp.setState(initial)
    rpc.dispose()
    vi.unstubAllGlobals()
  }
})

it('中断失败可重试，最近一次中断可继续，轮次失败仍保留详情', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const dialogMethods = Object.entries({
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false },
  }).map(([name, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name)
    Object.defineProperty(HTMLDialogElement.prototype, name, { value, configurable: true })
    return { name, descriptor }
  })
  const transport = new MobileCodexTransport('local', async () => undefined)
  const rpc = new CodexRpc(transport)
  const thread: ThreadView = {
    id: 'thread', status: 'running', activity: 'running', activeTurnId: 'turn', pendingApprovals: [],
    items: [
      { kind: 'user', id: 'message', text: '开始' },
      { kind: 'agent', id: 'reply', text: '已检查项目，继续处理', streaming: false },
      { kind: 'command', id: 'command', command: 'git status --short', output: '', status: 'completed', exitCode: 0 },
    ],
  }
  const session: AgentSession = {
    key: 'codex:local', agent: 'codex', targetId: 'local', rpc, transport,
    threadRecovery: true, opened: true, opening: false, openError: null, lastSeq: null,
    resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(), state: { threads: { thread } },
  }
  const interrupt = vi.fn<() => Promise<void>>()
  const send = vi.fn<typeof initial.send>().mockImplementation(async () => {
    useApp.setState({ sending: true })
    return true
  })
  const sendRevision = vi.fn<typeof initial.sendRevision>().mockResolvedValue(true)
  let rejectStop: (error: Error) => void
  interrupt.mockImplementation(() => new Promise((_, reject) => { rejectStop = reject }))

  function setTurn(view: ThreadView) {
    useApp.setState({ sessions: { [session.key]: { ...session, state: { threads: {
      thread: view,
      'other-thread': { ...view, id: 'other-thread' },
    } } } } })
  }

  function stopButton(label: string) {
    const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
    if (!button) throw new Error(`缺少按钮 ${label}`)
    return button
  }
  const continueButton = () => host.querySelector<HTMLButtonElement>('button.qn-turn-continue')
  const copyError = vi.spyOn(clipboard, 'copyWithFeedback').mockResolvedValue(true)

  try {
    await act(() => {
      useApp.setState({ activeId: 'desktop', selectedTargetId: 'local', selectedThreadId: 'thread', eventsConnected: true,
        draftText: '', interrupt, send, sendRevision })
      setTurn(thread)
      root.render(<ChatPage />)
    })
    const progress = () => host.querySelector('.qn-run-strip [role="status"]')?.textContent
    expect(progress()).toContain('Codex 正在思考…')
    // 固定在消息区之外，翻看历史时仍能看到。
    expect(host.querySelector('.qn-body .qn-run-strip')).toBeNull()
    expect(host.querySelector('.qn-run-strip .qn-thinking-indicator')).not.toBeNull()
    expect(continueButton()).toBeNull()
    await act(() => {
      useApp.setState({ targetStates: { local: { id: 'local', state: 'ready' } } })
      setTurn({ ...thread, turns: [{ id: 'turn', itemIds: ['message'], observedStartAtMs: Date.now() - 60_000,
        startedAtMs: null, durationMs: null }] })
    })
    expect(progress()).toBe('正在等待 Codex 首次响应')
    const retryQuietTurn = vi.fn<typeof initial.retryQuietTurn>().mockResolvedValue(true)
    const branch = () => Array.from(host.querySelectorAll('button')).find(b => b.textContent === '创建分支重试')!
    await act(() => {
      useApp.setState({ retryQuietTurn })
      branch().click()
    })
    expect(retryQuietTurn).not.toHaveBeenCalled()
    expect(host.textContent).toContain('停止当前轮次并重新发送？')
    await act(() => branch().click())
    expect(retryQuietTurn).toHaveBeenCalledWith('turn', 'fork')
    await act(() => setTurn({ ...thread, turns: [{ id: 'turn', itemIds: ['message', 'reply'],
      observedStartAtMs: Date.now() - 60_000, startedAtMs: null, durationMs: null }] }))
    expect(progress()).not.toContain('正在等待 Codex 首次响应')
    await act(() => setTurn({ ...thread, lastProgressAtMs: Date.now() - 6 * 60_000 }))
    expect(progress()).toBe('已 6 分钟没有新进展，可继续等待或停止本轮')
    const retryError = 'Reconnecting... 2/5\n429: {"message":"Rate limit exceeded","request_id":"req-123"}'
    await act(() => setTurn({ ...thread, error: retryError }))
    expect(progress()).toBeUndefined()
    expect(host.querySelector('.qn-turn-error[role="status"]')?.textContent).toContain('正在自动重试')
    const rawError = () => host.querySelector('[aria-label="原始错误"]')?.textContent
    const expandError = () => host.querySelector<HTMLButtonElement>('.qn-turn-error button[aria-expanded]')
    expect(rawError()).toBe(retryError)
    expect(expandError()).toBeNull()
    const longError = '429 Too Many Requests\nretry after 458s\nheaders:\ncontent-type=application/json\nrequest_id=req-456'
    await act(() => setTurn({ ...thread, error: longError }))
    expect(expandError()?.getAttribute('aria-expanded')).toBe('false')
    expect(rawError()).not.toContain('req-456')
    const copyButton = [...host.querySelectorAll<HTMLButtonElement>('.qn-turn-error button')].find((button) => button.textContent === '复制错误')
    expect(copyButton).toBeDefined()
    await act(() => copyButton?.click())
    expect(copyError).toHaveBeenCalledExactlyOnceWith(longError)
    await act(() => expandError()?.click())
    expect(expandError()?.getAttribute('aria-expanded')).toBe('true')
    expect(rawError()).toBe(longError)
    await act(() => expandError()?.click())
    expect(rawError()).not.toContain('req-456')
    await act(() => setTurn({ ...thread, status: 'idle', activeTurnId: null, turns: [
      { id: 'turn', outcome: 'failed', error: longError, startedAtMs: null, durationMs: null, itemIds: ['message', 'reply', 'command'] },
      { id: 'next', outcome: 'completed', startedAtMs: null, durationMs: null, itemIds: [] },
    ] }))
    expect(host.querySelector('[data-chat-entry="error-turn"] [aria-label="原始错误"]')).not.toBeNull()
    const historyError = '[data-chat-entry="error-turn"]'
    const copyHistory = [...host.querySelectorAll<HTMLButtonElement>(historyError + ' button')].find((button) => button.textContent === '复制错误')
    await act(() => copyHistory!.click())
    expect(copyError).toHaveBeenCalledTimes(2)
    expect(copyError).toHaveBeenLastCalledWith(longError)
    await act(() => host.querySelector<HTMLButtonElement>(historyError + ' .qn-note-close')!.click())
    expect(host.querySelector('.qn-turn-error')).toBeNull()
    await act(() => setTurn(thread))
    expect(stopButton('停止运行').disabled).toBe(false)
    await act(() => setTurn({ ...thread, activity: 'input' }))
    expect(progress()).toContain('等待输入…')
    expect(host.querySelector('.qn-turn-error')).toBeNull()
    await act(() => setTurn(thread))
    await act(() => stopButton('停止运行').click())
    expect(stopButton('正在中断').disabled).toBe(true)
    await act(() => rejectStop(new Error('连接超时')))
    const toasts = () => useToasts.getState().items.map((item) => item.message).join(' | ')
    expect(toasts()).toContain('未能中断本轮。连接超时')
    clearToasts()

    await act(() => stopButton('停止运行').click())
    await act(() => setTurn({ ...thread, status: 'error', activity: 'interrupted', activeTurnId: null, error: 'Turn interrupted' }))
    await act(() => rejectStop(new Error('迟到的中断请求错误')))
    expect(progress()).toBeUndefined()
    expect(host.textContent?.match(/本轮已中断/g)).toHaveLength(1)
    expect(host.textContent).not.toMatch(/Turn interrupted|本轮失败|未能中断本轮/)
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(toasts()).toBe('')
    expect(continueButton()?.textContent).toBe('继续')
    expect(continueButton()?.matches('.qn-user-action.qn-button-ghost')).toBe(true)
    await act(() => useApp.setState({ eventsConnected: false }))
    expect(host.querySelector('.qn-chat-header')?.textContent).toContain('等待重连')
    expect(continueButton()?.disabled).toBe(true)
    await act(() => continueButton()?.click())
    expect(send).not.toHaveBeenCalled()
    await act(() => useApp.setState({ eventsConnected: true, draftText: '未发送的草稿' }))
    expect(host.querySelector('.qn-chat-header')?.textContent).not.toContain('等待重连')

    const stopped = { startedAtMs: null, durationMs: null, outcome: 'interrupted' as const }
    await act(() => setTurn({ ...thread, status: 'error', activity: 'interrupted', activeTurnId: null,
      turns: [{ id: 'turn', ...stopped, itemIds: ['message', 'reply', 'command'] }],
    }))
    expect(continueButton()?.textContent).toBe('继续')
    expect(continueButton()?.matches('.qn-user-action.qn-button-ghost')).toBe(true)
    const row = continueButton()?.closest('.qn-user-actions')
    expect(row?.querySelector('[aria-label="复制消息"]')).not.toBeNull()
    const edit = row!.querySelector<HTMLButtonElement>('[aria-label="编辑消息"]')!
    await act(() => edit.click())
    const editor = host.querySelector<HTMLTextAreaElement>('dialog textarea')!
    expect(editor.value).toBe('开始')
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, '修改后开始')
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(() => useApp.setState({ selectedThreadId: 'other-thread' }))
    expect(host.querySelector('dialog textarea')).toBeNull()
    await act(() => useApp.setState({ selectedThreadId: thread.id }))
    expect(host.querySelector<HTMLTextAreaElement>('dialog textarea')?.value).toBe('修改后开始')
    expect(sendRevision).not.toHaveBeenCalled()
    await act(() => host.querySelector<HTMLButtonElement>('dialog button[type="submit"]')!.click())
    expect(sendRevision).toHaveBeenCalledExactlyOnceWith('message', '修改后开始', [], 'revert')
    expect(host.querySelector('dialog')).toBeNull()
    expect(host.querySelector('.qn-turn-interrupted button')).toBeNull()
    await act(() => useApp.setState({ queuedSends: {
      [JSON.stringify(['desktop', 'local', 'codex', thread.id])]: [{
        id: 'paused', text: '原先排队', attachments: [], annotations: [], delegate: false, overrides: {}, error: '上一轮未完成，队列已暂停',
      }],
    } }))
    expect(continueButton()?.disabled).toBe(false)
    await act(() => {
      continueButton()?.click()
      continueButton()?.click()
    })
    expect(send).toHaveBeenCalledExactlyOnceWith('继续', [], false, 'queue', { keepDraft: true, continuation: true })
    expect(continueButton()?.disabled).toBe(true)
    expect(host.querySelector('textarea')?.value).toBe('未发送的草稿')
    await act(() => useApp.setState({ queuedSends: {} }))

    await act(() => {
      useApp.setState({ sending: false })
      setTurn({ ...thread, status: 'error', activity: 'interrupted', activeTurnId: null,
        items: [...thread.items, { kind: 'user', id: 'resume', text: '继续', clientId: '00000000-5143-8000-8000-000000000000' }],
        turns: [{ id: 'turn', ...stopped, itemIds: ['message', 'reply', 'command'] }, { id: 'resumed', ...stopped, itemIds: ['resume'] }],
      })
    })
    expect(continueButton()?.closest('[data-chat-entry="message"]')).not.toBeNull()
    expect(host.querySelector('[data-chat-entry="resume"]')).toBeNull()

    // 接着停掉还没回复的一轮，它的消息没有留下：两次停止仍只提示一条。
    await act(() => {
      useApp.setState({ sending: false })
      setTurn({ ...thread, status: 'error', activity: 'interrupted', activeTurnId: null,
        turns: [{ id: 'turn', ...stopped, itemIds: ['message', 'reply', 'command'] }, { id: 'retry', ...stopped, itemIds: ['gone'] }],
      })
    })
    expect(host.textContent?.match(/本轮已中断/g)).toHaveLength(1)
    expect(continueButton()).toBeNull()
    await act(() => setTurn({ ...thread, status: 'error', activity: 'interrupted', activeTurnId: null,
      turns: [{ id: 'turn', ...stopped, itemIds: ['message', 'reply', 'command'] }, { id: 'retry', ...stopped, itemIds: [] }],
    }))
    expect(host.textContent?.match(/本轮已中断/g)).toHaveLength(1)
    expect(continueButton()).toBeNull()
    await act(() => useApp.setState({ draftText: '' }))
    expect(host.querySelector<HTMLButtonElement>('.qn-composer button[aria-label="继续"]')?.disabled).toBe(false)

    await act(() => setTurn({ ...thread, status: 'error', activity: 'failed', activeTurnId: null, error: '503: upstream down',
      items: [...thread.items, { kind: 'user', id: 'next', text: '开始下一轮' }],
      turns: [{ id: 'turn', outcome: 'interrupted', startedAtMs: null, durationMs: null, itemIds: ['message', 'reply', 'command'] }],
    }))
    expect(host.textContent?.match(/本轮已中断/g)).toHaveLength(1)
    expect(continueButton()).toBeNull()
    expect(host.textContent!.indexOf('本轮已中断')).toBeLessThan(host.textContent!.indexOf('开始下一轮'))
    const error = host.querySelector('[role="alert"]')?.textContent
    expect(error).toContain('模型服务暂时不可用（503）')
    expect(error).toContain('upstream down')

    const image = { type: 'image' as const, url: 'data:image/png;base64,cGljdHVyZQ==' }
    const first: ThreadView = {
      ...thread, id: 'claude-thread', status: 'error', activity: 'interrupted', activeTurnId: null,
      items: [{ kind: 'user', id: 'first', text: '拉取代码', inputExtras: [image] }],
      turns: [{ id: 'first-turn', ...stopped, itemIds: ['first'] }],
    }
    await act(() => useApp.setState({ selectedAgent: 'claude', selectedThreadId: first.id, draftText: '另一条草稿',
      sessions: { 'claude:local': { ...session, agent: 'claude', key: 'claude:local', state: { threads: { [first.id]: first } } } },
    }))
    const firstWithReply: ThreadView = { ...first,
      items: [...first.items, { kind: 'agent', id: 'reply', text: '已执行命令', streaming: false }],
      turns: [{ id: 'first-turn', ...stopped, itemIds: ['first', 'reply'] }],
    }
    const showFirst = (thread: ThreadView) => useApp.setState({ sessions: { 'claude:local': {
      ...useApp.getState().sessions['claude:local']!, state: { threads: { [first.id]: thread } },
    } } })
    await act(() => showFirst(firstWithReply))
    await act(() => continueButton()!.parentElement!.querySelector<HTMLButtonElement>('[aria-label="编辑消息"]')!.click())
    expect(host.querySelector('dialog')?.textContent).toContain('当前目标的 Claude SDK 无法回退')
    const blockedSubmit = host.querySelector<HTMLButtonElement>('dialog button[type="submit"]')!
    expect(blockedSubmit.disabled).toBe(true)
    sendRevision.mockClear()
    await act(() => blockedSubmit.click())
    expect(sendRevision).not.toHaveBeenCalled()
    await act(() => showFirst({ ...firstWithReply, claudeFirstTurnReset: true }))
    expect(host.querySelector('dialog')?.textContent).toContain('将在当前对话中从头开始')
    expect(host.querySelector<HTMLButtonElement>('dialog button[type="submit"]')?.disabled).toBe(false)
    await act(() => host.querySelector<HTMLButtonElement>('dialog button[type="submit"]')!.click())
    expect(sendRevision).toHaveBeenCalledExactlyOnceWith('first', '拉取代码', [image], 'restart')
    await act(() => showFirst(first))
    const firstEdit = continueButton()?.parentElement?.querySelector<HTMLButtonElement>('[aria-label="编辑消息"]')
    expect(firstEdit).toBeDefined()
    await act(() => firstEdit?.click())
    expect(host.querySelector<HTMLButtonElement>('dialog button[type="submit"]')?.disabled).toBe(false)
    expect(host.querySelector('dialog')?.textContent).toContain('仅当 Claude 未保存原消息时才能替换。无法替换时会保留修改，不会发送。')
    expect(host.querySelector<HTMLTextAreaElement>('dialog textarea')?.value).toBe('拉取代码')
    await act(() => host.querySelector<HTMLButtonElement>('dialog button[type="submit"]')!.click())
    expect(sendRevision).toHaveBeenLastCalledWith('first', '拉取代码', [image], 'replace')
    expect(host.querySelector<HTMLTextAreaElement>('.qn-composer textarea')?.value).toBe('另一条草稿')
    // Claude 没有输出就中断时，原消息可能没有保存，继续会连同图片重发。
    await act(() => useApp.setState({ sending: false }))
    await act(() => continueButton()?.click())
    expect(send).toHaveBeenLastCalledWith('拉取代码', [image], false, 'queue', { keepDraft: true, continuation: false })
  } finally {
    copyError.mockRestore()
    await act(() => root.unmount())
    host.remove()
    useApp.setState(initial)
    rpc.dispose()
    for (const { name, descriptor } of dialogMethods) {
      if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor)
      else Reflect.deleteProperty(HTMLDialogElement.prototype, name)
    }
    vi.unstubAllGlobals()
  }
})

it('会话切换常驻顶栏，出现子代理时也可从顶栏查看记录和实时结果', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const methods = {
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false },
  }
  const original = Object.entries(methods).map(([name, method]) => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name)
    Object.defineProperty(HTMLDialogElement.prototype, name, { value: method, configurable: true })
    return { name, descriptor }
  })
  const initial = useApp.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const transport = new MobileCodexTransport('local', async () => undefined)
  const rpc = new CodexRpc(transport)
  const historyTurn = (id: string, status: string, messages: string[]) => ({
    id, status, items: messages.map((text, index) => ({ id: `${id}-${index}`, type: 'agentMessage', text })),
  })
  const latest = historyTurn('check', 'inProgress', [
    '本地窗口中的较早条目', ...Array.from({ length: 39 }, (_, index) => `检查记录[${index}]`), '已开始检查',
  ])
  let attempt = 0
  let finishEarlier!: (value: object) => void
  const request = vi.fn(async (method: string, params: { cursor?: string | null }) => {
    if (method === 'thread/read') return { thread: {
      id: 'child', agentNickname: 'Review', agentRole: 'reviewer', model: 'test-model',
      status: { type: 'active' }, turns: [],
    } }
    if (method !== 'thread/turns/list') return { data: [], nextCursor: null }
    if (params.cursor === 'before-check') {
      if (++attempt === 1) throw new Error('测试网络错误')
      return { data: [historyTurn('earlier', 'completed', ['服务器中的更早记录'])], nextCursor: 'before-earlier' }
    }
    if (params.cursor === 'before-earlier') {
      return new Promise<object>((resolve) => { finishEarlier = resolve })
    }
    return { data: [latest], nextCursor: 'before-check' }
  })
  const spy = vi.spyOn(rpc, 'request').mockImplementation(request as typeof rpc.request)
  const historyReads = () => spy.mock.calls.filter(([method]) => method === 'thread/read')
  const historyPages = () => spy.mock.calls.filter(([method]) => method === 'thread/turns/list')

  const parent: ThreadView = {
    id: 'parent', status: 'running', activeTurnId: 'main', pendingApprovals: [],
    items: [
      { kind: 'subagent', id: 'build', title: '启动子代理', detail: '', status: '调用已返回',
        agents: [{ threadId: 'other', label: '/root/Build', status: '已完成', result: '' }] },
      { kind: 'subagent', id: 'spawn', title: '启动子代理', detail: '**检查模块边界**\n\n- 查看 `src/chat.ts`', status: '调用已返回',
        agents: [{ threadId: 'child', label: '', status: '运行中', result: '' }] },
      { kind: 'subagent', id: 'event', title: '与子代理交互', detail: '检查 `src/store.ts`', status: '已交互',
        agents: [{ threadId: 'child', label: '', status: '已交互', result: '## 检查结果\n\n- 未发现问题' }] },
    ],
  }
  const child: ThreadView = {
    id: 'child', status: 'running', activeTurnId: 'check', pendingApprovals: [], items: [],
    subagent: { parentThreadId: 'parent', name: 'Review', role: 'reviewer', model: 'test-model', task: '' },
  }
  const session: AgentSession = {
    key: 'codex:local', agent: 'codex', targetId: 'local', rpc, transport,
    opened: true, opening: false, openError: null, lastSeq: null,
    resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(), state: { threads: { parent, child } },
  }

  const dialog = () => host.querySelector('dialog[open]')
  const clickButton = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find((node) =>
      node.getAttribute('aria-label') === label || node.textContent?.trim().startsWith(label))
    expect(button, label).toBeDefined()
    await act(() => button?.click())
  }

  try {
    await act(() => {
      useApp.setState({
        selectedTargetId: 'local', selectedThreadId: 'parent', eventsConnected: true,
        sessions: { [session.key]: { ...session, state: { threads: { parent: { ...parent, items: [] } } } } },
      })
      root.render(<ChatPage />)
    })
    const switcher = host.querySelector('header button[aria-label="切换对话"]')
    expect(switcher).not.toBeNull()
    expect(switcher?.getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('header button[aria-label="子代理"]')).toBeNull()
    expect(host.querySelector('.qn-composer button[aria-label="切换对话"]')).toBeNull()
    await clickButton('切换对话')
    expect(dialog()?.getAttribute('data-placement')).toBe('full')
    expect(switcher?.getAttribute('aria-expanded')).toBe('true')
    await act(() => { expect(closeTopSheet()).toBe(true) })
    expect(dialog()).toBeNull()
    expect(switcher?.getAttribute('aria-expanded')).toBe('false')

    const stopped = applyNotification(session.state, {
      method: 'turn/completed', params: { threadId: 'parent', turn: {
        id: 'main', status: 'interrupted', items: [], itemsView: 'full', error: null,
        startedAt: null, completedAt: null, durationMs: null, rootTurnId: null,
      } },
    })
    await act(() => useApp.setState({ sessions: { [session.key]: { ...session, state: stopped } } }))
    expect(host.querySelector('header')?.textContent).toContain('等待中')
    expect(host.querySelector('.qn-body')?.textContent).toContain('本轮已中断')
    expect(host.querySelector('.qn-run-strip')?.textContent).toBe('子代理仍在处理…')
    await act(() => host.querySelector<HTMLButtonElement>('button.qn-run-strip')!.click())
    expect(dialog()?.textContent).toContain('2 个子代理')
    await act(() => { expect(closeTopSheet()).toBe(true) })
    const dockButton = '.qn-status-dock[data-state="open"] button[aria-label="子代理"]'
    expect(host.querySelector(`${dockButton} svg.lucide-bot`)).toBeTruthy()
    expect(host.querySelector('header button[aria-label="子代理"]')).toBeNull()
    expect(host.querySelector('header button[aria-label="返回"]')).toBeNull()
    expect(host.querySelector('.qn-body')?.textContent).not.toContain('启动子代理')
    expect(historyReads()).toHaveLength(0)
    await clickButton('子代理')
    expect(dialog()?.textContent).toContain('2 个子代理')
    expect(dialog()?.textContent).toContain('运行中')
    expect(historyReads()).toHaveLength(0)
    const icons = [...(dialog()?.querySelectorAll('[aria-label="子代理列表"] button') ?? [])]
      .map((row) => row.querySelector('svg')?.getAttribute('class'))
    expect(new Set(icons.filter(Boolean)).size).toBe(2)
    await clickButton('Review')
    expect(dialog()?.querySelector('[aria-label="子代理详情"] svg')?.getAttribute('class')).toBe(icons[1])
    expect(historyReads()).toEqual([['thread/read', { threadId: 'child', includeTurns: false }]])
    expect(historyPages()).toEqual([['thread/turns/list', {
      threadId: 'child', cursor: null, limit: 32, sortDirection: 'desc', itemsView: 'full',
    }]])
    expect(dialog()?.querySelector('strong')?.textContent).toBe('检查模块边界')
    expect(dialog()?.querySelector('ul li code')?.textContent).toBe('src/chat.ts')
    expect(dialog()?.querySelector('.qn-markdown h2')?.textContent).toBe('检查结果')
    expect(dialog()?.querySelector('details code')?.textContent).toBe('src/store.ts')
    expect(dialog()?.textContent).toContain('reviewer · test-model')
    expect(dialog()?.textContent).toContain('活动记录 · 2')
    expect(dialog()?.textContent).toContain('已开始检查')
    expect(dialog()?.textContent).not.toContain('本地窗口中的较早条目')

    await clickButton('查看更早记录')
    expect(dialog()?.textContent).toContain('本地窗口中的较早条目')
    expect(historyPages()).toHaveLength(1)
    await clickButton('查看更早记录')
    expect(dialog()?.textContent).toContain('测试网络错误')
    await clickButton('查看更早记录')
    expect(historyPages().at(-1)?.[1]).toMatchObject({ threadId: 'child', cursor: 'before-check' })
    expect(dialog()?.textContent).not.toContain('测试网络错误')
    expect(dialog()?.textContent).toContain('服务器中的更早记录')
    expect(dialog()?.textContent?.indexOf('服务器中的更早记录')).toBeLessThan(dialog()?.textContent?.indexOf('已开始检查') ?? -1)

    await clickButton('查看更早记录')
    expect(dialog()?.textContent).toContain('正在加载更早记录…')
    await clickButton('刷新记录')
    expect(historyPages().at(-1)?.[1]).toMatchObject({ threadId: 'child', cursor: null })
    await act(() => finishEarlier({ data: [historyTurn('stale', 'completed', ['刷新前的过期记录'])], nextCursor: null }))
    expect(dialog()?.textContent).not.toContain('刷新前的过期记录')
    expect(dialog()?.textContent).not.toContain('服务器中的更早记录')

    await act(() => useApp.setState({ sessions: { [session.key]: { ...session, state: { threads: {
      parent: stopped.threads.parent!,
      child: { ...child, status: 'idle', activity: 'completed',
        items: [{ id: 'live', kind: 'agent', text: '实时检查完成', streaming: false }] },
    } } } } }))
    expect(host.querySelector('.qn-run-strip')).toBeNull()
    expect(host.querySelector('header')?.textContent).toContain('已中断')
    expect(dialog()?.textContent).toContain('实时检查完成')
    expect(dialog()?.textContent).toContain('已开始检查')
    await clickButton('返回子代理列表')
    expect(dialog()?.textContent).toContain('已完成')
    await act(() => { expect(closeTopSheet()).toBe(true) })
    expect(dialog()).toBeNull()
    await act(() => useApp.setState(({ sessions }) => ({
      sessions: { [session.key]: { ...sessions[session.key]!, state: { threads: {
        ...sessions[session.key]!.state.threads, parent: { ...parent, status: 'idle', activeTurnId: null },
      } } } },
    })))
    expect(host.querySelector(dockButton)?.getAttribute('data-tone')).toBe('plain')
    await clickButton('子代理')
    await clickButton('Review')
    expect(dialog()?.textContent).toContain('实时检查完成')
    await act(() => useApp.setState({ selectedThreadId: 'other' }))
    expect(dialog()).toBeNull()
    expect(host.querySelector('.qn-status-dock')).toBeNull()
    expect(host.querySelector('header button[aria-label="切换对话"]')).toBe(switcher)
    await act(() => useApp.setState({ selectedThreadId: 'parent' }))
    expect(host.querySelector(dockButton)?.getAttribute('data-tone')).toBe('plain')
    await act(() => useApp.setState(({ sessions }) => {
      const current = sessions[session.key]!
      const late: ThreadView = {
        ...child, id: 'late-child', subagent: { ...child.subagent!, name: 'Late Review' },
      }
      return { sessions: { [session.key]: { ...current, state: { threads: {
        ...current.state.threads, [late.id]: late,
      } } } } }
    }))
    expect(host.querySelector('.qn-run-strip')?.textContent).toContain('子代理仍在处理…')
    expect(host.querySelector(dockButton)?.getAttribute('data-tone')).toBe('accent')
  } finally {
    await act(() => root.unmount())
    useApp.setState(initial)
    rpc.dispose()
    for (const { name, descriptor } of original) {
      if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor)
      else Reflect.deleteProperty(HTMLDialogElement.prototype, name)
    }
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('%s 可以从对话菜单或已结束轮次创建分支，进行中的回复不提供', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const transport = new MobileCodexTransport('local', async () => undefined)
  const rpc = new CodexRpc(transport)
  const forkConversation = vi.fn().mockResolvedValue(true)
  const thread: ThreadView = {
    id: 'forkable', status: 'running', activeTurnId: 'live', pendingApprovals: [],
    turns: [
      { id: 'done', outcome: 'completed', startedAtMs: null, durationMs: null, itemIds: ['ask', 'answer'] },
      { id: 'live', startedAtMs: null, durationMs: null, itemIds: ['ask-live', 'answer-live'] },
    ],
    items: [
      { kind: 'user', id: 'ask', text: '第一问' },
      { kind: 'agent', id: 'answer', text: '第一答', streaming: false },
      { kind: 'user', id: 'ask-live', text: '第二问' },
      { kind: 'agent', id: 'answer-live', text: '第二答', streaming: false },
    ],
  }
  const session: AgentSession = {
    key: `${agent}:local`, agent, targetId: 'local', rpc, transport,
    opened: true, opening: false, openError: null, lastSeq: null,
    resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(), state: { threads: { forkable: thread } },
  }
  const buttons = () => [...document.querySelectorAll('button')]
  const forkButton = () => buttons().find((button) => button.textContent === '新建对话继续')
  // jsdom 没有实现原生弹窗方法。
  const dialogMethods = Object.entries({
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false },
  }).map(([name, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name)
    Object.defineProperty(HTMLDialogElement.prototype, name, { value, configurable: true })
    return { name, descriptor }
  })
  try {
    await act(() => {
      useApp.setState({ selectedTargetId: 'local', selectedAgent: agent, selectedThreadId: thread.id, eventsConnected: true,
        agentSettings: parseMobileAgents({ agents: { local: { claude: { enabled: true, terminalView: 'sdk' } } } }),
        sessions: { [session.key]: session }, forkConversation })
      root.render(<ChatPage />)
    })
    const triggers = () => buttons().filter((button) => button.getAttribute('aria-label') === '消息操作')
    expect(triggers()).toHaveLength(2)
    await act(() => triggers()[1]!.click())
    expect(forkButton()).toBeUndefined()
    await act(() => { closeTopSheet() })
    await act(() => triggers()[0]!.click())
    await act(async () => forkButton()!.click())
    expect(forkConversation).toHaveBeenCalledExactlyOnceWith('done')
    await act(() => buttons().find((button) => button.getAttribute('aria-label') === '对话操作')!.click())
    await act(() => buttons().find((button) => button.textContent === '创建分支对话')!.click())
    expect(forkConversation).toHaveBeenCalledTimes(2)
    expect(forkConversation).toHaveBeenLastCalledWith(agent === 'codex' ? undefined : 'done')
    // 快捷按钮和消息菜单都走同一套引用和评论流程。
    await act(() => useApp.setState({ page: 'chat', activeId: 'reply-desktop',
      connections: [{ id: 'reply-desktop', name: '电脑', desktopName: '电脑', host: 'local', port: 38500, createdAt: 0, fp: 'fp' }] }))
    await act(() => buttons().find((button) => button.getAttribute('aria-label') === '引用')!.click())
    await act(() => buttons().find((button) => button.textContent === '引用')!.click())
    expect(host.querySelector('.qn-quote-draft-text')?.textContent).toBe('第一答')
    expect(host.querySelector('input[aria-label="引用评论"]')).not.toBeNull()
    await act(() => buttons().find((button) => button.getAttribute('aria-label') === '取消引用')!.click())
    await act(() => triggers()[1]!.click())
    expect(buttons().some((button) => button.textContent === '回复')).toBe(false)
    await act(() => buttons().find((button) => button.textContent === '引用')!.click())
    await act(() => buttons().find((button) => button.textContent === '引用')!.click())
    expect(host.querySelector('.qn-quote-draft-text')?.textContent).toBe('第二答')
  } finally {
    await act(() => root.unmount())
    host.remove()
    clearToasts()
    useApp.setState(initial)
    rpc.dispose()
    vi.unstubAllGlobals()
    for (const { name, descriptor } of dialogMethods) {
      if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor)
      else Reflect.deleteProperty(HTMLDialogElement.prototype, name)
    }
  }
})
