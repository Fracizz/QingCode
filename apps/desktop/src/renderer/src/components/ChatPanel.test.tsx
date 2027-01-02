// @vitest-environment jsdom
import { act, Profiler } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { appendImageNote, applyBackgroundTaskList, applyNotification, applyServerRequest, CodexRpc, emptyState, parseAsyncQuestionReply, parseAsyncQuestions, pendingSteerItem, type ItemView, type ServerNotification, type Thread, type ThreadView, type UserInput } from '@qn/codex-client'
import { useComposerShortcuts } from '../features/composer/shortcuts'
import { getAccessSelection, rememberAccessMode } from '../features/access/accessModel'
import { useGit } from '../features/git'
import { useSettings } from '../features/settings/settingsStore'
import { subscribeOpen } from '../features/workspace/openers'
import * as attachmentIo from '../lib/attachmentIo'
import * as backend from '../lib/backend'
import { sessionKey } from '../lib/agents'
import * as clipboard from '../lib/clipboard'
import { BackendCodexTransport } from '../lib/codexTransport'
import { browserPreviewScope } from '../store/browserPreview'
import { currentChatKey, pendingSendKey, useCodex } from '../store/codex'
import { threadListKey } from '../store/codexState'
import { useDock } from '../store/dock'
import { skillsKey, useSkills } from '../store/skills'
import { useMainDrafts } from '../store/draftMarks'
import { useTargets } from '../store/targets'
import { useUi } from '../store/ui'
import { ChatPanel } from './ChatPanel'
import { TooltipProvider, tooltipDelay } from './primitives'
import { RenderBoundary } from './RenderBoundary'
import { SideChat } from './SideChat'
import { MainHeader } from './shell/MainHeader'
import { LOCAL_TARGET, type SshTarget } from '../../../shared/backendApi'
import type { BrowserPreviewApi, BrowserPreviewEvent } from '../../../shared/browserPreview'

// Unsent drafts survive a remount, so a test must not inherit the previous one's.
afterEach(() => localStorage.removeItem('qn-chat-drafts'))

it('主聊底栏跟随 Claude、Codex 和 pi 各自的 Git 工作树', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  })
  const codex = useCodex.getState()
  const targets = useTargets.getState()
  const git = useGit.getState()
  const targetId = 'local'
  const cwd = '/base-project'
  const agents = ['claude', 'codex', 'pi'] as const
  const threads = agents.map((agent) => ({
    agent, id: 'session', title: agent, preview: '', cwd: `/worktrees/${agent}/src`, updatedAt: 0,
  }))
  const call = vi.spyOn(backend, 'call').mockImplementation(async (_method, params) => {
    if (params && 'method' in params && params.method === 'git.branchStatus') {
      const thread = threads.find((item) => item.cwd === (params.params as { cwd: string }).cwd)
      if (thread) return { root: `/worktrees/${thread.agent}`, branch: `feature/${thread.agent}`, ahead: 0, behind: 0 }
    }
    throw new backend.BackendCallError('not_repo', '不是 Git 仓库')
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    useCodex.setState({ currentTargetId: targetId, currentCwd: cwd, currentThreadId: 'session', currentAgent: 'claude',
      threadLists: { [threadListKey({ targetId, cwd })]: { targetId, cwd, threads, loading: false, error: null } } })
    useTargets.setState({ targets: [LOCAL_TARGET], states: { local: { id: targetId, state: 'ready' } } })
    await act(() => root.render(<TooltipProvider><ChatPanel onConnect={() => {}} onAddTarget={() => {}} /></TooltipProvider>))
    for (const thread of threads) {
      await act(() => useCodex.setState({ currentAgent: thread.agent }))
      expect(call).toHaveBeenCalledWith('server.req', { targetId, method: 'git.branchStatus', params: { cwd: thread.cwd } })
      const directory = host.querySelector('[data-qn-tip^="Git 工作区"]')
      expect(directory?.getAttribute('data-qn-tip')).toBe(`Git 工作区\n/worktrees/${thread.agent}`)
      expect(directory?.parentElement?.textContent).toContain(`feature/${thread.agent}`)
    }
    await act(() => useCodex.setState({ currentThreadId: 'ordinary-directory' }))
    expect(host.querySelector('[data-qn-tip^="Git 工作区"]')).toBeNull()
    expect(host.querySelector('[data-qn-tip="/base-project"]')).not.toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    call.mockRestore()
    useCodex.setState(codex, true)
    useTargets.setState(targets, true)
    useGit.setState(git, true)
    vi.unstubAllGlobals()
  }
})

it('网页批注在当前主对话草稿中管理截图，由用户发送', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let pagePane: Element | null = null
  let syncPageBounds: (() => void) | undefined
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly sync: () => void) {}
    observe(element: Element) { if (element === pagePane) syncPageBounds = this.sync }
    unobserve() {}
    disconnect() {}
  })
  vi.stubGlobal('innerWidth', 1500)
  const originalChat = useCodex.getState()
  const originalTargets = useTargets.getState()
  const originalDock = useDock.getState()
  const originalUi = useUi.getState()
  const savedDock = localStorage.getItem('qn-dock')
  const send = vi.fn<typeof originalChat.send>().mockResolvedValue(true)
  const dataUrl = 'data:image/png;base64,cG5n'
  const readImage = vi.spyOn(attachmentIo, 'readImage').mockResolvedValue({ dataUrl, size: 3 })
  let notify!: (event: BrowserPreviewEvent) => void
  const open = vi.fn<BrowserPreviewApi['open']>().mockResolvedValue(true)
  const browserPreview: BrowserPreviewApi = {
    open, openDocument: vi.fn(async () => true), setBounds: vi.fn(async () => {}), goBack: vi.fn(async () => {}), goForward: vi.fn(async () => {}), reload: vi.fn(async () => {}),
    zoom: vi.fn(async () => {}), setSelecting: vi.fn(async () => true), setMarkers: vi.fn(async () => {}), close: vi.fn(async () => {}),
    onEvent: (listener) => { notify = listener; return () => {} },
  }
  vi.stubGlobal('qn', { browserPreview, requestPort: vi.fn() })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const button = (label: string) => [...host.querySelectorAll('button')].find((item) =>
    item.getAttribute('aria-label') === label || item.textContent?.trim() === label)!
  try {
    useCodex.setState({ currentTargetId: 'local', currentAgent: 'codex', currentCwd: '/site', currentThreadId: 'web', send })
    useTargets.setState({ targets: [LOCAL_TARGET], states: { local: { id: 'local', state: 'ready' } } })
    useDock.setState({ previewWidth: null })
    useUi.setState({ sidebarWidth: 300, sidebarCollapsed: false })
    await act(async () => {
      root.render(<TooltipProvider><ChatPanel onConnect={() => {}} onAddTarget={() => {}}
        preview={{ id: 1, scope: browserPreviewScope('local', '/site'), targetId: 'local', initialUrl: 'http://127.0.0.1:5173/' }} /></TooltipProvider>)
      await import('../features/browserPreview')
    })
    expect(open).toHaveBeenCalledOnce()
    const handle = host.querySelector('[role="separator"][aria-label="调整浏览器宽度"]')!
    const preview = handle.parentElement!
    pagePane = preview.querySelector('section[aria-label="浏览器"] div[aria-busy]')!
    vi.spyOn(pagePane, 'getBoundingClientRect').mockImplementation(() => {
      const width = parseFloat(preview.style.width)
      return new DOMRect(window.innerWidth - width, 90, width, 400)
    })
    const owner = open.mock.calls[0]![0]
    await act(() => notify({ owner, type: 'loading', loading: false, canGoBack: false, canGoForward: false }))
    expect(browserPreview.setBounds).toHaveBeenLastCalledWith(owner, { x: 900, y: 90, width: 600, height: 400 })
    expect(preview.style.width).toBe('600px')
    expect(handle.getAttribute('aria-valuemax')).toBe('900')
    const resize = (key: string) => act(() => handle.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })))
    Object.assign(handle, { setPointerCapture: vi.fn(), hasPointerCapture: () => false })
    const pointer = (type: string, clientX: number) => act(() => handle.dispatchEvent(new PointerEvent(type, {
      clientX, pointerId: 1, button: 0, bubbles: true,
    })))
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
    const frame = () => act(() => {
      vi.advanceTimersToNextFrame()
      syncPageBounds?.()
    })
    await pointer('pointerdown', 900)
    expect(browserPreview.setBounds).toHaveBeenLastCalledWith(owner, { x: 900, y: 90, width: 600, height: 400 })
    await pointer('pointermove', 850)
    await pointer('pointermove', 800)
    expect(preview.style.width).toBe('600px')
    await frame()
    expect(preview.style.width).toBe('700px')
    expect(handle.getAttribute('aria-valuenow')).toBe('700')
    expect(browserPreview.setBounds).toHaveBeenLastCalledWith(owner, { x: 800, y: 90, width: 700, height: 400 })
    await pointer('pointermove', 100)
    await frame()
    expect(browserPreview.setBounds).toHaveBeenLastCalledWith(owner, { x: 600, y: 90, width: 900, height: 400 })
    expect(useDock.getState().previewWidth).toBeNull()
    expect(localStorage.getItem('qn-dock')).toBe(savedDock)
    await pointer('pointermove', 750)
    await pointer('pointerup', 100)
    await frame()
    expect(preview.style.width).toBe('900px')
    expect(JSON.parse(localStorage.getItem('qn-dock')!).previewWidth).toBe(900)
    await pointer('pointerdown', 600)
    await pointer('pointermove', 800)
    await pointer('lostpointercapture', 0)
    expect(useDock.getState().previewWidth).toBe(700)
    await pointer('pointerdown', 800)
    await pointer('pointermove', 750)
    await pointer('pointerup', 600)
    await frame()
    expect(preview.style.width).toBe('900px')
    expect(document.body.classList.contains('qn-resizing')).toBe(false)
    vi.useRealTimers()
    await act(() => {
      window.innerWidth = 900
      window.dispatchEvent(new Event('resize'))
    })
    expect(preview.style.width).toBe('450px')
    await act(() => useUi.setState({ sidebarCollapsed: true }))
    expect(preview.style.width).toBe('675px')
    expect(useDock.getState().previewWidth).toBe(900)
    await resize('Enter')
    expect(preview.style.width).toBe('450px')
    expect(useDock.getState().previewWidth).toBeNull()
    const selection = {
      url: 'http://127.0.0.1:5173/', selector: '#save', text: '保存', tag: 'button',
      width: 72, height: 24, styles: {}, screenshot: dataUrl,
    }
    const addNote = async (commentText: string) => {
      await act(() => button('标注元素').click())
      await act(() => notify({ owner, type: 'selection', selection }))
      await act(() => {
        const comment = host.querySelector<HTMLTextAreaElement>('[aria-label="第 1 处修改意见"]')!
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(comment, commentText)
        comment.dispatchEvent(new InputEvent('input', { bubbles: true }))
      })
      await act(() => button('添加到对话草稿').click())
    }
    const removeNote = async () => {
      await act(() => host.querySelector<HTMLButtonElement>('main [aria-label^="移除引用"]')!.click())
    }
    const composer = () => host.querySelector<HTMLTextAreaElement>('main .qn-composer-editor textarea')!
    const imagePreview = (name: string) => host.querySelector(`[aria-label="预览 ${name}"]`)
    let finishReading!: (image: { dataUrl: string; size: number }) => void
    readImage.mockImplementationOnce(() => new Promise((resolve) => { finishReading = resolve }))
    await addNote('截图还在读取')
    expect(composer().value).toContain('[element.png]')
    await removeNote()
    expect(composer().value).toBe('')
    await act(() => finishReading({ dataUrl, size: 3 }))
    expect(imagePreview('element.png')).toBeNull()

    await act(() => {
      const paste = new Event('paste', { bubbles: true, cancelable: true })
      const file = new File(['png'], 'element.png', { type: 'image/png' })
      Object.defineProperty(paste, 'clipboardData', { value: { files: [file], types: ['Files'], getData: () => '' } })
      composer().dispatchEvent(paste)
    })
    await addNote('移除这处批注和截图')
    expect(imagePreview('element-2.png')).toBeTruthy()
    await removeNote()
    expect(composer().value).toBe('[element.png]')
    expect(imagePreview('element.png')).toBeTruthy()
    expect(imagePreview('element-2.png')).toBeNull()

    await addNote('放大保存按钮')
    expect(host.querySelector('main [aria-label="引用上下文"]')?.textContent).toContain('放大保存按钮')
    expect(imagePreview('element-2.png')).toBeTruthy()
    expect(send).not.toHaveBeenCalled()
    await act(() => composer().dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', bubbles: true, cancelable: true,
    })))
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('放大保存按钮'), expect.objectContaining({
      input: expect.arrayContaining([expect.objectContaining({ type: 'text', text: expect.stringContaining('#save') }), { type: 'image', url: dataUrl }]),
    }))
  } finally {
    vi.useRealTimers()
    await act(() => root.unmount())
    host.remove()
    readImage.mockRestore()
    useCodex.setState(originalChat, true)
    useTargets.setState(originalTargets, true)
    useDock.setState(originalDock, true)
    useUi.setState(originalUi, true)
    if (savedDock === null) localStorage.removeItem('qn-dock')
    else localStorage.setItem('qn-dock', savedDock)
    vi.unstubAllGlobals()
  }
})

it.each(['主聊', '侧聊'])('%s 隐藏 pi 缺失提示，其他启动错误可关闭且不改变连接状态', async (panel) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useCodex.getState()
  const targets = useTargets.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const targetId = 'local'
  const agent = 'pi'
  const key = sessionKey(targetId, agent)
  const transport = new BackendCodexTransport(targetId, agent, { send: vi.fn(), onRecv: () => () => {} })
  const rpc = new CodexRpc(transport)
  const ensureOpen = vi.fn().mockResolvedValue(false)
  const showError = (openError: string | null) => useCodex.setState({ sessions: { [key]: {
    key, agent, targetId, transport, rpc, opened: false, openedConfig: null, opening: false, openError,
    openFailure: null, agentVersion: null, lastSeq: null, state: emptyState(), threadsAwaitingResume: new Set(),
  } } })
  try {
    await act(() => {
      useTargets.setState({ targets: [LOCAL_TARGET], states: { local: { id: targetId, state: 'ready' } } })
      useCodex.setState({ currentTargetId: targetId, currentAgent: agent, currentThreadId: 'parent', currentCwd: '/work',
        ensureOpen, refreshThreads: vi.fn(), sideChats: {} })
      if (panel === '侧聊') useCodex.getState().openSideChat()
      showError('未找到 pi；请先由用户本人在目标机安装并登录 pi')
      root.render(<TooltipProvider>{panel === '侧聊' ? <SideChat /> : <ChatPanel onConnect={vi.fn()} onAddTarget={vi.fn()} />}</TooltipProvider>)
    })
    expect(host.textContent).not.toContain('未找到 pi')
    expect(host.querySelector('[aria-label="重试"]')).toBeNull()
    await act(() => showError('pi not found (/custom/pi). Install and sign in to pi on the target yourself'))
    expect(host.textContent).not.toContain('pi not found')
    const error = 'piPath 数组不是合法 JSON'
    await act(() => showError(error))
    const alert = () => host.querySelector('[role="alert"]')
    expect(alert()?.textContent).toBe(error)
    ensureOpen.mockClear()
    await act(() => alert()!.parentElement!.querySelector<HTMLButtonElement>('[aria-label="关闭提示"]')!.click())
    expect(alert()).toBeNull()
    expect(useCodex.getState().sessions[key]?.openError).toBe(error)
    expect(ensureOpen).not.toHaveBeenCalled()
    await act(() => showError(error))
    expect(alert()).toBeNull()
    await act(() => showError(null))
    await act(() => showError(error))
    expect(alert()?.textContent).toBe(error)
    if (panel === '主聊') {
      await act(() => host.querySelector<HTMLButtonElement>('[aria-label="重试"]')!.click())
      expect(ensureOpen).toHaveBeenCalledWith(targetId, agent)
    }
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    transport.dispose()
    useCodex.setState(initial, true)
    useTargets.setState(targets, true)
    vi.unstubAllGlobals()
  }
})

it('主聊按主机名称显示连接进度和失败原因，重新连接按钮操作原主机', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  })
  const originalChat = useCodex.getState()
  const originalTargets = useTargets.getState()
  const target: SshTarget = { kind: 'ssh', id: 'legacy-remote', name: '开发主机', host: 'dev', port: 22,
    username: 'user', auth: { kind: 'agent' } }
  const onConnect = vi.fn()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => {
      useTargets.setState({ targets: [target], selectedId: target.id,
        states: { [target.id]: { id: target.id, state: 'deploying' } } })
      useCodex.setState({ currentTargetId: target.id, currentThreadId: null, currentCwd: null })
      root.render(<TooltipProvider><ChatPanel onConnect={onConnect} onAddTarget={vi.fn()} /></TooltipProvider>)
    })
    expect(host.querySelector('[role="status"]')?.textContent).toBe('正在准备「开发主机」上的服务…')
    expect(host.querySelector('[role="alert"]')).toBeNull()

    await act(() => useTargets.setState({ states: { [target.id]: { id: target.id, state: 'error', detail: 'SSH 握手超时' } } }))
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('无法连接到「开发主机」\nSSH 握手超时')
    expect(host.textContent).not.toContain(target.id)
    const reconnect = [...host.querySelectorAll('button')].find((button) => button.textContent === '重新连接')
    expect(reconnect).toBeDefined()
    await act(() => reconnect?.click())
    expect(onConnect).toHaveBeenCalledWith(target.id)
  } finally {
    await act(() => root.unmount())
    useCodex.setState(originalChat)
    useTargets.setState(originalTargets)
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('主聊宽屏卡片打开本轮证据和待处理项，窄屏或关闭时子代理回到顶栏', async () => {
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
  const geometry = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
  const initial = useCodex.getState()
  const settings = useSettings.getState().settings
  const ui = useUi.getState()
  const targetId = LOCAL_TARGET.id
  const threadId = 'delivery-thread'
  const agent = 'codex'
  const key = sessionKey(targetId, agent)
  const transport = new BackendCodexTransport(targetId, agent, { send: vi.fn().mockResolvedValue(undefined), onRecv: () => () => {} })
  const rpc = new CodexRpc(transport)
  const open = vi.fn()
  const unsubscribe = subscribeOpen(open)
  const items: ItemView[] = [
    { id: 'file', kind: 'fileChange', status: 'completed', changes: [{ path: 'src/chat.ts', kind: 'update', diff: '@@ -1 +1 @@\n-old\n+new' }] },
    { id: 'check', kind: 'command', command: 'pnpm check', output: '验证命令输出', status: 'completed', exitCode: 0 },
    { id: 'question', kind: 'agent', text: '', streaming: false, asyncQuestions: parseAsyncQuestions('question', [{ title: '是否实测？' }]) },
  ]
  const view: ThreadView = {
    id: threadId, status: 'running', activeTurnId: 'turn', items,
    turns: [{ id: 'turn', startedAtMs: null, durationMs: null, itemIds: items.map(({ id }) => id) }],
    pendingApprovals: [{ requestId: 3, threadId, kind: 'command', title: '确认运行构建', detail: '', method: 'item/commandExecution/requestApproval', raw: null }],
  }
  const child: ThreadView = {
    id: 'child', status: 'running', activeTurnId: 'child-turn', items: [], pendingApprovals: [],
    subagent: { parentThreadId: threadId, name: '验收助手', role: '', model: '', task: '检查构建' },
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const card = () => host.querySelector('aside[aria-label="对话概览"]')
  const cardButton = (label: string) => [...(card()?.querySelectorAll('button') ?? [])].find((button) => button.textContent?.includes(label))!
  const setEnabled = (value: boolean) => useSettings.setState({ settings: { ...settings, general: { ...settings.general, showTurnDelivery: value } } })

  try {
    await act(() => {
      setEnabled(true)
      useUi.setState({ chatWidth: 'default' })
      useCodex.setState({
        currentTargetId: targetId, currentAgent: agent, currentThreadId: threadId, currentCwd: '/repo',
        sessions: { [key]: {
          key, targetId, agent, rpc, transport, state: { threads: { [threadId]: view, child } }, threadsAwaitingResume: new Set(),
          opened: true, openedConfig: null, opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
        } },
      })
      root.render(<TooltipProvider><ChatPanel onConnect={() => {}} onAddTarget={() => {}} /></TooltipProvider>)
    })
    expect(card()?.textContent).toContain('文件改动 · 1')
    expect(cardButton('pnpm check').textContent).toContain('通过')
    expect(host.querySelectorAll('button[aria-label="子代理"]')).toHaveLength(1)
    expect(card()?.querySelector('button[aria-label="子代理"]')?.textContent).toContain('1 个活动中')
    await act(() => cardButton('1 个子代理').click())
    expect(document.body.querySelector('[aria-label="子代理列表"]')?.textContent).toContain('验收助手')
    await act(() => document.body.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="关闭"]')?.click())
    await vi.waitFor(() => expect(document.activeElement).toBe(cardButton('1 个子代理')))
    await act(() => cardButton('确认运行构建').click())
    expect(document.activeElement).toBe(host.querySelector('[data-chat-attention="approval:3"]'))
    await act(() => cardButton('是否实测？').click())
    expect(document.activeElement).toBe(host.querySelector('[data-chat-entry="question"]'))
    await act(() => cardButton('chat.ts').click())
    expect(open).toHaveBeenCalledExactlyOnceWith({
      kind: 'review', targetId, cwd: '/repo', chat: JSON.stringify([targetId, 'codex', threadId]), path: '/repo/src/chat.ts',
      files: [{ path: '/repo/src/chat.ts', kind: 'update', diff: '@@ -1 +1 @@\n-old\n+new', numbered: true }],
    })
    await act(() => cardButton('pnpm check').click())
    expect(document.body.querySelector('[aria-label="命令输出"]')?.textContent).toContain('验证命令输出')

    await act(() => document.body.querySelector<HTMLElement>('[aria-label="命令输出"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    const toggle = () => card()!.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    expect(toggle().getAttribute('aria-label')).toBe('收起')
    await act(() => toggle().click())
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(card()?.textContent).toBe('1 个文件改动2 项待处理')
    await act(() => toggle().click())
    expect(card()?.textContent).toContain('文件改动 · 1')
    await act(() => cardButton('pnpm check').click())

    const area = card()?.parentElement
    await act(() => {
      width = 1191
      if (area) observers.get(area)?.()
    })
    expect(card()).toBeNull()
    expect(document.body.querySelector('[aria-label="命令输出"]')).toBeNull()
    expect(host.querySelector('button[aria-label="子代理"]')).toBeTruthy()
    await act(() => {
      width = 1600
      if (area) observers.get(area)?.()
    })
    expect(card()).toBeTruthy()
    await act(() => useUi.setState({ chatWidth: 'full' }))
    expect(card()).toBeNull()
    expect(host.querySelector('button[aria-label="子代理"]')).toBeTruthy()
    await act(() => useUi.setState({ chatWidth: 'default' }))
    expect(card()).toBeTruthy()
    await act(() => setEnabled(false))
    expect(card()).toBeNull()
    expect(host.querySelector('button[aria-label="子代理"]')).toBeTruthy()
  } finally {
    await act(() => root.unmount())
    host.remove()
    unsubscribe()
    rpc.dispose()
    transport.dispose()
    useCodex.setState(initial)
    useSettings.setState({ settings })
    useUi.setState(ui)
    geometry.mockRestore()
    height.mockRestore()
    vi.unstubAllGlobals()
  }
})

it.each(['claude', 'codex'] as const)('%s 后台任务详情跨布局保留，确认后才停止，结束后保留结果', async (agent) => {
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
  const geometry = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
  const initial = useCodex.getState()
  const settings = useSettings.getState().settings
  const ui = useUi.getState()
  const chat = { targetId: LOCAL_TARGET.id, agent, threadId: 'background-delivery' } as const
  const { targetId, threadId } = chat
  const key = sessionKey(targetId, agent)
  const refreshBackgroundTasks = vi.fn<typeof initial.refreshBackgroundTasks>().mockResolvedValue(undefined)
  let finishStop!: (stopped: boolean) => void
  const stopBackgroundTask = vi.fn<typeof initial.stopBackgroundTask>(() => new Promise((resolve) => { finishStop = resolve }))
  const transport = new BackendCodexTransport(targetId, agent, { send: vi.fn().mockResolvedValue(undefined), onRecv: () => () => {} })
  const rpc = new CodexRpc(transport)
  const view: ThreadView = {
    id: threadId, status: 'idle', activeTurnId: null, pendingApprovals: [],
    items: [{ kind: 'command', id: 'command', command: '运行验证', output: '进程原始输出', status: 'inProgress' }],
    backgroundTasks: [{ id: 'task', ...(agent === 'codex' ? { itemId: 'command' } : { runId: 'run' }),
      type: 'local_bash', description: '运行验证', progress: { summary: '正在检查' } }],
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const card = () => host.querySelector('aside[aria-label="对话概览"]')
  const tasks = () => host.querySelectorAll('section[aria-label="后台任务"]')
  const detail = () => document.body.querySelector('[role="dialog"][aria-label="后台任务详情"]')
  const detailButton = (label: string) => [...detail()!.querySelectorAll('button')].find((button) => button.textContent === label)!
  const setEnabled = (value: boolean) => useSettings.setState({ settings: { ...settings, general: { ...settings.general, showTurnDelivery: value } } })
  try {
    await act(() => {
      setEnabled(true)
      useUi.setState({ chatWidth: 'default' })
      useCodex.setState({
        currentTargetId: targetId, currentAgent: agent, currentThreadId: threadId, currentCwd: '/repo',
        refreshBackgroundTasks, stopBackgroundTask,
        sessions: { [key]: {
          key, targetId, agent, rpc, transport, state: { threads: { [threadId]: view } }, threadsAwaitingResume: new Set(),
          opened: true, openedConfig: agent === 'codex' ? { directory: undefined, accessModes: true, backgroundTasks: true } : null,
          opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
        } },
      })
      root.render(<TooltipProvider><ChatPanel onConnect={() => {}} onAddTarget={() => {}} /></TooltipProvider>)
    })
    expect(tasks()).toHaveLength(1)
    expect(card()?.contains(tasks()[0]!)).toBe(true)
    expect(tasks()[0]?.textContent?.includes('停止当前轮次不会结束后台任务。')).toBe(agent === 'claude')
    expect(tasks()[0]?.querySelector('[data-qn-tip="运行验证"]')).toBeTruthy()
    const area = card()!.parentElement!
    const resize = (next: number) => act(() => {
      width = next
      observers.get(area)?.()
    })

    expect(detail()).toBeNull()
    expect(host.textContent).not.toContain('后台任务仍在运行')
    expect(host.textContent).not.toContain('查看任务')
    await act(() => useUi.setState({ turnDeliveryCollapsed: true }))
    expect(card()?.querySelector('[aria-label="后台任务（1）"]')).toBeTruthy()
    await act(() => card()!.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click())
    await act(() => card()!.querySelector<HTMLButtonElement>('[aria-label="查看任务 运行验证"]')!.click())
    expect(detail()?.textContent).toContain('正在检查')
    expect(detail()?.textContent?.includes('进程原始输出')).toBe(agent === 'codex')
    await act(() => detailButton('停止任务').click())
    expect(stopBackgroundTask).not.toHaveBeenCalled()
    await act(() => detailButton('取消').click())
    await act(() => detailButton('停止任务').click())
    await act(() => detailButton('确认停止').click())
    expect(stopBackgroundTask).toHaveBeenCalledExactlyOnceWith(chat, 'task')
    expect(detailButton('正在停止…').disabled).toBe(true)
    await resize(1191)
    expect(card()).toBeNull()
    expect(tasks()).toHaveLength(1)
    expect(tasks()[0]?.parentElement).toBe(area)
    expect(detailButton('正在停止…').disabled).toBe(true)
    await resize(1600)
    expect(card()?.contains(tasks()[0]!)).toBe(true)
    await act(() => setEnabled(false))
    expect(card()).toBeNull()
    expect(tasks()).toHaveLength(1)
    expect(tasks()[0]?.parentElement).toBe(area)
    await act(() => finishStop(true))
    expect(detailButton('停止任务').disabled).toBe(false)
    expect(refreshBackgroundTasks).toHaveBeenCalledExactlyOnceWith(chat)

    await act(() => setEnabled(true))
    expect(card()?.contains(tasks()[0]!)).toBe(true)
    await act(() => {
      const session = useCodex.getState().sessions[key]!
      const state = applyBackgroundTaskList(session.state, threadId, [], view.backgroundTasks)
      useCodex.setState({ sessions: { [key]: { ...session, state } } })
    })
    expect(detail()?.textContent).toContain('已结束')
    expect(detail()?.textContent).toContain('正在检查')
    expect(detailButton('停止任务')).toBeUndefined()
    await act(() => detail()?.querySelector<HTMLButtonElement>('[aria-label="关闭"]')?.click())
    expect(tasks()).toHaveLength(0)
    expect(card()).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    transport.dispose()
    useCodex.setState(initial)
    useSettings.setState({ settings })
    useUi.setState(ui)
    geometry.mockRestore()
    height.mockRestore()
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'pi'] as const)('%s 从输入框打开对话用量，压缩时关闭浮层', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useCodex.getState()
  const targetId = 'local'
  const threadId = 'context-thread'
  const key = sessionKey(targetId, agent)
  const transport = new BackendCodexTransport(targetId, agent, { send: vi.fn().mockResolvedValue(undefined), onRecv: () => () => {} })
  const rpc = new CodexRpc(transport)
  const compactConversation = vi.fn().mockResolvedValue(undefined)
  const view: ThreadView = {
    id: threadId, status: 'running', activeTurnId: 'turn', items: [], pendingApprovals: [],
    tokenUsage: { last: { inputTokens: 27, totalTokens: 27 }, total: { inputTokens: 27, totalTokens: 27 }, modelContextWindow: 100 },
    ...(agent === 'pi' ? { compactInstructions: true, sessionUsage: { totalTokens: 54, estimatedCostUsd: 0.015 } } : {}),
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const panel = () => document.body.querySelector('[role="dialog"][aria-labelledby]')
  try {
    await act(() => {
      useCodex.setState({
        currentTargetId: targetId, currentAgent: agent, currentThreadId: threadId, currentCwd: null, compactConversation,
        sessions: { [key]: {
          key, targetId, agent, rpc, transport, state: { threads: { [threadId]: view } }, threadsAwaitingResume: new Set(),
          opened: true, openedConfig: null, opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
        } },
      })
      root.render(<TooltipProvider><ChatPanel onConnect={() => {}} onAddTarget={() => {}} /></TooltipProvider>)
    })
    const ring = host.querySelector<HTMLButtonElement>('button[aria-label="上下文已用 27%"]')!
    await act(() => ring.click())
    expect(ring.getAttribute('aria-expanded')).toBe('true')
    expect(panel()?.id).toBe(ring.getAttribute('aria-controls'))
    expect(panel()?.getAttribute('data-side')).toBe('top')
    expect(panel()?.getAttribute('data-align')).toBe('end')
    expect(panel()?.textContent).toContain('对话累计用量')
    await act(() => panel()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(panel()).toBeNull()

    const area = host.querySelector('textarea')!
    const inputCommand = agent === 'pi' ? '/compact' : '/context'
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, inputCommand)
      area.setSelectionRange(inputCommand.length, inputCommand.length)
      area.dispatchEvent(new InputEvent('input', { bubbles: true }))
    })
    const command = [...host.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((option) => option.textContent?.includes(inputCommand))!
    await act(() => command.click())
    expect(panel()?.id).toBe(ring.getAttribute('aria-controls'))
    const instructions = panel()?.querySelector('textarea')
    if (agent === 'pi') {
      expect(instructions).not.toBeNull()
      await act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(instructions, '保留测试结论')
        instructions?.dispatchEvent(new InputEvent('input', { bubbles: true }))
      })
    } else expect(instructions).toBeNull()
    const compact = [...panel()!.querySelectorAll('button')].find((button) => button.textContent === '排队压缩')!
    await act(() => compact.click())
    expect(compactConversation).toHaveBeenCalledExactlyOnceWith(...(agent === 'pi' ? ['保留测试结论'] : []))
    expect(panel()).toBeNull()
  } finally {
    await act(() => root.unmount())
    rpc.dispose()
    transport.dispose()
    host.remove()
    useCodex.setState(initial)
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('%s 桌面主聊和侧聊在长对话里发送长文，不等开轮回执就能看到气泡', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useCodex.getState()
  const initialTargets = useTargets.getState()
  const targetId = 'local'
  const key = sessionKey(targetId, agent)
  const transport = new BackendCodexTransport(targetId, agent, { send: vi.fn().mockResolvedValue(undefined), onRecv: () => () => {} })
  const rpc = new CodexRpc(transport)
  const thread = (id: string): ThreadView => ({ id, status: 'idle', activeTurnId: null, pendingApprovals: [],
    items: Array.from({ length: 240 }, (_, i) => ({ kind: 'user', id: id + i, text: '之前的消息' })) })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    useTargets.setState({ states: { [targetId]: { id: targetId, state: 'ready' } } })
    useCodex.setState({ currentTargetId: targetId, currentAgent: agent, currentThreadId: 'main', currentCwd: null,
      sessions: { [key]: { key, targetId, agent, rpc, transport, threadsAwaitingResume: new Set(),
        state: { threads: { main: thread('main'), side: thread('side') } },
        opened: true, openedConfig: { directory: undefined, claudeSdk: agent === 'claude' ? true : undefined, accessModes: true },
        opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null } },
    })
    const owner = currentChatKey(useCodex.getState())
    useCodex.setState({ sideChats: { [owner]: { targetId, agent, cwd: null, parentThreadId: 'main', threadId: 'side',
      open: true, busy: false, expired: false, draft: '', draftId: Symbol(), firstMessage: '', annotations: [], error: null } } })
    await act(() => root.render(<TooltipProvider><ChatPanel onConnect={vi.fn()} onAddTarget={vi.fn()} /><SideChat /></TooltipProvider>))
    for (const threadId of ['main', 'side']) {
      const text = threadId + '这是新发出的长消息。'.repeat(2000)
      let finish!: () => void
      const gate = new Promise<void>(resolve => { finish = resolve })
      const request = vi.spyOn(rpc, 'request').mockImplementation(async () => {
        await gate
        return { turn: { id: threadId, status: 'inProgress', items: [] } } as Awaited<ReturnType<typeof rpc.request>>
      })
      let sending!: Promise<boolean>
      await act(() => {
        sending = useCodex.getState().send(text, { targetId, agent, threadId, sideKey: threadId === 'side' ? owner : undefined })
      })
      try {
        expect(request.mock.calls.some(([method]) => method === 'turn/start')).toBe(true)
        const item = useCodex.getState().sessions[key]!.state.threads[threadId]!.items.at(-1)!
        expect(host.querySelector('[data-turn-anchor="' + item.id + '"]')?.textContent).toContain(text.slice(0, 20))
      } finally {
        await act(async () => { finish(); await sending })
        request.mockRestore()
      }
      expect(await sending).toBe(true)
    }
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    transport.dispose()
    useCodex.setState(initial, true)
    useTargets.setState(initialTargets, true)
    vi.unstubAllGlobals()
  }
})

it.each([
  ['claude', '主聊'], ['codex', '主聊'], ['pi', '主聊'], ['codex', '侧聊'],
] as const)('%s %s 在气泡上方显示引导进度，回显后保留标签', async (agent, panel) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const initial = useCodex.getState()
  const targetId = 'local'
  const threadId = 'thread'
  const parentThreadId = panel === '侧聊' ? 'parent' : threadId
  const key = sessionKey(targetId, agent)
  const transport = new BackendCodexTransport(targetId, agent, { send: vi.fn().mockResolvedValue(undefined), onRecv: () => () => {} })
  const rpc = new CodexRpc(transport)
  const input: UserInput[] = [
    { type: 'text', text: '补充要求', text_elements: [] },
    { type: 'mention', name: 'note.txt', path: '/tmp/note.txt' },
  ]
  const pending = { ...pendingSteerItem(agent, 'steer', input), accepted: true as const }
  const view: ThreadView = { id: threadId, status: 'running', activeTurnId: 'turn', items: [pending], pendingApprovals: [] }
  const session = {
    key, targetId, agent, rpc, transport, state: { threads: { [threadId]: view } }, threadsAwaitingResume: new Set<string>(),
    opened: true, openedConfig: { directory: undefined, accessModes: true },
    opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => {
      useCodex.setState({ currentTargetId: targetId, currentAgent: agent, currentThreadId: parentThreadId,
        pendingSends: {}, sendingMessage: null, sessions: { [key]: session }, sideChats: {} })
      if (panel === '侧聊') useCodex.setState({ sideChats: { [currentChatKey(useCodex.getState())]: {
        targetId, agent, cwd: '/work', parentThreadId, threadId,
        open: true, busy: false, expired: false, draft: '', draftId: Symbol(), firstMessage: '', annotations: [], error: null,
      } } })
      root.render(<TooltipProvider delayDuration={tooltipDelay}>{panel === '侧聊'
        ? <SideChat /> : <ChatPanel onConnect={() => {}} onAddTarget={() => {}} />}</TooltipProvider>)
    })
    const bubble = host.querySelector('[data-turn-anchor="steer"]')
    expect(bubble?.textContent).toContain('补充要求')
    expect(bubble?.querySelector('button[aria-label="打开附件 note.txt"]')).toBeTruthy()
    const status = bubble?.querySelector<HTMLElement>('[role="status"]')!
    const actions = bubble?.querySelector('button[aria-label="复制消息"]')?.parentElement
    expect(status.dataset.mode).toBe('steer')
    expect(actions?.previousElementSibling?.textContent).toContain('补充要求')
    expect(status.textContent).toBe('引导中…')
    expect(status.querySelector('svg')?.getAttribute('class')).toContain('animate-')
    await act(() => {
      status.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }))
      vi.advanceTimersByTime(tooltipDelay)
    })
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe('等待读取引导…')
    expect(host.querySelector('[aria-label="发送队列"]')).toBeNull()

    const state = applyNotification(session.state, { method: 'item/completed', params: {
      threadId, turnId: 'turn', completedAtMs: Date.now(),
      item: { type: 'userMessage', id: 'server-id', clientId: pending.id, content: input },
    } })
    await act(() => useCodex.setState({ sessions: { [key]: { ...session, state } } }))
    expect(host.querySelectorAll('[data-turn-anchor="steer"]')).toHaveLength(1)
    expect(host.querySelector('[data-turn-anchor="steer"]')?.textContent).toContain('补充要求')
    expect(host.querySelector('.qn-send-mode')?.textContent).toBe('引导')
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe('已补充到正在执行的任务中。')
  } finally {
    await act(() => root.unmount())
    rpc.dispose()
    transport.dispose()
    host.remove()
    useCodex.setState(initial)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('Claude 用 /plan 切换计划模式，盾牌菜单只显示权限档位', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useCodex.getState()
  const initialTargets = useTargets.getState()
  const address = { targetId: 'local', agent: 'claude', threadId: null } as const
  const { targetId, agent } = address
  const key = sessionKey(targetId, agent)
  const transport = new BackendCodexTransport(targetId, agent, { send: vi.fn().mockResolvedValue(undefined), onRecv: () => () => {} })
  const rpc = new CodexRpc(transport)
  const send = vi.fn()
  useCodex.setState({
    currentTargetId: targetId, currentAgent: agent, currentThreadId: null, currentCwd: null, send,
    access: rememberAccessMode(initial.access, address, 'auto'),
    sessions: { [key]: {
      key, targetId, agent, rpc, transport, state: emptyState(), threadsAwaitingResume: new Set(),
      opened: true, openedConfig: { directory: undefined, accessModes: true },
      opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
    } },
  })
  useTargets.setState({ states: { [targetId]: { id: targetId, state: 'ready' } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const selection = () => getAccessSelection(useCodex.getState().access, address)
  try {
    await act(() => root.render(<TooltipProvider><ChatPanel onConnect={() => {}} onAddTarget={() => {}} /></TooltipProvider>))
    const shield = host.querySelector<HTMLButtonElement>('button[aria-label^="访问模式"]')!
    await act(() => {
      shield.focus()
      shield.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    const options = [...document.querySelectorAll('[aria-label="访问模式"] [role="menuitem"]')]
    expect(options.map((option) => option.textContent)).toEqual(['请求批准', '替我批准', '完全访问'])
    expect(options[0]?.querySelector('.lucide-shield')).not.toBeNull()
    expect(options[1]?.querySelector('.lucide-shield-check')).not.toBeNull()
    expect(options[2]?.querySelector('.lucide-shield-off')).not.toBeNull()
    expect(options.filter((option) => option.getAttribute('aria-current') === 'true')).toEqual([options[1]])
    expect(options[1]?.querySelector('.lucide-check')).not.toBeNull()
    expect(shield.querySelector('.lucide-shield-check')).not.toBeNull()
    await act(() => options[1]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    const area = host.querySelector('textarea')!
    const type = (text: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, text)
      area.setSelectionRange(text.length, text.length)
      area.dispatchEvent(new InputEvent('input', { bubbles: true }))
    })
    await type('/plan')
    const plan = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent?.includes('/plan'))!
    await act(() => plan.click())
    expect(selection()).toBe('plan')
    expect(area.value).toBe('')
    const exit = host.querySelector<HTMLButtonElement>('button[aria-label="退出计划模式"]')!
    await act(() => exit.click())
    expect(selection()).toBe('auto')
    await type('/plan 保留任务')
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click())
    expect(selection()).toBe('plan')
    expect(area.value).toBe('保留任务')
    expect(send).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    transport.dispose()
    useCodex.setState(initial, true)
    useTargets.setState(initialTargets, true)
    vi.unstubAllGlobals()
  }
})

it.each(['主对话', '侧边对话'])('%s可直接移除排队消息，结束队列编辑后恢复草稿', async (panel) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useCodex.getState()
  const targetId = 'local'
  const agent = 'codex'
  const readImage = vi.spyOn(attachmentIo, 'readImage')
  const upload = vi.spyOn(attachmentIo, 'uploadToTarget').mockResolvedValue('/uploads/report.txt')
  const owner = { targetId, agent, threadId: 'main-edit' } as const
  const sideThreadId = 'side-edit'
  const chat = panel === '主对话' ? owner : { ...owner, threadId: sideThreadId }
  const queueKey = pendingSendKey(chat)
  const image = { type: 'image', url: 'data:image/png;base64,AA==' } as const
  const skill = { type: 'skill', name: 'review-docs', path: '/skills/review-docs/SKILL.md' } as const
  const body = '原文 [image.png]'
  const text = appendImageNote(body, ['image.png'])
  const nextItem = { id: 2, text: '下一条消息', overrides: {}, input: [] }
  const send = vi.fn<typeof initial.send>()
  const sendSide = vi.fn<typeof initial.sendSide>()
  useCodex.setState({ currentTargetId: targetId, currentAgent: agent, currentCwd: null, currentThreadId: owner.threadId,
    send, sendSide, sessions: {}, pendingSends: {
      [queueKey]: [{ id: 1, text, overrides: {}, input: [skill, { type: 'text', text, text_elements: [] }, image] }, nextItem],
    }, sideChats: {} })
  if (panel === '侧边对话') {
    useCodex.setState({ sideChats: { [currentChatKey(useCodex.getState())]: {
      targetId, agent, cwd: '/work', parentThreadId: owner.threadId, threadId: sideThreadId,
      open: true, busy: false, expired: false, draft: '', draftId: Symbol(), firstMessage: '', annotations: [], error: null,
    } } })
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const queued = () => useCodex.getState().pendingSends[queueKey]![0]!

  try {
    await act(() => root.render(<TooltipProvider>{panel === '主对话'
      ? <ChatPanel onConnect={() => {}} onAddTarget={() => {}} /> : <SideChat />}</TooltipProvider>))
    const area = host.querySelector('textarea')!
    const remove = () => host.querySelector<HTMLButtonElement>('.qn-vt-composer button[aria-label="移除排队消息"]')
    const queueRemoveButtons = () => host.querySelectorAll<HTMLButtonElement>('[aria-label="发送队列"] button[aria-label="移除排队消息"]')
    const editText = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, value)
      area.dispatchEvent(new InputEvent('input', { bubbles: true }))
    })
    const press = async (key: string, options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
      await act(() => { area.dispatchEvent(event) })
      return !event.defaultPrevented
    }
    const openEdit = async () => {
      const menu = host.querySelector<HTMLButtonElement>('[aria-label="发送队列"] button[aria-label="更多操作"]')!
      await act(() => {
        menu.focus()
        menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      const action = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === '重新编辑')!
      await act(() => action.click())
      await act(async () => { await vi.waitFor(() => expect(document.activeElement).toBe(area)) })
      expect(host.querySelector('textarea')).toBe(area)
      expect(area.getAttribute('aria-label')).toBe('排队消息正文')
      expect(document.querySelector('[role="dialog"]')).toBeNull()
      expect(useCodex.getState().holdPendingSend(chat, queued().id)).toBeNull()
    }

    await editText('原来的草稿')
    expect(remove()).toBeNull()
    expect(queueRemoveButtons()).toHaveLength(2)
    await act(() => queueRemoveButtons()[1]!.click())
    expect(useCodex.getState().pendingSends[queueKey]?.map(({ id }) => id)).toEqual([1])
    expect(area.value).toBe('原来的草稿')
    await act(() => { area.focus(); area.setSelectionRange(1, 3) })
    await openEdit()
    expect(queueRemoveButtons()).toHaveLength(0)
    expect(area.value).toBe(`/review-docs ${body}`)
    const thumbnail = host.querySelector<HTMLButtonElement>('button[aria-label="查看图片 image.png"]')!
    expect(thumbnail.querySelector('img')?.getAttribute('src')).toBe(image.url)
    expect(host.querySelector('[role="button"][aria-label="预览 image.png"][data-inline-code="[image.png]"]')).toBeTruthy()
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="移除 image.png"]')!.click())
    expect(area.value).toBe('/review-docs 原文')
    await editText('取消这次修改')
    await press('Escape')
    expect(area.value).toBe('原来的草稿')
    expect(remove()).toBeNull()
    expect([area.selectionStart, area.selectionEnd]).toEqual([1, 3])
    expect(queued().text).toBe(text)
    expect(queued().input).toContainEqual(skill)

    await openEdit()
    const changed = '新正文 [image.png]\n第二行'
    await editText(changed)
    expect(await press('Enter', { isComposing: true })).toBe(true)
    expect(queued().text).toBe(text)
    expect(await press('Enter')).toBe(false)
    const saved = appendImageNote(changed, ['image.png'])
    expect(queued()).toMatchObject({ id: 1, text: saved, input: [{ type: 'text', text: saved }, image] })
    expect(await press('Enter', { repeat: true })).toBe(false)
    expect(area.value).toBe('原来的草稿')
    expect(send).not.toHaveBeenCalled()
    expect(sendSide).not.toHaveBeenCalled()

    const paste = (files: File[]) => act(() => {
      area.setSelectionRange(area.value.length, area.value.length)
      const event = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', { value: { files, types: ['Files'], getData: () => '' } })
      area.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
    })
    await openEdit()
    upload.mockRejectedValueOnce(new Error('上传失败'))
    await paste([new File(['f'], 'failed.txt')])
    await press('Enter')
    expect(queued().text).toBe(saved)
    expect(area.value).toContain('[failed.txt]')
    await press('Escape')
    const screenshot = new File(['a'], 'image.png', { type: 'image/png' })
    let finish!: (result: { dataUrl: string; size: number }) => void
    readImage.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    await openEdit()
    await paste([screenshot])
    await press('Enter')
    expect(queued().text).toBe(saved)
    await press('Escape')
    await openEdit()
    const added = { dataUrl: 'data:image/png;base64,AQ==', size: 1 }
    readImage.mockResolvedValueOnce(added)
    await paste([screenshot, new File(['r'], 'report.txt')])
    await act(() => finish({ dataUrl: 'data:image/png;base64,Ag==', size: 1 }))
    const updated = changed + ' [image-2.png] [report.txt]'
    expect(area.value).toBe(updated)
    expect(host.querySelector('button[aria-label="查看图片 image-2.png"] img')?.getAttribute('src')).toBe(added.dataUrl)
    await press('Enter')
    expect(queued()).toMatchObject({ text: updated, input: [
      { type: 'text', text: updated }, image, { type: 'image', url: added.dataUrl },
      { type: 'mention', name: 'report.txt', path: '/uploads/report.txt' },
    ] })
    expect(area.value).toBe('原来的草稿')
    await openEdit()
    for (const name of ['report.txt', 'image-2.png', 'image.png']) {
      await act(() => host.querySelector<HTMLButtonElement>(`button[aria-label="移除 ${name}"]`)!.click())
    }
    await press('Enter', { ctrlKey: true })
    const withoutImage = '新正文\n第二行'
    expect(queued()).toMatchObject({ text: withoutImage, input: [{ type: 'text', text: withoutImage }] })

    await act(() => useCodex.setState({ pendingSends: { [queueKey]: [queued(), nextItem] } }))
    await openEdit()
    await editText('删除前未保存的改动')
    await act(() => remove()!.click())
    expect(useCodex.getState().pendingSends[queueKey]).toEqual([nextItem])
    expect(remove()).toBeNull()
    expect(area.value).toBe('原来的草稿')
    expect(document.activeElement).toBe(area)

    await openEdit()
    await editText('切换会话时丢弃未保存修改')
    await act(() => useCodex.setState({ currentThreadId: 'another-chat' }))
    expect(host.querySelector('[aria-label="排队消息正文"]')).toBeNull()
    expect(queued()).toEqual(nextItem)
    const release = useCodex.getState().holdPendingSend(chat, 2)
    expect(release).toBeTypeOf('function')
    release?.(false)
  } finally {
    readImage.mockRestore()
    upload.mockRestore()
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(initial, true)
    vi.unstubAllGlobals()
  }
})

it.each([
  { action: 'cut', targetId: 'local', atomic: false },
  { action: 'cut', targetId: 'remote', atomic: false },
  { action: 'copy', targetId: 'local', atomic: false },
  { action: 'copy', targetId: 'remote', atomic: true },
] as const)('$action 选区后把图片和文件粘贴到另一条对话（$targetId）', async ({ action, targetId, atomic }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  if (atomic) {
    Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] })
    vi.stubGlobal('ClipboardEvent', class extends Event {
      readonly clipboardData: DataTransfer | null

      constructor(type: string, init: ClipboardEventInit) {
        super(type, init)
        this.clipboardData = init.clipboardData ?? null
      }
    })
  }
  const initial = useCodex.getState()
  const initialTargets = useTargets.getState()
  const image = new File(['png'], 'shot.png', { type: 'image/png' })
  const file = new File(['example'], 'report.txt', { type: 'text/plain' })
  const dataUrl = 'data:image/png;base64,cG5n'
  const readImage = vi.spyOn(attachmentIo, 'readImage').mockResolvedValue({ dataUrl, size: image.size })
  const upload = vi.spyOn(attachmentIo, 'uploadToTarget').mockResolvedValue('/uploads/report.txt')
  const pathForFile = vi.fn(() => '/local/report.txt')
  vi.stubGlobal('qn', { pathForFile, requestPort: vi.fn() })
  const send = vi.fn<typeof initial.send>().mockResolvedValue(true)
  useCodex.setState({ currentTargetId: 'local', currentThreadId: 'source', currentCwd: null, currentAgent: 'codex', send })
  useTargets.setState({ targets: [LOCAL_TARGET], states: {
    local: { id: 'local', state: 'ready' }, remote: { id: 'remote', state: 'ready' },
  } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const input = () => host.querySelector('textarea')!
  const editor = () => atomic ? host.querySelector<HTMLElement>('.cm-content')! : input()
  const clipboardEvent = (type: 'copy' | 'cut' | 'paste', data: Map<string, string>, files: File[] = []) => {
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: {
      files, getData: (format: string) => data.get(format) ?? '', setData: (format: string, value: string) => data.set(format, value),
      clearData: () => data.clear(),
    } })
    return event
  }
  try {
    await act(() => root.render(<TooltipProvider><ChatPanel onConnect={() => {}} onAddTarget={() => {}} /></TooltipProvider>))
    await act(() => editor().dispatchEvent(clipboardEvent('paste', new Map([['text/plain', '保留正文']]), [image, file])))
    const source = '保留正文 [shot.png] [report.txt]'
    expect(input().value).toBe(source)
    expect(host.querySelector('button[aria-label="查看图片 shot.png"]')).toBeTruthy()

    const clipboard = new Map<string, string>()
    const transfer = clipboardEvent(action, clipboard)
    await act(() => {
      // 选区在文件标签中间结束，复制时也包含前面的正文。
      input().setSelectionRange(action === 'cut' ? 7 : 0, source.length - 2)
      editor().dispatchEvent(transfer)
    })
    expect(transfer.defaultPrevented).toBe(true)
    const cut = action === 'cut'
    expect(clipboard.get('text/plain')).toBe(cut ? '[shot.png] [report.txt]' : source)
    expect(clipboard.get('application/x-qingcode-draft')).toBeTruthy()
    expect(input().value).toBe(cut ? '保留正文 ' : source)
    expect(input().selectionStart).toBe(cut ? 5 : 0)
    expect(!!host.querySelector('[aria-label="查看图片 shot.png"]')).toBe(!cut)
    expect(!!host.querySelector('[data-qn-tip="report.txt"]')).toBe(!cut)

    await act(() => useCodex.setState({ currentTargetId: targetId, currentThreadId: 'destination' }))
    await act(() => editor().dispatchEvent(clipboardEvent('paste', new Map(), [image])))
    expect(input().value).toBe('[shot.png]')
    await act(() => editor().dispatchEvent(clipboardEvent('paste', clipboard)))
    const pasted = cut ? '[shot.png][shot-2.png] [report.txt]' : '[shot.png]保留正文 [shot-2.png] [report.txt]'
    expect(input().value).toBe(pasted)
    expect(readImage).toHaveBeenCalledTimes(2)
    if (targetId === 'remote') expect(upload).toHaveBeenCalledExactlyOnceWith('remote', file)
    else expect(upload).not.toHaveBeenCalled()

    await act(() => editor().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    const message = cut ? '' : appendImageNote(pasted, ['shot.png', 'shot-2.png'])
    expect(send).toHaveBeenCalledExactlyOnceWith(message, expect.objectContaining({ input: [
      ...(cut ? [] : [{ type: 'text', text: message, text_elements: [] }]),
      { type: 'image', url: dataUrl }, { type: 'image', url: dataUrl },
      { type: 'mention', name: 'report.txt', path: targetId === 'remote' ? '/uploads/report.txt' : '/local/report.txt' },
    ] }))
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(initial, true)
    useTargets.setState(initialTargets, true)
    readImage.mockRestore()
    upload.mockRestore()
    if (atomic) {
      if (rangeRects) Object.defineProperty(Range.prototype, 'getClientRects', rangeRects)
      else Reflect.deleteProperty(Range.prototype, 'getClientRects')
    }
    vi.unstubAllGlobals()
  }
})

it('会话菜单收起后，在顶栏显示复制进度、成功和失败', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useCodex.getState()
  const targetId = 'local'
  const agent = 'codex'
  const key = sessionKey(targetId, agent)
  const transport = new BackendCodexTransport(targetId, agent)
  const rpc = new CodexRpc(transport)
  const view: ThreadView = {
    id: 'thread', status: 'idle', activeTurnId: null, pendingApprovals: [], historyCursor: null,
    items: [{ kind: 'agent', id: 'reply', text: '**一条回复**', streaming: false }],
  }
  let finishCopy!: (ok: boolean) => void
  const write = vi.spyOn(clipboard, 'copyText').mockImplementation(() => new Promise((resolve) => { finishCopy = resolve }))
  useCodex.setState({
    currentTargetId: targetId, currentAgent: agent, currentThreadId: view.id,
    sessions: { [key]: {
      key, targetId, agent, rpc, transport, state: { threads: { [view.id]: view } },
      threadsAwaitingResume: new Set(), opened: true, openedConfig: null,
      opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
    } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const selectCopy = async () => {
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="对话操作"]')!
    await act(() => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    const action = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((element) => element.textContent === '复制完整对话为 Markdown')
    expect(action).toBeDefined()
    await act(() => action?.click())
  }
  try {
    await act(() => root.render(<TooltipProvider><MainHeader /></TooltipProvider>))
    await selectCopy()
    const statuses = () => [...host.querySelectorAll('[role="status"]')].map((element) => element.textContent)
    expect(statuses()).toContain('正在准备复制…')
    expect(write).toHaveBeenCalledWith(expect.stringContaining('**一条回复**'))
    await act(() => finishCopy(true))
    expect(statuses()).toContain('已复制完整对话 Markdown')
    expect(statuses()).not.toContain('正在准备复制…')

    await selectCopy()
    await act(() => finishCopy(false))
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('复制失败')
    expect(statuses()).not.toContain('已复制完整对话 Markdown')
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    transport.dispose()
    useCodex.setState(initial, true)
    write.mockRestore()
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('%s 主聊从中断消息继续或编辑时保留输入框草稿', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useCodex.getState()
  const initialTargets = useTargets.getState()
  const targetId = 'local'
  const key = sessionKey(targetId, agent)
  const transport = new BackendCodexTransport(targetId, agent)
  const rpc = new CodexRpc(transport)
  const send = vi.fn(async () => true)
  const sendRevision = vi.fn(async () => true)
  const stopped = { outcome: 'interrupted' as const, startedAtMs: null, durationMs: null }
  const attachment = { type: 'localImage' as const, path: '/work/result.png' }
  const view: ThreadView = {
    id: 'thread', status: 'error', activity: 'interrupted', activeTurnId: null, pendingApprovals: [],
    items: [...(agent === 'codex' ? [{ kind: 'user' as const, id: 'first', text: '第一轮' }] : []),
      { kind: 'user', id: 'second', text: '第二轮', pending: true, accepted: true, inputExtras: [attachment] }],
    turns: [...(agent === 'codex' ? [{ id: 'old', ...stopped, itemIds: ['first'] }] : []),
      { id: 'latest', ...stopped, itemIds: ['second'] }],
  }
  const setView = (thread: ThreadView) => useCodex.setState({
    sessions: { [key]: {
      key, targetId, agent, rpc, transport, state: { threads: {
        [view.id]: thread,
        'other-thread': { ...view, id: 'other-thread' },
      } },
      threadsAwaitingResume: new Set(), opened: true, openedConfig: null,
      opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
    } },
  })
  useCodex.setState({ currentTargetId: targetId, currentAgent: agent, currentThreadId: view.id, send, sendRevision })
  setView(view)
  useTargets.setState({ states: { [targetId]: { id: targetId, state: 'ready' } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  // 输入框为空时发送键也是继续，这里只数对话区里的入口。
  const continueButtons = () => [...host.querySelectorAll('button')]
    .filter((button) => !button.closest('.qn-vt-composer') &&
      (button.getAttribute('aria-label') === '继续' || button.textContent === '继续'))
  const composerButton = () => host.querySelector<HTMLButtonElement>('.qn-vt-composer button[aria-label="继续"], .qn-vt-composer button[aria-label="发送"]')
  const copyError = vi.spyOn(clipboard, 'copyText').mockResolvedValue(true)
  try {
    await act(() => root.render(<TooltipProvider><ChatPanel onConnect={() => {}} onAddTarget={() => {}} /></TooltipProvider>))
    expect(continueButtons()).toHaveLength(1)
    expect(composerButton()?.getAttribute('aria-label')).toBe('继续')
    expect(composerButton()?.disabled).toBe(false)
    let stoppedMessage = host.querySelector('[data-chat-item="second"]')!
    expect(stoppedMessage.textContent).not.toContain('正在发送…')
    const edit = stoppedMessage.querySelector<HTMLButtonElement>('button[aria-label="编辑消息"]')!
    expect(continueButtons()[0]?.parentElement).toBe(edit.parentElement)
    expect(edit.parentElement?.querySelector('[aria-label="复制消息"]')).not.toBeNull()
    let input = host.querySelector('textarea')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '未发送的草稿')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // 有草稿时发送键恢复为发送。
    expect(composerButton()?.getAttribute('aria-label')).toBe('发送')
    await act(() => edit.click())
    const editor = stoppedMessage.querySelector<HTMLTextAreaElement>('textarea')!
    expect(editor.value).toBe('第二轮')
    expect(stoppedMessage.textContent).toContain(agent === 'claude' ? '仅当 Claude 未保存原消息时才能替换。无法替换时会保留修改，不会发送。' : '这条消息及之后的旧对话将被替换。')
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, '修订第二轮')
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const revisionEditor = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑已发送的消息"]')
    await act(() => useCodex.setState({ currentThreadId: 'other-thread' }))
    expect(host.querySelector('[data-chat-item="second"]')).not.toBeNull()
    expect(revisionEditor()).toBeNull()
    await act(() => useCodex.setState({ currentThreadId: view.id }))
    expect(revisionEditor()?.value).toBe('修订第二轮')
    expect(sendRevision).not.toHaveBeenCalled()
    stoppedMessage = host.querySelector('[data-chat-item="second"]')!
    input = host.querySelector<HTMLTextAreaElement>('.qn-vt-composer textarea')!
    if (agent === 'claude') {
      await act(() => setView({ ...view,
        items: [...view.items, { kind: 'agent', id: 'reply', text: '已执行命令', streaming: false }],
        turns: [{ id: 'latest', ...stopped, itemIds: ['second', 'reply'] }],
      }))
      expect(stoppedMessage.textContent).toContain('当前目标的 Claude SDK 无法回退')
      expect(stoppedMessage.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true)
      await act(() => revisionEditor()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
      expect(sendRevision).not.toHaveBeenCalled()
      expect(revisionEditor()?.value).toBe('修订第二轮')
      await act(() => setView({ ...view, claudeFirstTurnReset: true,
        items: [...view.items, { kind: 'agent', id: 'reply', text: '已执行命令', streaming: false }],
        turns: [{ id: 'latest', ...stopped, itemIds: ['second', 'reply'] }],
      }))
      expect(stoppedMessage.textContent).toContain('将在当前对话中从头开始')
      expect(stoppedMessage.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false)
      await act(() => setView(view))
    }
    await act(() => stoppedMessage.querySelector<HTMLButtonElement>('button[type="submit"]')!.click())
    expect(sendRevision).toHaveBeenCalledExactlyOnceWith({ targetId, agent, threadId: view.id }, 'second', [
      { type: 'text', text: '修订第二轮', text_elements: [] }, attachment,
    ], { mode: agent === 'claude' ? 'replace' : 'revert' })
    expect(input.value).toBe('未发送的草稿')
    await act(() => useTargets.setState({ states: {} }))
    expect(continueButtons()[0]?.disabled).toBe(true)
    await act(() => continueButtons()[0]?.click())
    expect(send).not.toHaveBeenCalled()
    await act(() => useTargets.setState({ states: { [targetId]: { id: targetId, state: 'ready' } } }))
    await act(() => continueButtons()[0]?.click())
    // Claude 没有输出就中断时，原消息可能没有保存，继续会连同附件重发。
    expect(send).toHaveBeenCalledExactlyOnceWith(...(agent === 'claude'
      ? ['第二轮', { targetId, agent, threadId: view.id, input: [{ type: 'text', text: '第二轮', text_elements: [] }, attachment] }]
      : ['继续', { targetId, agent, threadId: view.id, continuation: true }]))
    expect(input.value).toBe('未发送的草稿')
    await act(() => setView({ ...view,
      items: [...view.items, { kind: 'user', id: 'resume', text: '继续', clientId: '00000000-5143-8000-8000-000000000000' }],
      turns: [...view.turns!, { id: 'resumed', ...stopped, itemIds: ['resume'] }],
    }))
    expect(continueButtons()).toHaveLength(1)
    expect(continueButtons()[0]?.closest('[data-chat-item]')).toBe(stoppedMessage)
    expect(stoppedMessage.querySelector('[aria-label="编辑消息"]')).not.toBeNull()
    expect(host.querySelector('[data-chat-item="resume"]')).toBeNull()
    await act(() => setView({ ...view, turns: [...view.turns!, { id: 'empty', ...stopped, itemIds: [] }] }))
    expect(continueButtons()).toHaveLength(0)
    expect(stoppedMessage.querySelector('[aria-label="编辑消息"]')).toBeNull()
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(composerButton()?.getAttribute('aria-label')).toBe('继续')
    const retryError = '429: {"message":"Rate limit exceeded","request_id":"req-123"}'
    await act(() => setView({ ...view, status: 'running', activity: 'running', activeTurnId: 'next', error: retryError }))
    expect(continueButtons()).toHaveLength(0)
    const retry = host.querySelector('[data-chat-attention="turn-error"] [role="status"]')
    expect(retry?.textContent).toContain('正在自动重试')
    const rawError = () => retry?.querySelector('[aria-label="原始错误"]')?.textContent
    const expandError = () => retry?.querySelector<HTMLButtonElement>('button[aria-expanded]')
    expect(rawError()).toBe(retryError)
    expect(expandError()).toBeNull()
    const longError = `429: ${JSON.stringify({ message: 'Rate limit exceeded. '.repeat(20), request_id: 'req-456' })}`
    await act(() => setView({ ...view, status: 'running', activity: 'running', activeTurnId: 'next', error: longError }))
    expect(expandError()?.getAttribute('aria-expanded')).toBe('false')
    expect(rawError()).not.toContain('req-456')
    const copyButton = [...retry!.querySelectorAll('button')].find((button) => button.textContent === '复制错误')
    expect(copyButton).toBeDefined()
    await act(() => copyButton?.click())
    expect(copyError).toHaveBeenCalledExactlyOnceWith(longError)
    await act(() => expandError()?.click())
    expect(expandError()?.getAttribute('aria-expanded')).toBe('true')
    expect(rawError()).toBe(longError)
    await act(() => expandError()?.click())
    expect(rawError()).not.toContain('req-456')
    await act(() => retry!.querySelector<HTMLButtonElement>('[aria-label="关闭提示"]')!.click())
    expect(host.querySelector('[data-chat-attention="turn-error"] [role="status"]')).toBeNull()
    await act(() => host.querySelector<HTMLElement>('[data-chat-attention="turn-error"]')!.focus())
    expect(host.querySelector('[data-chat-attention="turn-error"] [role="status"]')).not.toBeNull()
    // A manually typed continuation remains visible after the turn completes.
    await act(() => setView({ ...view, status: 'idle', activity: 'idle',
      items: [...view.items, { kind: 'user', id: 'resume', text: '继续' }, { kind: 'agent', id: 'reply', text: '接着做完了', streaming: false }],
      turns: [...view.turns!, { id: 'resumed', outcome: 'completed', startedAtMs: null, durationMs: null, itemIds: ['resume', 'reply'] }] }))
    expect(host.querySelector('[data-chat-item="resume"]')?.textContent).toContain('继续')
    expect(host.querySelector('[data-chat-attention="turn-error"]')).toBeNull()
    expect(host.textContent).toContain('接着做完了')
    expect(host.querySelector('[data-chat-item="second"]')?.textContent).not.toContain('正在发送…')
    // 历史记录中的引导可能没有 steering 标记，仍不能单独回退。
    await act(() => setView({ ...view, status: 'idle', activity: 'completed',
      items: [...view.items, { kind: 'user', id: 'ask', text: '新问题' }, { kind: 'user', id: 'extra', text: '补充说明' }],
      turns: [...view.turns!, { id: 'new', outcome: 'completed', startedAtMs: null, durationMs: null, itemIds: ['ask', 'extra'] }] }))
    expect(host.querySelector('[data-chat-item="ask"] [aria-label="编辑消息"]')).not.toBeNull()
    expect(host.querySelector('[data-chat-item="extra"] [aria-label="复制消息"]')).not.toBeNull()
    expect(host.querySelector('[data-chat-item="extra"] [aria-label="编辑消息"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    transport.dispose()
    useCodex.setState(initial, true)
    useTargets.setState(initialTargets, true)
    copyError.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('提问提交期间禁用表单，发送失败后保留答案以便重试', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useCodex.getState()
  const initialTargets = useTargets.getState()
  const targetId = 'local'
  const agent = 'codex'
  const key = sessionKey(targetId, agent)
  const threadId = 'thread'
  let rejectDelivery!: (error: Error) => void
  const delivery = new Promise((_, reject) => { rejectDelivery = reject })
  const send = vi.fn((_targetId: string, _agent: string, msg: unknown) =>
    typeof msg === 'object' && msg !== null && 'id' in msg && msg.id === 'question' ? delivery : Promise.resolve())
  const transport = new BackendCodexTransport(targetId, agent, { send, onRecv: () => () => {} })
  const rpc = new CodexRpc(transport)
  const state = applyServerRequest(emptyState(), {
    id: 'question',
    method: 'item/tool/requestUserInput',
    params: { threadId, turnId: 'turn', itemId: 'item', isBlocking: true, autoResolutionMs: null, questions: [
      { id: 'choice', header: '', question: '选哪个？', isOther: false, isSecret: false, options: [{ label: '甲', description: '' }] },
    ] },
  })
  useCodex.setState({
    currentTargetId: targetId, currentAgent: agent, currentThreadId: threadId,
    sessions: { [key]: {
      key, targetId, agent, rpc, transport, state, threadsAwaitingResume: new Set(),
      opened: true, openedConfig: null, opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
    } },
  })
  useTargets.setState({ states: { [targetId]: { id: targetId, state: 'ready' } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider><ChatPanel onConnect={() => {}} onAddTarget={() => {}} /></TooltipProvider>))
    const choice = host.querySelector<HTMLButtonElement>('button[role="radio"]')!
    const submit = [...host.querySelectorAll('button')].find((button) => button.textContent === '提交回答')!
    await act(() => choice.click())
    await act(() => submit.click())
    expect(send).toHaveBeenCalledWith(targetId, agent, { id: 'question', result: { answers: { choice: { answers: ['甲'] } } } })
    expect(submit.matches(':disabled')).toBe(true)
    expect(host.textContent).toContain('提交中…')
    await act(() => rejectDelivery(new Error('模拟发送失败')))
    expect(choice.getAttribute('aria-checked')).toBe('true')
    expect(submit.matches(':disabled')).toBe(false)
    expect(host.textContent).toContain('模拟发送失败')
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    transport.dispose()
    useCodex.setState(initial, true)
    useTargets.setState(initialTargets, true)
    vi.unstubAllGlobals()
  }
})

it.each(['主对话', '侧边对话'])('%s运行中跳过并发送图片，保留原队列顺序，不等回显就关闭提问', async (panel) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useCodex.getState()
  const initialTargets = useTargets.getState()
  const targetId = 'local'
  const agent = 'codex'
  const key = sessionKey(targetId, agent)
  const parentThreadId = 'main-skip'
  const side = panel === '侧边对话'
  const threadId = side ? 'side-skip' : parentThreadId
  const chat = { targetId, agent, threadId } as const
  const queueKey = pendingSendKey(chat)
  const transport = new BackendCodexTransport(targetId, agent, { send: vi.fn().mockResolvedValue(undefined), onRecv: () => () => {} })
  const rpc = new CodexRpc(transport)
  const questions = parseAsyncQuestions('ask', [{ title: '选择入口？' }])
  const view: ThreadView = { id: threadId, status: 'running', activeTurnId: 'turn', pendingApprovals: [],
    items: [{ kind: 'agent', id: 'ask', text: '选择入口？', streaming: false, asyncQuestions: questions }] }
  const first = { id: 99, text: '', input: [{ type: 'image', url: 'data:image/png;base64,AA==' } satisfies UserInput], overrides: {} }
  const dataUrl = 'data:image/png;base64,cG5n'
  const readImage = vi.spyOn(attachmentIo, 'readImage').mockResolvedValue({ dataUrl, size: 3 })
  const call = vi.spyOn(backend, 'call').mockResolvedValue({})
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    useTargets.setState({ states: { [targetId]: { id: targetId, state: 'ready' } } })
    useCodex.setState({ currentTargetId: targetId, currentAgent: agent, currentThreadId: parentThreadId, currentCwd: null,
      sessions: { [key]: { key, targetId, agent, rpc, transport, state: { threads: { [threadId]: view } },
        threadsAwaitingResume: new Set(), opened: true, openedConfig: { directory: undefined, accessModes: true },
        opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null } },
      sideChats: {}, pendingSends: { [queueKey]: [first] } })
    if (side) useCodex.setState({ sideChats: { [currentChatKey(useCodex.getState())]: {
      ...chat, parentThreadId, cwd: null, open: true, busy: false, expired: false, error: null,
      draft: '', draftId: Symbol(), firstMessage: '', annotations: [],
    } } })
    await act(() => root.render(<TooltipProvider>{side ? <SideChat /> : <ChatPanel onConnect={vi.fn()} onAddTarget={vi.fn()} />}</TooltipProvider>))
    const area = host.querySelector('textarea')!
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    const file = new File(['png'], 'image.png', { type: 'image/png' })
    Object.defineProperty(paste, 'clipboardData', { value: { files: [file], types: ['Files'], getData: () => '' } })
    await act(() => area.dispatchEvent(paste))
    expect(area.value).toContain('[image.png]')
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="排队"]')!.click())
    expect(host.querySelector('dialog')?.textContent).toContain('排队等待本轮结束')
    expect(useCodex.getState().pendingSends[queueKey]).toEqual([first])
    await act(() => [...host.querySelectorAll<HTMLButtonElement>('dialog button')].find((button) => button.textContent === '跳过并发送')!.click())
    expect(useCodex.getState().pendingSends[queueKey]).toEqual([first, expect.objectContaining({
      input: expect.arrayContaining([{ type: 'image', url: dataUrl }]),
    })])
    expect(area.value).toBe('')
    expect(host.querySelector('[data-question-panel]')).toBeNull()
    expect(host.querySelector('[data-chat-entry="question"]')).toBeNull()
    expect(call).toHaveBeenCalledWith('server.req', { targetId, method: 'thread.attention.dismiss',
      params: { agent, threadId, questionIds: [questions[0]!.id] } })
  } finally {
    await act(() => root.unmount())
    host.remove()
    call.mockRestore()
    readImage.mockRestore()
    rpc.dispose()
    transport.dispose()
    useCodex.setState(initial, true)
    useTargets.setState(initialTargets, true)
    vi.unstubAllGlobals()
  }
})

it.each(['主对话', '侧边对话'])('%s可以在轮次结束后回答 Codex 异步提问', async (panel) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useCodex.getState()
  const initialTargets = useTargets.getState()
  const targetId = 'local'
  const agent = 'codex' as const
  const key = sessionKey(targetId, agent)
  const parentThreadId = 'main-question'
  const side = panel === '侧边对话'
  const threadId = side ? 'side-question' : parentThreadId
  const chat = { targetId, agent, threadId } as const
  const transport = new BackendCodexTransport(targetId, agent, { send: vi.fn().mockResolvedValue(undefined), onRecv: () => () => {} })
  const rpc = new CodexRpc(transport)
  const send = vi.fn<typeof initial.send>().mockResolvedValue(false)
  const question = '你看到的是哪一处没对齐？'
  const choices = ['行内图标和文件名', '输入框和上方缩略图']
  const note = (method: string, params: object) => ({ method, params: { threadId, turnId: 'turn', ...params } }) as ServerNotification
  const state = applyNotification(emptyState(), note('turn/completed', { turn: {
    id: 'turn', status: 'completed', items: [
      { type: 'reasoning', id: 'reasoning', summary: ['检查范围'] },
      { type: 'agentMessage', id: 'question', text: [question, ...choices].join('\n\n'),
        delivery: 'async', questions: [{ title: question, options: choices }] },
      { type: 'agentMessage', id: 'final', text: '等你选好后继续。' },
    ],
  } }))
  const session = {
    key, targetId, agent, rpc, transport, state, threadsAwaitingResume: new Set<string>(),
    opened: true, openedConfig: null, opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    useCodex.setState({ currentTargetId: targetId, currentAgent: agent, currentThreadId: parentThreadId, currentCwd: null,
      sessions: { [key]: session }, sideChats: {}, pendingSends: {}, send })
    const sideKey = currentChatKey(useCodex.getState())
    if (side) useCodex.setState({ sideChats: { [sideKey]: {
      ...chat, parentThreadId, cwd: null, open: true, busy: false, expired: false, error: null,
      draft: '未发送的草稿', draftId: Symbol(), firstMessage: '', annotations: [],
    } } })
    useTargets.setState({ states: { [targetId]: { id: targetId, state: 'ready' } } })
    await act(() => root.render(<TooltipProvider>{side ? <SideChat /> : <ChatPanel onConnect={() => {}} onAddTarget={() => {}} />}</TooltipProvider>))

    const dock = host.querySelector('[data-chat-input-area] [data-question-panel]')!
    expect(dock.textContent).toContain(question)
    expect(host.querySelector('[data-chat-entry="question"]')?.textContent).toContain('去回答')
    const area = host.querySelector<HTMLTextAreaElement>('[data-chat-input-area] textarea')!
    if (!side) await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, '未发送的草稿')
      area.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(() => area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    expect(send).not.toHaveBeenCalled()
    await act(() => [...host.querySelectorAll<HTMLButtonElement>('dialog button')].find((button) => button.textContent === '先回答')!.click())
    expect(area.value).toBe('未发送的草稿')
    const options = [...host.querySelectorAll<HTMLButtonElement>('button[role="radio"]')]
    expect(options.map((option) => option.textContent)).toEqual(choices)
    const submit = [...host.querySelectorAll('button')].find((button) => button.textContent === '提交回答')!
    expect(submit.matches(':disabled')).toBe(true)
    expect(dock.textContent).toContain('跳过')
    await act(() => options[0]!.click())
    await act(() => submit.click())
    const reply = send.mock.calls[0]![0]
    expect(parseAsyncQuestionReply(reply)).toEqual([{
      questionItemId: '["request_user_input_async","question",0]', question, answer: choices[0],
    }])
    expect(send).toHaveBeenCalledExactlyOnceWith(reply, { ...chat, sideKey: side ? sideKey : undefined, mode: 'steer' })
    expect(submit.matches(':disabled')).toBe(false)
    expect(options[0]!.getAttribute('aria-checked')).toBe('true')
    if (side) expect(host.querySelector('textarea')?.value).toBe('未发送的草稿')

    const input = [{ type: 'text', text: reply, text_elements: [] }] satisfies UserInput[]
    await act(() => useCodex.setState({ pendingSends: { [pendingSendKey(chat)]: [{ id: 1, text: reply, input, overrides: {} }] } }))
    expect(submit.matches(':disabled')).toBe(true)
    const queue = host.querySelector('[aria-label="发送队列"]')
    expect(queue?.textContent).toContain(choices[0])
    expect(queue?.textContent).not.toContain('send_user_message_question_reply')

    await act(() => useCodex.setState({ pendingSends: {}, sessions: { [key]: { ...session, state: applyNotification(state,
      note('item/completed', { item: { type: 'userMessage', id: 'answer', content: input } })),
    } } }))
    expect(host.querySelector('[role="radio"]')).toBeNull()
    const answer = host.querySelector('[data-turn-anchor="answer"]')
    expect(answer?.querySelector('blockquote')?.textContent).toBe(question)
    expect(answer?.querySelector('.qn-sent-response')?.textContent).toBe(choices[0])
    expect(host.textContent).not.toContain('send_user_message_question_reply')
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    transport.dispose()
    useCodex.setState(initial, true)
    useTargets.setState(initialTargets, true)
    vi.unstubAllGlobals()
  }
})

it('切回同一项目的新对话后恢复正文和切走期间读完的图片', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initialState = useCodex.getState()
  const initialTargets = useTargets.getState()
  const targetId = 'local'
  const agent = 'claude'
  const key = sessionKey(targetId, agent)
  const cwd = '/work'
  const threadId = 'existing-thread'
  const transport = new BackendCodexTransport(targetId, agent)
  const rpc = new CodexRpc(transport)
  const history = { id: threadId, cwd, status: { type: 'idle' }, turns: [] } satisfies Pick<Thread, 'id' | 'cwd' | 'status' | 'turns'>
  vi.spyOn(rpc, 'request').mockImplementation(async (method) => method === 'thread/resume'
    ? { thread: history } as Awaited<ReturnType<typeof rpc.request>>
    : { data: [], nextCursor: null })
  const image = new File(['image content'], 'diagram.png', { type: 'image/png' })
  const dataUrl = 'data:image/png;base64,aW1hZ2UgY29udGVudA=='
  let finishReading!: (value: { size: number; dataUrl: string }) => void
  const readImage = vi.spyOn(attachmentIo, 'readImage').mockReturnValue(new Promise((resolve) => { finishReading = resolve }))
  let finishSending!: (accepted: boolean) => void
  const send = vi.fn<typeof initialState.send>()
    .mockImplementationOnce(() => new Promise((resolve) => { finishSending = resolve }))
    .mockImplementation(async (_text, options) => {
      options?.onThreadCreated?.('new-thread')
      useCodex.setState({ currentThreadId: 'new-thread' })
      return true
    })
  useCodex.setState({
    currentTargetId: targetId, currentAgent: agent, currentCwd: cwd, currentThreadId: null, send,
    sessions: { [key]: {
      key, targetId, agent, rpc, transport, state: emptyState(), threadsAwaitingResume: new Set(),
      opened: true, openedConfig: { directory: undefined, claudeSdk: true, accessModes: false },
      opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
    } },
  })
  useTargets.setState({ states: { [targetId]: { id: targetId, state: 'ready' } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const chat = useCodex.getState
  const area = () => host.querySelector('textarea')!
  const type = (text: string) => {
    const input = area()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
    input.setSelectionRange(text.length, text.length)
    input.dispatchEvent(new InputEvent('input', { bubbles: true }))
  }
  const sendButton = () => host.querySelector<HTMLButtonElement>('[aria-label="发送"]')!

  try {
    await act(() => root.render(<TooltipProvider><ChatPanel onConnect={() => {}} onAddTarget={() => {}} /></TooltipProvider>))
    await act(() => type('还没写完\n'))
    await act(() => {
      const paste = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(paste, 'clipboardData', { value: { files: [image], types: ['Files'], getData: () => '' } })
      area().dispatchEvent(paste)
    })
    const draft = area().value
    expect(draft).toContain('还没写完\n[diagram.png]')
    expect(readImage).toHaveBeenCalledOnce()
    await act(() => chat().openThread(threadId, agent))
    expect(chat().currentThreadId).toBe(threadId)
    expect(area().value).toBe('')
    // The chat list learns which composers hold unsent content.
    const newChat = `draft:${JSON.stringify([targetId, cwd])}`
    expect([...useMainDrafts.getState().keys]).toEqual([newChat])
    expect(useMainDrafts.getState().newChatAgents[newChat]).toBe(agent)
    await act(() => finishReading({ dataUrl, size: image.size }))
    await act(() => chat().startDraft(agent))
    expect(area().value).toBe(draft)
    expect(host.querySelector('[aria-label="预览 diagram.png"]')).toBeTruthy()

    await act(() => {
      sendButton().click()
      sendButton().click()
    })
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('还没写完'), expect.objectContaining({
      input: expect.arrayContaining([{ type: 'image', url: dataUrl }]),
    }))
    expect(area().value).toBe('')
    expect(host.querySelector('.qn-composer [aria-label="预览 diagram.png"]')).toBeNull()
    await act(() => chat().setContext(targetId, '/other'))
    expect(area().value).toBe('')
    await act(() => type('别的项目草稿'))
    await act(() => finishSending(false))
    expect(area().value).toBe('别的项目草稿')
    await act(() => chat().setContext(targetId, cwd))
    await act(() => chat().startDraft(agent))
    expect(area().value).toBe(draft)
    await act(() => sendButton().click())
    expect(chat().currentThreadId).toBe('new-thread')
    await act(() => chat().startDraft(agent))
    expect(area().value).toBe('')
    expect([...useMainDrafts.getState().keys]).toEqual([`draft:${JSON.stringify([targetId, '/other'])}`])
    await act(() => chat().setContext(targetId, '/other'))
    expect(area().value).toBe('别的项目草稿')
  } finally {
    await act(() => root.unmount())
    expect(useMainDrafts.getState().keys.size).toBe(0)
    host.remove()
    rpc.dispose()
    transport.dispose()
    readImage.mockRestore()
    useCodex.setState(initialState, true)
    useTargets.setState(initialTargets, true)
    vi.unstubAllGlobals()
  }
})

it.each([false, true])('主聊停止等待后迟到确认只清原稿（继续编辑 %s）', async edit => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useCodex.getState()
  const targets = useTargets.getState()
  const chat = { targetId: 'local', agent: 'codex' as const, threadId: 'slow' }
  const key = sessionKey(chat.targetId, chat.agent)
  const transport = new BackendCodexTransport(chat.targetId, chat.agent)
  const rpc = new CodexRpc(transport)
  const view: ThreadView = { id: chat.threadId, status: 'idle', activeTurnId: null, pendingApprovals: [], items: [] }
  let late!: () => void
  useCodex.setState({
    currentTargetId: chat.targetId, currentAgent: chat.agent, currentCwd: '/work', currentThreadId: chat.threadId,
    send: (_, options) => new Promise(resolve => {
      late = options!.onLateDelivery!
      useCodex.setState({ slowSends: { [pendingSendKey(chat)]: { clientId: 'missing', stop: () => {
        useCodex.setState({ slowSends: {} })
        resolve(false)
      } } } })
    }),
    sessions: { [key]: {
      key, targetId: chat.targetId, agent: chat.agent, rpc, transport, state: { threads: { [view.id]: view } },
      threadsAwaitingResume: new Set(), opened: true, openedConfig: null,
      opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
    } },
  })
  useTargets.setState({ states: { local: { id: 'local', state: 'ready' } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider><ChatPanel onConnect={() => {}} onAddTarget={() => {}} /></TooltipProvider>))
    const area = host.querySelector('textarea')!
    const type = (text: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, text)
      area.dispatchEvent(new InputEvent('input', { bubbles: true }))
    })
    await type('发给目标机')
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click())
    expect(area.value).toBe('')
    await act(() => [...host.querySelectorAll('button')].find(button => button.textContent === '停止等待')!.click())
    expect(area.value).toBe('发给目标机')
    if (edit) await type('新的内容')
    await act(() => late())
    expect(area.value).toBe(edit ? '新的内容' : '')
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    transport.dispose()
    useCodex.setState(initial, true)
    useTargets.setState(targets, true)
    vi.unstubAllGlobals()
  }
})

it.each(['draft', 'running', 'disconnected'] as const)('从主对话快捷标签提交普通文字（%s）', async (initialMode) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initialState = useCodex.getState()
  const initialTargets = useTargets.getState()
  const initialShortcuts = useComposerShortcuts.getState()
  const targetId = 'local'
  const agent = 'codex'
  const key = sessionKey(targetId, agent)
  const transport = new BackendCodexTransport(targetId, agent)
  const rpc = new CodexRpc(transport)
  const body = '用 review 技能检查当前改动\n把结论写出来'
  const view: ThreadView = { id: 'thread', status: 'running', activeTurnId: 'turn', pendingApprovals: [], items: [] }
  let finish!: (accepted: boolean) => void
  const send = vi.fn<typeof initialState.send>().mockImplementation(() => new Promise((resolve) => { finish = resolve }))
  const currentThreadId = initialMode === 'running' ? view.id : null
  useCodex.setState({
    currentTargetId: targetId, currentAgent: agent, currentCwd: '/work', currentThreadId, send,
    sessions: { [key]: {
      key, targetId, agent, rpc, transport, state: { threads: { [view.id]: view } },
      threadsAwaitingResume: new Set(), opened: false, openedConfig: null,
      opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
    } },
  })
  useTargets.setState({ states: { [targetId]: { id: targetId, state: initialMode === 'disconnected' ? 'idle' : 'ready' } } })
  useComposerShortcuts.setState({ shortcuts: [{ id: 'review', name: '检查', text: body, send: true }] })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider><ChatPanel onConnect={() => {}} onAddTarget={() => {}} /></TooltipProvider>))
    const action = initialMode === 'running' ? '排队' : initialMode === 'draft' ? '发送' : '填入文字'
    const shortcut = host.querySelector<HTMLButtonElement>(`button[aria-label="检查 · ${action}"]`)!
    const area = host.querySelector('textarea')!
    await act(() => {
      shortcut.click()
      if (initialMode !== 'disconnected') shortcut.click()
    })
    expect(area.value).toBe(initialMode === 'disconnected' ? body : '')
    if (initialMode === 'disconnected') {
      expect(send).not.toHaveBeenCalled()
      return
    }
    expect(shortcut.disabled).toBe(true)
    expect(send).toHaveBeenCalledExactlyOnceWith(body, expect.objectContaining({ mode: 'queue', input: [
      { type: 'text', text: body, text_elements: [] },
    ] }))
    if (initialMode === 'running') await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, body)
      area.dispatchEvent(new InputEvent('input', { bubbles: true }))
    })
    await act(() => finish(initialMode === 'running'))
    expect(area.value).toBe(body)
    expect(shortcut.disabled).toBe(false)
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    transport.dispose()
    useCodex.setState(initialState, true)
    useTargets.setState(initialTargets, true)
    useComposerShortcuts.setState(initialShortcuts, true)
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('从 %s 的已结束回复创建新对话，当前轮次不可用', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initialState = useCodex.getState()
  const targetId = 'local'
  const key = sessionKey(targetId, agent)
  const transport = new BackendCodexTransport(targetId, agent)
  const rpc = new CodexRpc(transport)
  const forkThread = vi.fn(async () => true)
  const makeTurn = (id: string) => ({
    id, startedAtMs: null, durationMs: null, itemIds: [`${id}-user`, `${id}-reply`],
  })
  const view: ThreadView = {
    id: 'source', status: 'running', activeTurnId: 'active', pendingApprovals: [],
    turns: [makeTurn('past'), makeTurn('active')],
    items: ['past', 'active'].flatMap((id): ItemView[] => [
      { kind: 'user', id: `${id}-user`, text: id },
      { kind: 'agent', id: `${id}-reply`, text: `${id} reply`, streaming: false },
    ]),
  }
  useCodex.setState({
    currentTargetId: targetId, currentAgent: agent, currentCwd: '/work', currentThreadId: 'source', forkThread,
    sessions: { [key]: {
      key, targetId, agent, rpc, transport, state: { threads: { source: view } },
      threadsAwaitingResume: new Set(), opened: false, openedConfig: null,
      opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
    } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const open = (trigger: HTMLElement) => act(() =>
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
  const action = () => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    .find((entry) => entry.textContent?.trim() === '新建对话继续')
  try {
    await act(() => root.render(<TooltipProvider><ChatPanel onConnect={() => {}} onAddTarget={() => {}} /></TooltipProvider>))
    const [past, active] = host.querySelectorAll<HTMLElement>('button[aria-label="更多操作"]')
    await open(active!)
    expect(action()).toBeUndefined()
    await act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    await open(past!)
    expect(action()).toBeDefined()
    await act(() => action()!.click())
    expect(forkThread).toHaveBeenCalledExactlyOnceWith('source', agent, 'past')
    // 再回复另一条时替换，输入框获得焦点，可取消。
    const replies = host.querySelectorAll<HTMLButtonElement>('button[aria-label="回复这条消息"]')
    expect(replies).toHaveLength(2)
    const drafts = () => [...host.querySelectorAll('button[aria-label="取消回复"]')].map((button) => button.parentElement!.textContent)
    await act(() => replies[0]!.click())
    expect(drafts()).toEqual(['回复past reply'])
    await act(() => replies[1]!.click())
    expect(drafts()).toEqual(['回复active reply'])
    await act(() => vi.waitFor(() => expect(document.activeElement?.matches('textarea[aria-label^="和 "]')).toBe(true)))
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="取消回复"]')!.click())
    expect(drafts()).toEqual([])
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    transport.dispose()
    useCodex.setState(initialState, true)
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('%s 主聊和侧聊在各自顶栏打开查找，关闭后不占行', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useCodex.getState()
  const targetId = 'local'
  const key = sessionKey(targetId, agent)
  const transport = new BackendCodexTransport(targetId, agent, { send: vi.fn(), onRecv: () => () => {} })
  const rpc = new CodexRpc(transport)
  const thread = (id: string): ThreadView => ({
    id, status: 'idle', activeTurnId: null, pendingApprovals: [], items: [{ id: 'question', kind: 'user', text: id }],
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    useCodex.setState({
      currentTargetId: targetId, currentAgent: agent, currentCwd: '/work', currentThreadId: 'front',
      sessions: { [key]: {
        key, targetId, agent, rpc, transport, state: { threads: { front: thread('front'), side: thread('side') } },
        threadsAwaitingResume: new Set(), opened: true, openedConfig: null,
        opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
      } },
    })
    useCodex.setState({ sideChats: { [currentChatKey(useCodex.getState())]: {
      targetId, agent, cwd: '/work', parentThreadId: 'front', threadId: 'side',
      open: true, busy: false, expired: false, draft: '', draftId: Symbol(), firstMessage: '', annotations: [], error: null,
    } } })
    await act(() => root.render(
      <TooltipProvider><ChatPanel onConnect={vi.fn()} onAddTarget={vi.fn()} /><SideChat /></TooltipProvider>,
    ))
    const buttons = host.querySelectorAll<HTMLButtonElement>('.qn-chat-tools > button[aria-label="查找对话正文"]')
    expect(buttons).toHaveLength(2)
    expect(host.querySelector('.qn-chat-tools button[aria-label="在终端中继续"]')).toBeNull()
    expect(buttons[0]!.nextElementSibling?.getAttribute('aria-label')).toBe('对话操作')
    expect(host.querySelector('.qn-chat-find')).toBeNull()
    for (const button of buttons) {
      await act(() => button.click())
      const input = button.closest('[data-chat-find-scope]')!.querySelector<HTMLInputElement>('.qn-chat-find input')!
      expect(document.activeElement).toBe(input)
      expect(host.querySelectorAll('.qn-chat-find')).toHaveLength(1)
      expect(button.getAttribute('aria-expanded')).toBe('true')
      await act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      expect(document.activeElement).toBe(button)
      expect(host.querySelector('.qn-chat-find')).toBeNull()
      await act(() => { button.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true })) })
      expect(button.getAttribute('aria-expanded')).toBe('true')
      await act(() => button.click())
      expect(host.querySelector('.qn-chat-find')).toBeNull()
    }
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    transport.dispose()
    useCodex.setState(initial, true)
    vi.unstubAllGlobals()
  }
})

it('主对话和侧聊根据思考、等待输入和子代理运行更新进度', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initialState = useCodex.getState()
  const initialTargets = useTargets.getState()
  const targetId = 'local'
  const key = sessionKey(targetId, 'codex')
  const transport = new BackendCodexTransport(targetId)
  const rpc = new CodexRpc(transport)
  const makeThread = (id: string): ThreadView => ({
    id, status: 'running', activeTurnId: 'turn', pendingApprovals: [], items: [{ kind: 'user', id: 'ask', text: 'hello' }],
    turns: [{ id: 'turn', observedStartAtMs: Date.now() - 60_000, startedAtMs: null, durationMs: null, itemIds: ['ask'] }],
  })
  useTargets.setState({ states: { [targetId]: { id: targetId, state: 'ready' } } })
  useCodex.setState({
    currentTargetId: targetId, currentAgent: 'codex', currentCwd: '/work', currentThreadId: 'front',
    sessions: { [key]: {
      key, targetId, agent: 'codex', rpc, transport,
      state: { threads: { front: makeThread('front'), side: makeThread('side') } },
      threadsAwaitingResume: new Set(), opened: true, openedConfig: { directory: undefined, accessModes: true, threadRecovery: true },
      opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
    } },
  })
  useCodex.setState({ sideChats: { [currentChatKey(useCodex.getState())]: {
    targetId, agent: 'codex', cwd: '/work', parentThreadId: 'front', threadId: 'side',
    open: true, busy: false, expired: false, draft: '', draftId: Symbol(), firstMessage: '', annotations: [], error: null,
  } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const update = (notification: (threadId: string) => Parameters<typeof applyNotification>[1]) =>
    act(() => useCodex.setState((state) => {
      const session = state.sessions[key]!
      const next = applyNotification(applyNotification(session.state, notification('front')), notification('side'))
      return { sessions: { ...state.sessions, [key]: { ...session, state: next } } }
    }))
  const expectProgress = (...messages: string[]) => {
    for (const selector of ['main', 'aside[aria-label="侧边对话"]']) {
      const rows = host.querySelector(selector)!.querySelectorAll('.qn-message-activity')
      // 进度行末尾会接本轮已用时（「正在处理…3s」），比对文案时去掉这段。
      const progress = Array.from(rows, (row) => row.textContent?.replace(/\d+[hms].*$/u, ''))
        .filter((text) => text?.endsWith('…'))
      expect(progress, selector).toEqual(messages)
    }
  }

  try {
    await act(() => root.render(
      <TooltipProvider><ChatPanel onConnect={() => {}} onAddTarget={() => {}} /><SideChat /></TooltipProvider>,
    ))
    expectProgress()
    expect(host.textContent?.match(/正在等待 Codex 首次响应/g)).toHaveLength(2)
    expect(host.textContent?.match(/重新连接并重试/g)).toHaveLength(1)
    expect(host.textContent?.match(/创建分支重试/g)).toHaveLength(1)

    await update((threadId) => ({ method: 'item/reasoning/summaryTextDelta', params: {
      threadId, turnId: 'turn', itemId: 'reasoning', summaryIndex: 0, delta: '分析请求',
    } }))
    expectProgress('正在思考…')
    expect(host.textContent).not.toContain('正在等待 Codex 首次响应')
    expect(host.textContent).not.toContain('重新连接并重试')

    const setProgressAt = (lastProgressAtMs: number) => act(() => useCodex.setState((state) => {
      const session = state.sessions[key]!
      const threads = Object.fromEntries(Object.entries(session.state.threads).map(([id, view]) => [id, { ...view, lastProgressAtMs }]))
      return { sessions: { ...state.sessions, [key]: { ...session, state: { threads } } } }
    }))
    await setProgressAt(Date.now() - 6 * 60_000)
    expect(host.textContent?.match(/已 6 分钟没有新进展，可继续等待或停止本轮/g)).toHaveLength(2)
    await setProgressAt(Date.now())
    expect(host.textContent).not.toContain('没有新进展')

    await update((threadId) => ({ method: 'thread/status/changed', params: {
      threadId, status: { type: 'active', activeFlags: ['waitingOnUserInput'] },
    } }))
    expectProgress('正在思考…', '等待输入…')

    await update((threadId) => ({ method: 'thread/status/changed', params: {
      threadId, status: { type: 'active', activeFlags: [] },
    } }))
    await update((threadId) => ({ method: 'item/completed', params: {
      threadId, turnId: 'turn', completedAtMs: 1,
      item: { type: 'reasoning', id: 'reasoning', summary: ['分析请求'], content: [] },
    } }))
    expectProgress('正在处理…')

    const { sessions } = useCodex.getState()
    const expectRunning = async (text: string, ...ids: string[]) => {
      await act(() => useCodex.setState((state) => {
        const session = state.sessions[key]!
        const items = ids.map((id): ItemView => id === 'reply' ? { kind: 'agent', id, text: '先检查。', streaming: false }
          : { kind: 'command', id, command: `pnpm ${id}`, output: '', status: id === 'test' ? 'inProgress' : 'completed' })
        const threads = Object.fromEntries(Object.entries(session.state.threads).map(([id, view]) => (
          [id, { ...view, items, turns: view.turns!.map((turn) => ({ ...turn, itemIds: ids })) }])))
        return { sessions: { ...state.sessions, [key]: { ...session, state: { threads } } } }
      }))
      for (const selector of ['main', 'aside[aria-label="侧边对话"]']) {
        const row = [...host.querySelector(selector)!.querySelectorAll('.qn-message-activity')].at(-1)
        expect(row?.textContent?.replace(/\d+[hms].*$/u, ''), selector).toBe(text)
      }
    }
    // 命令单独成行时运行状态不再重复，收进工具组后才由它显示。
    await expectRunning('正在处理…', 'reply', 'test')
    await expectRunning('正在运行pnpm test', 'reply', 'lint', 'test')
    await act(() => useCodex.setState({ sessions }))

    await update((threadId) => ({ method: 'error', params: {
      threadId, turnId: 'turn', willRetry: true,
      error: { message: 'Selected model is at capacity', additionalDetails: null, codexErrorInfo: null, misalignment: null },
    } }))
    expect(host.textContent?.match(/正在自动重试/g)).toHaveLength(2)
    await update((threadId) => ({ method: 'thread/started', params: {
      thread: { id: `${threadId}-child`, parentThreadId: threadId, status: { type: 'active', activeFlags: [] } } as unknown as Thread,
    } }))
    await update((threadId) => ({ method: 'turn/completed', params: {
      threadId, turn: { id: 'turn', status: 'interrupted', items: [], itemsView: 'full',
        error: null, startedAt: null, completedAt: null, durationMs: null, rootTurnId: null },
    } }))
    expectProgress('子代理仍在处理…')
    expect(host.querySelector('main')?.textContent).toContain('本轮已中断')
    expect(host.querySelector('aside[aria-label="侧边对话"]')?.textContent).toContain('本轮已中断')
    expect(host.textContent?.match(/中断前的错误/g)).toHaveLength(2)

    await update((threadId) => ({ method: 'thread/closed', params: { threadId: `${threadId}-child` } }))
    expectProgress()
    expect(host.querySelector('main')?.textContent).toContain('本轮已中断')

    await act(() => useCodex.setState(({ sessions }) => {
      const session = sessions[key]!
      const threads = Object.fromEntries(['front', 'side'].map((id) => [id, {
        ...session.state.threads[id]!, backgroundTasks: [
          { id: 'build', type: 'local_bash', description: id + '-build' },
          { id: 'check', type: 'local_bash', description: id + '-check' },
        ],
      }]))
      return { refreshBackgroundTasks: vi.fn(), sessions: { [key]: { ...session, state: { threads },
        openedConfig: { directory: undefined, accessModes: true, backgroundTasks: true } } } }
    }))
    expectProgress()
    for (const [selector, id] of [['main', 'front'], ['aside[aria-label="侧边对话"]', 'side']] as const) {
      const panel = host.querySelector(selector)!
      const tasks = panel.querySelector('section[aria-label="后台任务"]')!
      expect(tasks.textContent).toBe('后台任务（2）')
      await act(() => tasks.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click())
      expect(tasks.querySelectorAll('li')).toHaveLength(2)
      expect(tasks.textContent).toContain(id + '-build')
      expect(tasks.textContent).toContain(id + '-check')
      expect(panel.textContent).not.toContain('后台任务仍在运行')
    }
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    transport.dispose()
    useCodex.setState(initialState, true)
    useTargets.setState(initialTargets, true)
    vi.unstubAllGlobals()
  }
})

it('renders a cold Codex preview only while opening its own conversation', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const previous = useCodex.getState()
  const targets = useTargets.getState()
  const transport = new BackendCodexTransport('local')
  const rpc = new CodexRpc(transport)
  const preview: ThreadView = {
    id: 'cold', status: 'idle', pendingApprovals: [], activeTurnId: null,
    items: [{ id: 'answer', kind: 'agent', text: 'Latest saved reply', streaming: false }],
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    useTargets.setState({ states: { local: { id: 'local', state: 'ready' } } })
    useCodex.setState({
      currentTargetId: 'local', currentAgent: 'codex', currentCwd: '/work', currentThreadId: 'cold',
      openingThread: { targetId: 'local', agent: 'codex', threadId: 'cold', excerpt: 'List excerpt' },
    })
    await act(() => root.render(<TooltipProvider><ChatPanel onConnect={() => {}} onAddTarget={() => {}} /></TooltipProvider>))
    expect(host.textContent).toContain('List excerpt')
    expect(host.textContent).not.toContain('对话暂无消息')
    const session = sessionKey('local', 'codex')
    await act(() => useCodex.setState(s => ({
      openingThread: { ...s.openingThread!, hideStale: true },
      sessions: { ...s.sessions, [session]: {
        key: session, targetId: 'local', agent: 'codex', rpc, transport, state: { threads: { cold: preview } },
        threadsAwaitingResume: new Set(), opened: false, openedConfig: null,
        opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
      } },
    })))
    expect(host.textContent).not.toContain('Latest saved reply')
    expect(host.textContent).toContain('List excerpt')
    await act(() => useCodex.setState({ sessions: previous.sessions,
      openingThread: { targetId: 'local', agent: 'codex', threadId: 'cold', preview },
    }))
    expect(host.textContent).not.toContain('List excerpt')
    expect(host.textContent).toContain('Latest saved reply')
    expect(host.textContent).toContain('正在加载对话历史')
    await act(() => useCodex.setState({ currentThreadId: 'different' }))
    expect(host.textContent).not.toContain('Latest saved reply')
  } finally {
    await act(() => root.unmount())
    rpc.dispose()
    transport.dispose()
    host.remove()
    useCodex.setState(previous, true)
    useTargets.setState(targets, true)
    vi.unstubAllGlobals()
  }
})

it('后台会话和隐藏的主聊、侧聊收到增量时不重绘，恢复显示时追上最新正文', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initialState = useCodex.getState()
  const targetId = 'local'
  const key = sessionKey(targetId, 'codex')
  const transport = new BackendCodexTransport(targetId)
  const rpc = new CodexRpc(transport)
  const makeThread = (id: string): ThreadView => ({
    id, status: 'running', activeTurnId: 'turn', pendingApprovals: [],
    items: [{ id: 'reply', kind: 'agent', text: '输出', streaming: true }],
  })
  useCodex.setState({
    currentTargetId: targetId, currentAgent: 'codex', currentCwd: '/work', currentThreadId: 'front',
    sessions: { [key]: {
      key, targetId, agent: 'codex', rpc, transport,
      state: { threads: { front: makeThread('front'), back: makeThread('back'), side: makeThread('side') } },
      threadsAwaitingResume: new Set(), opened: false, openedConfig: null,
      opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
    } },
  })
  useCodex.setState({ sideChats: { [currentChatKey(useCodex.getState())]: {
    targetId, agent: 'codex', cwd: '/work', parentThreadId: 'front', threadId: 'side',
    open: true, busy: false, expired: false, draft: '', draftId: Symbol(), firstMessage: '', annotations: [], error: null,
  } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const mainRender = vi.fn()
  const sideRender = vi.fn()
  const append = (threadId: string, delta: string) => act(() => useCodex.setState((state) => {
    const session = state.sessions[key]!
    const next = applyNotification(session.state, {
      method: 'item/agentMessage/delta', params: { threadId, turnId: 'turn', itemId: 'reply', delta },
    })
    return { sessions: { ...state.sessions, [key]: { ...session, state: next } } }
  }))
  const render = (visible = true) => act(() => root.render(
    <TooltipProvider>
      <Profiler id="main" onRender={mainRender}><ChatPanel visible={visible} onConnect={() => {}} onAddTarget={() => {}} /></Profiler>
      <Profiler id="side" onRender={sideRender}><SideChat visible={visible} /></Profiler>
    </TooltipProvider>,
  ))

  try {
    await render()
    mainRender.mockClear()
    sideRender.mockClear()

    await append('back', '后台增量')
    expect(useCodex.getState().sessions[key]?.state.threads.back?.items[0]).toMatchObject({ text: '输出后台增量' })
    expect(mainRender).not.toHaveBeenCalled()
    expect(sideRender).not.toHaveBeenCalled()

    await append('front', '主对话增量')
    expect(host.querySelector('main')?.textContent).toContain('输出主对话增量')
    expect(sideRender).not.toHaveBeenCalled()
    mainRender.mockClear()

    await append('side', '侧边对话增量')
    expect(host.querySelector('aside[aria-label="侧边对话"]')?.textContent).toContain('输出侧边对话增量')
    expect(host.querySelector('.qn-streaming')).toBeNull()
    expect(mainRender).not.toHaveBeenCalled()

    await render(false)
    mainRender.mockClear()
    sideRender.mockClear()
    await append('front', '隐藏的主聊内容')
    await append('side', '隐藏的侧聊内容')
    expect(mainRender).not.toHaveBeenCalled()
    expect(sideRender).not.toHaveBeenCalled()
    expect(host.textContent).not.toContain('隐藏的主聊内容')
    expect(host.textContent).not.toContain('隐藏的侧聊内容')
    await render()
    expect(host.querySelector('main')?.textContent).toContain('隐藏的主聊内容')
    expect(host.querySelector('aside[aria-label="侧边对话"]')?.textContent).toContain('隐藏的侧聊内容')

    await act(() => useCodex.setState((state) => {
      const session = state.sessions[key]!
      const child: ThreadView = {
        ...makeThread('child'),
        subagent: { parentThreadId: 'front', name: '检查助手', role: '', model: '', task: '**检查边界**\n\n- 查看 `src/chat.ts`' },
      }
      const other: ThreadView = {
        ...makeThread('other'),
        subagent: { parentThreadId: 'front', name: '构建助手', role: '', model: '', task: '' },
      }
      const next = { threads: { ...session.state.threads, child, other } }
      return { sessions: { ...state.sessions, [key]: { ...session, state: next } } }
    }))
    const subagentButton = host.querySelector<HTMLButtonElement>('button[aria-label="子代理"]')
    expect(subagentButton?.textContent).toContain('2')
    expect(subagentButton?.querySelector('svg.lucide-bot')).toBeTruthy()
    await act(() => subagentButton?.click())
    const details = document.querySelector('[aria-label="子代理详情"]')
    expect(details?.querySelector('strong')?.textContent).toBe('检查边界')
    expect(details?.querySelector('ul li code')?.textContent).toBe('src/chat.ts')
    const rows = document.querySelectorAll<HTMLButtonElement>('[aria-label="子代理列表"] button')
    const icons = [...rows].map((row) => row.querySelector('svg')?.getAttribute('class'))
    expect(new Set(icons.filter(Boolean)).size).toBe(2)
    await act(() => rows[1]?.click())
    expect(document.querySelector('[aria-label="子代理详情"] svg')?.getAttribute('class')).toBe(icons[1])

    await act(() => useCodex.setState((state) => {
      const session = state.sessions[key]!
      const side = session.state.threads.side!
      const items: ItemView[] = ['child', 'other'].map((threadId) => ({
        kind: 'subagent', id: `side-${threadId}`, title: '启动子代理', status: '调用已返回', detail: '',
        agents: [{ threadId: `side-${threadId}`, label: '', status: '运行中', result: '' }],
      }))
      const next = { threads: { ...session.state.threads, side: { ...side, items } } }
      return { sessions: { ...state.sessions, [key]: { ...session, state: next } } }
    }))
    const sideRows = host.querySelectorAll('aside[aria-label="侧边对话"] button[aria-haspopup="dialog"].qn-message-activity')
    const sideIcons = [...sideRows].map((row) => row.querySelector('svg')?.getAttribute('class'))
    expect(new Set(sideIcons.filter(Boolean)).size).toBe(2)
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    transport.dispose()
    useCodex.setState(initialState, true)
    vi.unstubAllGlobals()
  }
})

it.each([null, 'existing-thread'])('发送纯文本后仍可继续输入（会话 %s）', async (threadId) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initialState = useCodex.getState()
  const send = vi.fn<typeof initialState.send>(async (_text, options) => {
    if (!useCodex.getState().currentThreadId) {
      options?.onThreadCreated?.('new-thread')
      useCodex.setState({ currentThreadId: 'new-thread' })
    }
    return true
  })
  useCodex.setState({ currentTargetId: 'local', currentThreadId: threadId, send })
  const host = document.body.appendChild(document.createElement('div'))
  const onCaughtError = vi.fn()
  const root = createRoot(host, { onCaughtError })

  const typeMessage = (text: string) => act(() => {
    const input = host.querySelector('textarea')!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new InputEvent('input', { bubbles: true }))
  })

  try {
    await act(() => root.render(
      <RenderBoundary fallback={<p>桌面界面显示异常</p>}>
        <TooltipProvider>
          <ChatPanel onConnect={() => {}} onAddTarget={() => {}} />
        </TooltipProvider>
      </RenderBoundary>,
    ))
    expect(host.querySelector('button[aria-label="子代理"]')).toBeNull()
    await typeMessage('第一条消息')
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click())

    expect(send).toHaveBeenCalledExactlyOnceWith('第一条消息', expect.objectContaining({
      input: [{ type: 'text', text: '第一条消息', text_elements: [] }],
    }))
    expect(onCaughtError).not.toHaveBeenCalled()
    expect(host.querySelector('textarea')?.value).toBe('')
    await typeMessage('下一条消息')
    expect(host.querySelector('textarea')?.value).toBe('下一条消息')

    await typeMessage('/help')
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click())
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('/compact')
    expect(send).toHaveBeenCalledTimes(1)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(initialState, true)
    vi.unstubAllGlobals()
  }
})

it('划词批注点「发送」后连同草稿立即发出，并清空草稿', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initialState = useCodex.getState()
  const send = vi.fn<typeof initialState.send>().mockResolvedValue(true)
  const key = sessionKey('local', 'codex')
  const transport = new BackendCodexTransport('local', 'codex')
  const view: ThreadView = { id: 'thread', status: 'idle', activeTurnId: null, pendingApprovals: [],
    items: [{ id: 'reply', kind: 'agent', text: '要批注的回复', streaming: false }] }
  useCodex.setState({
    currentTargetId: 'local', currentAgent: 'codex', currentCwd: '/work', currentThreadId: view.id, send,
    sessions: { [key]: {
      key, targetId: 'local', agent: 'codex', rpc: new CodexRpc(transport), transport, state: { threads: { [view.id]: view } },
      threadsAwaitingResume: new Set(), opened: false, openedConfig: null,
      opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
    } },
  })
  const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [new DOMRect(30, 300, 150, 18)] })
  const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(800)
  const height = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(600)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const type = (input: HTMLTextAreaElement, text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new InputEvent('input', { bubbles: true }))
  })
  const popup = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('[data-qn-selection] button')]
    .find((button) => button.textContent?.trim().startsWith(label))!
  try {
    await act(() => root.render(<TooltipProvider><ChatPanel onConnect={() => {}} onAddTarget={() => {}} /></TooltipProvider>))
    const composer = host.querySelector<HTMLTextAreaElement>('.qn-vt-composer textarea')!
    await type(composer, '补充说明')
    const reply = host.querySelector('[data-chat-item="reply"]')!
    for (let element: Element | null = reply; element && !element.matches('.qn-chat-selection'); element = element.parentElement) {
      (element as HTMLElement).style.overflow = 'visible'
    }
    const source = [...reply.querySelectorAll<HTMLElement>('.qn-markdown *')].find((element) => element.textContent === '要批注的回复')!
    const range = document.createRange()
    range.selectNodeContents(source)
    document.getSelection()!.removeAllRanges()
    document.getSelection()!.addRange(range)
    await act(() => source.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))
    await act(() => popup('批注').click())
    await type(host.querySelector<HTMLTextAreaElement>('[data-qn-selection] textarea')!, '请解释')
    await act(() => popup('发送').click())
    expect(send).toHaveBeenCalledOnce()
    const message = send.mock.calls[0]![0]
    for (const part of ['要批注的回复', '请解释', '补充说明']) expect(message).toContain(part)
    expect(composer.value).toBe('')
    expect(host.querySelector('[data-qn-selection]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    width.mockRestore()
    height.mockRestore()
    if (rangeRects) Object.defineProperty(Range.prototype, 'getClientRects', rangeRects)
    else Reflect.deleteProperty(Range.prototype, 'getClientRects')
    useCodex.setState(initialState, true)
    vi.unstubAllGlobals()
  }
})

it('手输已加载的技能会发送 skill 输入，未知名称和路径保留在正文里', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initialState = useCodex.getState()
  const initialSkills = useSkills.getState()
  const send = vi.fn<typeof initialState.send>().mockResolvedValue(true)
  const targetId = 'local'
  const cwd = '/work'
  const agent = 'codex'
  const key = sessionKey(targetId, agent)
  const transport = new BackendCodexTransport(targetId, agent)
  const rpc = new CodexRpc(transport)
  const skill = { id: 'skill:review', kind: 'skill' as const, name: 'review', description: '检查', path: '/skills/review/SKILL.md' }
  const view: ThreadView = { id: 'thread', status: 'running', activeTurnId: 'turn', pendingApprovals: [], items: [] }
  useCodex.setState({
    currentTargetId: targetId, currentAgent: agent, currentCwd: cwd, currentThreadId: view.id, send,
    sessions: { [key]: {
      key, targetId, agent, rpc, transport, state: { threads: { [view.id]: view } },
      threadsAwaitingResume: new Set(), opened: false, openedConfig: null,
      opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
    } },
  })
  useSkills.setState({ lists: { [skillsKey(targetId, agent, cwd)]: { items: [skill], loading: false, error: null } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const body = '检查 /review /tmp/review 和 /reviewer'
  try {
    await act(() => root.render(<TooltipProvider><ChatPanel onConnect={() => {}} onAddTarget={() => {}} /></TooltipProvider>))
    const area = host.querySelector('textarea')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, body)
      area.dispatchEvent(new InputEvent('input', { bubbles: true }))
    })
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="排队"]')
    expect(button).not.toBeNull()
    await act(() => button!.click())
    expect(send).toHaveBeenCalledExactlyOnceWith(body, expect.objectContaining({
      mode: 'queue', input: [
        { type: 'skill', name: skill.name, path: skill.path },
        { type: 'text', text: body, text_elements: [] },
      ],
    }))
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    transport.dispose()
    useCodex.setState(initialState, true)
    useSkills.setState(initialSkills, true)
    vi.unstubAllGlobals()
  }
})

it('主聊和侧聊只在各自的输入框内接收拖入的文件', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] })
  const initial = useCodex.getState()
  const initialTargets = useTargets.getState()
  const upload = vi.spyOn(attachmentIo, 'uploadToTarget').mockResolvedValue('/uploads/report.txt')
  useCodex.setState({
    currentTargetId: 'remote', currentAgent: 'codex', currentThreadId: 'parent', currentCwd: '/work', sideChats: {},
  })
  useTargets.setState({ targets: [], states: { remote: { id: 'remote', state: 'ready' } } })
  useCodex.getState().openSideChat()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const file = new File(['report'], 'report.txt', { type: 'text/plain' })
  const hint = '松开以添加图片或文件'
  const drag = (target: Element, eventName: string) => {
    const event = new Event(eventName, { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'dataTransfer', {
      value: { types: ['Files'], files: eventName === 'drop' ? [file] : [], dropEffect: 'none' },
    })
    target.dispatchEvent(event)
    return event.defaultPrevented
  }
  try {
    await act(() => root.render(
      <TooltipProvider><ChatPanel onConnect={() => {}} onAddTarget={() => {}} /><SideChat /></TooltipProvider>,
    ))
    const main = host.querySelector('main')!
    const side = host.querySelector('aside[aria-label="侧边对话"]')!
    const mainEditor = main.querySelector('.cm-content')!
    const sideSurface = side.querySelector('.qn-composer-surface')!
    const sideEditor = sideSurface.querySelector('.cm-content')!
    const sideToolbar = sideSurface.querySelector('button[aria-label="添加附件"]')!

    await act(() => {
      for (const outside of [main, mainEditor.closest('.qn-composer-surface')!.parentElement!, side.querySelector('header')!]) {
        expect(drag(outside, 'dragenter')).toBe(false)
        expect(drag(outside, 'dragover')).toBe(false)
        drag(outside, 'drop')
      }
    })
    expect(host.textContent).not.toContain(hint)
    expect(upload).not.toHaveBeenCalled()

    await act(() => { drag(mainEditor, 'dragenter') })
    expect(mainEditor.closest('.qn-composer-surface')?.textContent).toContain(hint)
    expect(side.textContent).not.toContain(hint)
    await act(() => { drag(mainEditor, 'dragleave') })
    expect(main.textContent).not.toContain(hint)
    await act(() => {
      drag(mainEditor, 'dragenter')
      expect(drag(mainEditor, 'dragover')).toBe(true)
      expect(drag(mainEditor, 'drop')).toBe(true)
    })
    expect(upload).toHaveBeenCalledExactlyOnceWith('remote', file)
    expect(main.querySelector('textarea')?.value).toBe('[report.txt]')
    expect(side.querySelector('textarea')?.value).toBe('')

    await act(() => {
      drag(sideEditor, 'dragenter')
      drag(sideToolbar, 'dragenter')
      drag(sideEditor, 'dragleave')
    })
    expect(sideSurface.textContent).toContain(hint)
    await act(() => { drag(sideToolbar, 'drop') })
    expect(upload).toHaveBeenCalledTimes(2)
    expect(side.querySelector('textarea')?.value).toBe('[report.txt]')
    expect(host.textContent).not.toContain(hint)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(initial, true)
    useTargets.setState(initialTargets, true)
    upload.mockRestore()
    if (rangeRects) Object.defineProperty(Range.prototype, 'getClientRects', rangeRects)
    else Reflect.deleteProperty(Range.prototype, 'getClientRects')
    vi.unstubAllGlobals()
  }
})

it.each(['paste', 'drop', 'picker'])('图片占位可以预览且随附件单独发送（%s）', async (source) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const decodeImage = vi.fn().mockRejectedValue(new Error('jsdom 不解码图片'))
  vi.stubGlobal('createImageBitmap', decodeImage)
  const initialState = useCodex.getState()
  const initialTargets = useTargets.getState()
  const open = vi.fn()
  const stopListening = subscribeOpen(open)
  const localPath = '/tmp/report-to-remove.log'
  useTargets.setState({ targets: [{ id: 'local', kind: 'local', name: '本机' }] })
  vi.stubGlobal('qn', { pathForFile: () => localPath, requestPort: vi.fn() })
  const send = vi.fn<typeof initialState.send>().mockResolvedValue(true)
  useCodex.setState({ currentTargetId: 'local', currentAgent: 'codex', currentThreadId: null, send })
  const dialogPrototype = HTMLDialogElement.prototype
  const dialogMethods = Object.getOwnPropertyDescriptors(dialogPrototype)
  const showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true })
  Object.defineProperties(dialogPrototype, {
    showModal: { configurable: true, value: showModal },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(
      <TooltipProvider>
        <ChatPanel onConnect={() => {}} onAddTarget={() => {}} />
      </TooltipProvider>,
    ))
    const area = host.querySelector('textarea')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, '看这图 [其他.png]')
      area.dispatchEvent(new InputEvent('input', { bubbles: true }))
    })
    area.setSelectionRange(1, 2)
    const files = [new File(['image content'], 'image.png', { type: 'image/png' })]
    if (source === 'drop') files.push(new File(['second image'], 'remove.png', { type: 'image/png' }))
    if (source === 'picker') files.push(new File(['report'], 'report.log', { type: 'text/plain' }))

    await act(async () => {
      if (source === 'picker') {
        const picker = host.querySelector<HTMLInputElement>('input[type=file]')!
        Object.defineProperty(picker, 'files', { value: files })
        picker.dispatchEvent(new Event('change', { bubbles: true }))
      } else {
        const event = new Event(source, { bubbles: true, cancelable: true })
        const transfer = { files, types: ['Files'], getData: () => '' }
        Object.defineProperty(event, source === 'paste' ? 'clipboardData' : 'dataTransfer', { value: transfer })
        area.dispatchEvent(event)
      }
      await vi.waitFor(() => expect(decodeImage).toHaveBeenCalledTimes(source === 'drop' ? 2 : 1))
    })

    if (source === 'picker') {
      const fileLink = host.querySelector<HTMLElement>('[role="button"][aria-label="打开附件 report.log"]')!
      expect(fileLink.dataset.inlineCode).toBe('[report.log]')
      expect(fileLink.classList.contains('qn-composer-attachment-reference')).toBe(true)
      expect(fileLink.classList.contains('qn-composer-image-reference')).toBe(false)
      expect(fileLink.querySelector('svg.lucide-file-text.qn-reference-icon')).not.toBeNull()
      await act(() => fileLink.click())
      expect(open).toHaveBeenCalledWith({ kind: 'file', targetId: 'local', path: localPath })
    }
    if (source !== 'paste') {
      const removedName = source === 'drop' ? 'remove.png' : 'report.log'
      const start = area.value.indexOf(`[${removedName}]`)
      const end = start + removedName.length + 2
      expect(start).toBeGreaterThan(0)
      expect(host.querySelector(`[aria-label="移除 ${removedName}"]`)).not.toBeNull()
      area.setSelectionRange(end, end)
      await act(() => area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true })))
      expect([area.selectionStart, area.selectionEnd]).toEqual([start, end])
      // jsdom 不执行按键的原生文字删除，按展开后的选区模拟输入事件。
      await act(() => {
        area.setRangeText('', start, end + 1, 'end')
        area.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
      })
      expect(host.querySelector(`[aria-label="移除 ${removedName}"]`)).toBeNull()
    }

    expect(area.value).toBe('看 [image.png] 图 [其他.png]')
    expect(area.selectionStart).toBe('看 [image.png] '.length)
    expect(document.activeElement).toBe(area)
    expect(host.querySelectorAll('[aria-label="移除 image.png"]')).toHaveLength(1)
    const highlighted = host.querySelectorAll<HTMLElement>('[data-inline-code]')
    expect([...highlighted].map((node) => node.dataset.inlineCode)).toEqual(['[image.png]'])
    expect(highlighted[0]?.parentElement?.textContent).toBe(area.value)

    const token = host.querySelector<HTMLElement>('[role="button"][aria-label="预览 image.png"]')!
    expect(token.querySelector('svg.lucide-image.qn-reference-icon')).not.toBeNull()
    expect(token.querySelector<HTMLElement>('[data-label]')?.dataset.label).toBe('image.png')
    await act(() => area.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })))
    const initialText = area.value
    const input = (value: string, isComposing: boolean) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, value)
      area.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing }))
    })
    await input(initialText + 'yan', true)
    expect(host.querySelector('.qn-composer-image-reference')).toBe(token)
    expect(area.closest('[data-composing="true"]')).not.toBeNull()
    await act(() => area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true })))
    expect(send).not.toHaveBeenCalled()
    await act(() => area.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })))
    await input(initialText, false)
    expect(host.querySelector('.qn-composer-image-reference')).toBe(token)
    expect(area.closest('[data-composing]')).toBeNull()
    await act(() => token.click())
    const dialog = host.querySelector<HTMLDialogElement>('dialog[open][aria-label="图片预览 image.png"]')!
    expect(dialog.querySelector('[aria-label="切换图片"]')).toBeNull()
    await act(() => dialog.querySelector<HTMLButtonElement>('[aria-label="关闭图片预览"]')!.click())
    await act(() => token.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(showModal).toHaveBeenCalledTimes(2)
    await act(() => host.querySelector<HTMLButtonElement>('dialog[open] [aria-label="关闭图片预览"]')!.click())
    expect(send).not.toHaveBeenCalled()

    const image = { type: 'image', url: 'data:image/png;base64,aW1hZ2UgY29udGVudA==' }
    const secondImage = { type: 'image', url: 'data:image/png;base64,c2Vjb25kIGltYWdl' }
    if (source === 'paste') {
      // 连续粘贴同名图片时，显示两个分隔的标签，并且每个标签都定位到对应图片。
      await act(async () => {
        const event = new Event('paste', { bubbles: true, cancelable: true })
        Object.defineProperty(event, 'clipboardData', { value: {
          files: [new File(['second image'], 'image.png', { type: 'image/png' })], getData: () => '', types: ['Files'],
        } })
        area.focus()
        area.setSelectionRange('看 [image.png] '.length, '看 [image.png] '.length)
        area.dispatchEvent(event)
        await vi.waitFor(() => expect(decodeImage).toHaveBeenCalledTimes(2))
      })
      expect(area.value).toBe('看 [image.png] [image-2.png] 图 [其他.png]')
      expect(area.selectionStart).toBe('看 [image.png] [image-2.png] '.length)
      expect([...host.querySelectorAll('.qn-composer-image-reference')].map((node) => node.textContent))
        .toEqual(['[image.png]', '[image-2.png]'])
      await act(() => host.querySelector<HTMLElement>('[aria-label="预览 image-2.png"]')!.click())
      expect(host.querySelector('dialog[open] [aria-label="图片位置"]')?.textContent).toBe('2 / 2')
      expect(host.querySelector('dialog[open] img')?.getAttribute('src')).toBe(secondImage.url)
      await act(() => host.querySelector('dialog[open]')!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowLeft' })))
      expect(host.querySelector('dialog[open] img')?.getAttribute('src')).toBe(image.url)
      await act(() => host.querySelector<HTMLButtonElement>('dialog[open] [aria-label="关闭图片预览"]')!.click())
      // 只有图片时也应发送，且新会话没有来自图片名的正文或标题。
      await act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, '[image.png] [image-2.png]')
        area.dispatchEvent(new InputEvent('input', { bubbles: true }))
      })
    }
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click())
    // 占位还原为全名保留在正文里；只有一张图时引用没有歧义，不追加附图编号。
    const body = '看 [image.png] 图 [其他.png]'
    expect(send).toHaveBeenCalledExactlyOnceWith(source === 'paste' ? '' : body, expect.objectContaining({
      input: source === 'paste' ? [image, secondImage] : [{ type: 'text', text: body, text_elements: [] }, image],
    }))
  } finally {
    await act(() => root.unmount())
    for (const method of ['showModal', 'close'] as const) {
      if (dialogMethods[method]) Object.defineProperty(dialogPrototype, method, dialogMethods[method])
      else Reflect.deleteProperty(dialogPrototype, method)
    }
    host.remove()
    useCodex.setState(initialState, true)
    useTargets.setState(initialTargets, true)
    stopListening()
    vi.unstubAllGlobals()
  }
})

it('用键盘预览并跳转到尚未渲染的早期轮次', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const position = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, this.dataset.turnAnchor === 'prompt-0' ? 160 : 0)
  })
  const initialState = useCodex.getState()
  const key = sessionKey('local', 'codex')
  const transport = new BackendCodexTransport('local')
  const rpc = new CodexRpc(transport)
  const items = Array.from({ length: 32 }, (_, index): ItemView[] => [
    { id: `prompt-${index}`, kind: 'user', text: `问题 ${index + 1}` },
    { id: `reply-${index}`, kind: 'agent', text: `回复 ${index + 1}`, streaming: false },
  ]).flat()
  useCodex.setState({
    currentTargetId: 'local',
    currentThreadId: 'history',
    currentAgent: 'codex',
    sessions: {
      [key]: {
        key, targetId: 'local', agent: 'codex', rpc, transport,
        state: { threads: { history: { id: 'history', status: 'idle', activeTurnId: null, items, pendingApprovals: [] } } },
        threadsAwaitingResume: new Set(), opened: false, openedConfig: null,
        opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
      },
    },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(
      <TooltipProvider>
        <ChatPanel onConnect={() => {}} onAddTarget={() => {}} />
      </TooltipProvider>,
    ))
    const rail = host.querySelector('nav[aria-label="对话轮次"]')!
    const markers = rail.querySelectorAll('button')
    expect(markers).toHaveLength(32)
    expect(markers[31]?.getAttribute('aria-current')).toBe('location')
    expect(host.querySelector('[data-turn-anchor="prompt-0"]')).toBeNull()

    await act(() => {
      markers[31]!.focus()
      markers[31]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    })
    expect(document.activeElement).toBe(markers[0])
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toContain('问题 1回复 1')

    const scroll = host.querySelector('.qn-chat-selection')!
    Object.defineProperty(scroll, 'scrollHeight', { value: 1000 })
    await act(() => markers[0]!.click())
    expect(host.querySelector('[data-turn-anchor="prompt-0"]')).toBeTruthy()
    expect(scroll.scrollTop).toBe(148)

    await act(() => useCodex.setState({ currentThreadId: null }))
    expect(host.querySelector('nav[aria-label="对话轮次"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(initialState, true)
    rpc.dispose()
    transport.dispose()
    position.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('shows one bubble and one progress indicator per queued submission in main and side chat', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const previous = useCodex.getState()
  const targets = useTargets.getState()
  const targetId = 'local'
  const key = sessionKey(targetId, 'codex')
  const transport = new BackendCodexTransport(targetId)
  const rpc = new CodexRpc(transport)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const show = async (phase: 'translating' | 'sending' | 'echo' | 'failed', more = false) => {
    const thread = (id: string): ThreadView => ({
      id, status: 'idle', activeTurnId: null, pendingApprovals: [],
      items: [
        { kind: 'agent', id: 'old', text: 'Previous answer', streaming: false },
        ...phase === 'failed' ? [] : [{
          kind: 'user' as const, id: phase === 'echo' ? 'native' : 'client', text: 'Check this file',
          pending: phase !== 'echo', clientId: phase === 'echo' ? 'client' : undefined,
          translatingSince: phase === 'translating' ? Date.now() : undefined,
        }],
      ],
    })
    const message = { id: 1, text: 'Check this file', input: [], overrides: {} }
    const queue = [
      { ...message, sending: phase !== 'failed', bubbleId: 'client', error: phase === 'failed' ? '翻译失败，未发送。HTTP 402' : undefined },
      ...more ? [{ ...message, id: 2 }] : [],
    ]
    await act(() => useCodex.setState({
      pendingSends: Object.fromEntries(['front', 'side'].map(threadId => [
        pendingSendKey({ targetId, threadId, agent: 'codex' }), queue,
      ])),
      sessions: { [key]: {
        key, targetId, agent: 'codex', rpc, transport, state: { threads: { front: thread('front'), side: thread('side') } },
        threadsAwaitingResume: new Set(), opened: true, openedConfig: null,
        opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
      } },
    }))
  }
  try {
    useTargets.setState({ states: { [targetId]: { id: targetId, state: 'ready' } } })
    useCodex.setState({ currentTargetId: targetId, currentAgent: 'codex', currentCwd: '/work', currentThreadId: 'front' })
    useCodex.setState({ sideChats: { [currentChatKey(useCodex.getState())]: {
      targetId, agent: 'codex', cwd: '/work', parentThreadId: 'front', threadId: 'side',
      open: true, busy: false, expired: false, draft: '', draftId: Symbol(), firstMessage: 'Previous question', annotations: [], error: null,
    } } })
    await show('translating')
    await act(() => root.render(
      <TooltipProvider><ChatPanel onConnect={() => {}} onAddTarget={() => {}} /><SideChat /></TooltipProvider>,
    ))
    const panels = ['main', 'aside[aria-label="侧边对话"]'].map(selector => host.querySelector(selector)!)
    for (const panel of panels) {
      expect(panel.textContent?.match(/Check this file/g)).toHaveLength(1)
      expect(panel.textContent?.match(/正在翻译…/g)).toHaveLength(1)
      expect(panel.textContent).not.toMatch(/排队消息|正在处理…|发送中…|正在发送…/)
    }
    await show('sending', true)
    for (const panel of panels) {
      expect(panel.textContent).toContain('排队消息（1）')
      expect(panel.textContent?.match(/正在发送…/g)).toHaveLength(1)
      expect(panel.textContent).not.toMatch(/正在处理…|正在翻译…/)
      expect(panel.querySelector('[data-sort-row="2"]')).toBeTruthy()
    }
    const stops = [vi.fn(), vi.fn()]
    await act(() => useCodex.setState({
      slowSends: Object.fromEntries(['front', 'side'].map((threadId, i) => [
        pendingSendKey({ targetId, threadId, agent: 'codex' }), { clientId: 'client', stop: stops[i]! },
      ])),
    }))
    for (const [index, panel] of panels.entries()) {
      expect(panel.textContent?.match(/等待确认…/g)).toHaveLength(1)
      expect(panel.textContent).not.toMatch(/正在发送…|消息确认较慢|正在翻译…/)
      const row = panel.querySelector('[data-chat-entry="client"]')!
      expect(row.querySelectorAll('[role="status"]')).toHaveLength(1)
      const stop = [...row.querySelectorAll('button')].find(button => button.textContent === '停止等待')!
      await act(() => stop.click())
      expect(stops[index]).toHaveBeenCalledOnce()
    }
    await act(() => useCodex.setState({ slowSends: {} }))
    await show('echo')
    expect(host.textContent).not.toMatch(/等待确认…|停止等待/)
    expect(host.textContent).not.toMatch(/排队消息|正在处理…|正在发送…/)
    await show('failed')
    for (const panel of panels) {
      expect(panel.textContent).toContain('重试翻译')
      expect(panel.textContent).toContain('按原文发送')
    }
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    transport.dispose()
    useCodex.setState(previous, true)
    useTargets.setState(targets, true)
    vi.unstubAllGlobals()
  }
})
