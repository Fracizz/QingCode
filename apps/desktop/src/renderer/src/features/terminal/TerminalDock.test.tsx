// @vitest-environment jsdom
import type { TermActivityEvt, TermInfo } from '@qn/protocol'
import { act, StrictMode, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { TitleBar } from '../../components/shell/TitleBar'
import * as backend from '../../lib/backend'
import { useCodex } from '../../store/codex'
import { useTargets } from '../../store/targets'
import { useSettings } from '../settings/settingsStore'
import { openAgentTerminal } from './agentConversation'
import { listTerminals, useAgentTerminals } from './agentTerminals'
import { currentTerminalScope, terminalScope, threadTerminalScope, useTerminalDock } from './dockState'
import { TerminalDock } from './TerminalDock'

const request = vi.hoisted(() => vi.fn<(targetId: string, method: string, params: unknown) => Promise<unknown>>())
const screen = vi.hoisted(() => vi.fn<(termId: string) => string[] | null>(() => null))
const subscribe = vi.hoisted(() => vi.fn<(name: string, listener: (targetId: string, event: TermActivityEvt) => void) => () => void>(() => () => {}))
vi.mock('../workspace/serverCall', () => ({ serverCall: request, onServerEvt: subscribe }))
vi.mock('./terminalSession', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./terminalSession')>()
  const mount = (...[, , info, onStatus]: Parameters<typeof actual.mountTerminalSession>) => ({
    chatScreen: () => screen(info.termId),
    setReady(ready: boolean) {
      if (ready && screen(info.termId)) onStatus({ ...actual.initialTerminalStatus(info), writable: true })
    },
    setVisible() {}, setInteractive() {}, setFont() {}, setGpuAcceleration() {}, dispose() {},
  })
  return { ...actual, mountTerminalSession: mount }
})
vi.mock('../../lib/cn', () => ({ cn: (...classes: unknown[]) => classes.filter(Boolean).join(' ') }))
vi.mock('../../components/ui', () => ({
  EmptyState: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ErrorNote: ({ message }: { message: string }) => <p>{message}</p>,
  IconButton: ({ label, children, disabled, onClick, 'aria-expanded': expanded }: {
    label: string; children: ReactNode; disabled?: boolean; onClick?: () => void; 'aria-expanded'?: boolean
  }) => <button aria-label={label} aria-expanded={expanded} disabled={disabled} onClick={onClick}>{children}</button>,
  Spinner: ({ label }: { label: string }) => <p>{label}</p>,
}))

it('重启时共享同一连接的在途终端列表，终端变化、换连接或失败后重新读', async () => {
  const targets = useTargets.getState()
  const agents = useAgentTerminals.getState()
  const connect = () => useTargets.setState({ states: { host: { id: 'host', state: 'ready' } } })
  const first = Promise.withResolvers<{ terminals: TermInfo[] }>()
  const second = Promise.withResolvers<{ terminals: TermInfo[] }>()
  request.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ terminals: [] })
  try {
    connect()
    const original = listTerminals('host')
    expect(listTerminals('host')).toBe(original)
    agents.bump()
    const changed = listTerminals('host')
    expect(changed).not.toBe(original)
    first.resolve({ terminals: [] })
    await original
    expect(listTerminals('host')).toBe(changed)
    connect()
    await expect(listTerminals('host')).rejects.toThrow('offline')
    second.resolve({ terminals: [] })
    await changed
    await listTerminals('host')
    await listTerminals('host')
    expect(request).toHaveBeenCalledTimes(5)
  } finally {
    useTargets.setState(targets, true)
    useAgentTerminals.setState(agents, true)
    request.mockReset()
  }
})

it('面板与侧栏共用终端列表，终端发生变动后切项目不会反复刷新其他项目的对话', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const codex = useCodex.getState()
  const targets = useTargets.getState()
  const dock = useTerminalDock.getState()
  const agents = useAgentTerminals.getState()
  const targetId = 'host'
  const projects = ['/a', '/b', '/c']
  const terminals: TermInfo[] = projects.map((cwd) => ({
    termId: cwd, cwd, shell: '/bin/sh', args: [], pid: 1, backend: 'python', supportsResize: true,
    alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1, agent: { kind: 'pi', sessionId: cwd },
  }))
  const refreshThreads = vi.fn(async () => {})
  const threadLists = Object.fromEntries(projects.map((cwd) => [
    JSON.stringify([targetId, cwd]), { targetId, cwd, threads: [], loading: false, error: null },
  ]))
  useCodex.setState({ currentTargetId: targetId, currentCwd: '/a', currentThreadId: null, openingThread: null, threadLists, refreshThreads })
  useTargets.setState({ states: { host: { id: targetId, state: 'ready' } } })
  useTerminalDock.setState({ openScopes: new Set(projects.map((cwd) => terminalScope(targetId, cwd))) })
  request.mockResolvedValue({ terminals })
  const root = createRoot(document.createElement('div'))
  try {
    await act(() => root.render(<StrictMode><TooltipProvider><TerminalDock /></TooltipProvider></StrictMode>))
    expect(request.mock.calls.filter(([, method]) => method === 'term.list')).toHaveLength(1)
    await act(() => agents.bump())
    expect(refreshThreads).toHaveBeenCalledTimes(3)
    refreshThreads.mockClear()
    request.mockClear()
    for (const currentCwd of ['/b', '/c', '/a']) await act(() => useCodex.setState({ currentCwd }))
    expect(request.mock.calls.filter(([, method]) => method === 'term.list')).toHaveLength(3)
    expect(refreshThreads).not.toHaveBeenCalled()
    await act(() => agents.bump())
    expect(refreshThreads).toHaveBeenCalledTimes(3)
  } finally {
    await act(() => root.unmount())
    useCodex.setState(codex, true)
    useTargets.setState(targets, true)
    useTerminalDock.setState(dock, true)
    useAgentTerminals.setState(agents, true)
    request.mockReset()
    vi.unstubAllGlobals()
  }
})

it('标题栏用量跟随最大化终端的实际标签和目标，收起后回到主聊 Agent', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const codex = useCodex.getState()
  const targets = useTargets.getState()
  const dock = useTerminalDock.getState()
  const agents = useAgentTerminals.getState()
  const targetId = 'win-dev'
  const cwd = 'D:\\code\\project'
  const scope = terminalScope(targetId, cwd)
  const claude: TermInfo = {
    termId: 'claude-pty', cwd, shell: 'powershell', args: [], pid: 1, backend: 'conpty',
    supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1, agent: { kind: 'claude' },
  }
  const codexTab: TermInfo = { ...claude, termId: 'codex-pty', startedAt: 2, agent: { kind: 'codex' } }
  const rule = '─'.repeat(80)
  screen.mockImplementation((termId) => termId === claude.termId
    ? [rule, '❯ ', rule, 'Sonnet 5.5 high | ctx:7% 68.7k/1M | 5h:12% 02:30 | 7d:73% 12-14 21:00'] : null)
  request.mockImplementation(async (_targetId, method) => method === 'term.list' ? { terminals: [claude, codexTab] } : {})
  useCodex.setState({ currentTargetId: targetId, currentCwd: cwd, currentThreadId: null, currentAgent: 'pi', openingThread: null })
  useTargets.setState({ selectedId: 'local', states: { [targetId]: { id: targetId, state: 'ready' } } })
  useTerminalDock.setState({ openScopes: new Set([scope]), preferences: { [scope]: { expanded: true } }, owners: {} })
  const host = document.createElement('div')
  const root = createRoot(host)
  const badge = () => host.querySelector('header button[aria-label*="用量详情"]')
  try {
    await act(() => root.render(<TooltipProvider><TitleBar /><TerminalDock /></TooltipProvider>))
    await act(async () => { await vi.dynamicImportSettled() })
    expect(useTerminalDock.getState().activeUsage).toMatchObject({ targetId, termId: claude.termId, agent: 'claude' })
    expect(badge()?.getAttribute('aria-label')).toBe('查看 Claude 用量详情')
    expect(badge()?.textContent).toContain('5h 剩 88%')
    expect(badge()?.textContent).toContain('周 剩 27%')
    await act(() => dock.remember(scope, { activeId: codexTab.termId }))
    expect(badge()?.getAttribute('aria-label')).toBe('查看 Codex 用量详情')
    expect(badge()?.textContent).not.toContain('88%')
    await act(() => dock.close(scope))
    expect(badge()?.getAttribute('aria-label')).toBe('查看 Pi 用量详情')
    expect(useTerminalDock.getState().activeUsage).toBeNull()
  } finally {
    await act(() => root.unmount())
    useCodex.setState(codex, true)
    useTargets.setState(targets, true)
    useTerminalDock.setState(dock, true)
    useAgentTerminals.setState(agents, true)
    request.mockReset()
    screen.mockReset().mockReturnValue(null)
    vi.unstubAllGlobals()
  }
})

it('新 Claude 终端聊天直接创建，PTY 就绪前始终只显示同一等待提示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const codex = useCodex.getState()
  const targets = useTargets.getState()
  const dock = useTerminalDock.getState()
  const agents = useAgentTerminals.getState()
  const settings = useSettings.getState()
  const targetId = 'host'
  const cwd = '/work'
  const scope = terminalScope(targetId, cwd)
  const info: TermInfo = {
    termId: 'fresh-chat', cwd, shell: '/bin/sh', args: [], pid: 1, backend: 'python', supportsResize: true,
    alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1, terminalChat: true,
    agent: { kind: 'claude', sessionId: 'new-session', newChat: true },
  }
  const list = Promise.withResolvers<{ terminals: TermInfo[] }>()
  const open = Promise.withResolvers<TermInfo>()
  const read = Promise.withResolvers<{ entries: []; writable: true; revision: '0'; newChat: true }>()
  request.mockImplementation(async (_target, method) => {
    if (method === 'term.list') return list.promise
    if (method === 'term.open') return open.promise
    return {}
  })
  const rpc = vi.spyOn(backend, 'call').mockImplementation(async (method, params) => {
    if (method === 'server.req' && params && 'method' in params && params.method === 'term.chatRead') return read.promise
    return {} as never
  })
  const rule = '─'.repeat(80)
  screen.mockReturnValue([rule, '❯ ', rule])
  useCodex.setState({ currentTargetId: targetId, currentCwd: cwd, currentThreadId: null, openingThread: null })
  useTargets.setState({ states: { [targetId]: { id: targetId, state: 'ready' } } })
  useSettings.setState({ settings: { ...settings.settings, agents: { [targetId]: { claude: { enabled: true, terminalView: 'chat' } } } } })
  useTerminalDock.setState({ openScopes: new Set([scope]) })
  const host = document.createElement('div')
  const root = createRoot(host)
  const waiting = () => host.textContent?.match(/新建等待中/g)
  try {
    await act(() => root.render(<TooltipProvider><TerminalDock /></TooltipProvider>))
    await act(() => dock.openNew({ targetId, cwd, agent: { kind: 'claude', newChat: true } }))
    expect(request).toHaveBeenCalledWith(targetId, 'term.open', expect.objectContaining({ agent: expect.objectContaining({ newChat: true }) }))
    expect(waiting()).toHaveLength(1)
    await act(() => list.resolve({ terminals: [] }))
    await act(() => open.resolve(info))
    await act(() => vi.dynamicImportSettled())
    expect(waiting()).toHaveLength(1)
    expect(host.textContent).not.toMatch(/正在接回终端|正在启动 Claude|正在创建终端/)
    await act(() => read.resolve({ entries: [], writable: true, revision: '0', newChat: true }))
    expect(waiting()).toBeNull()
  } finally {
    await act(() => root.unmount())
    useCodex.setState(codex, true)
    useTargets.setState(targets, true)
    useTerminalDock.setState(dock, true)
    useAgentTerminals.setState(agents, true)
    useSettings.setState(settings, true)
    request.mockReset()
    rpc.mockRestore()
    screen.mockReset().mockReturnValue(null)
    vi.unstubAllGlobals()
  }
})

it('终端标签支持新建、直接关闭及收起后接回', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const codex = useCodex.getState()
  const targets = useTargets.getState()
  const dock = useTerminalDock.getState()
  const project = { targetId: 'host', cwd: '/work' }
  const existing: TermInfo = {
    termId: 'old', cwd: project.cwd, shell: '/bin/sh', args: [], pid: 1,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0,
    cols: 80, rows: 24, startedAt: 1,
  }
  const tabs = [existing]
  request.mockImplementation(async (_targetId, method, params) => {
    if (method === 'term.list') return { terminals: [...tabs] }
    if (method === 'term.open') {
      const { agent } = params as { agent?: { kind: 'codex' } }
      // Agent 终端模拟 daemon 领取到预热终端：只有返回 prewarmed 时标签才显示预热标记。
      const info: TermInfo = { ...existing, termId: `new-${tabs.length}`, shell: '/bin/bash', startedAt: tabs.length + 1,
        ...(agent ? { agent: { kind: agent.kind }, prewarmed: true as const } : {}) }
      tabs.push(info)
      return info
    }
    if (method === 'term.close') {
      const { termId } = params as { termId: string }
      const index = tabs.findIndex((tab) => tab.termId === termId)
      if (index !== -1) tabs.splice(index, 1)
    }
    return {}
  })
  useCodex.setState({ currentTargetId: project.targetId, currentCwd: project.cwd, currentThreadId: null, openingThread: null })
  useTargets.setState({ states: { host: { id: 'host', state: 'ready' } } })
  const host = document.createElement('div')
  const root = createRoot(host)
  const selectedTab = () => host.querySelector('[aria-pressed="true"]')?.textContent

  try {
    await act(() => root.render(<StrictMode><TooltipProvider><TerminalDock /></TooltipProvider></StrictMode>))
    // 面板收起时只在后台读终端列表（侧栏标记 Agent 终端），不新建也不接入终端。
    expect(request.mock.calls.every(([, method]) => method === 'term.list')).toBe(true)
    await act(() => dock.toggle())
    expect(selectedTab()).toBe('sh 1')
    expect(request.mock.calls.some(([, method]) => method === 'term.open')).toBe(false)
    await act(() => dock.openNew(project))
    expect(request).toHaveBeenCalledWith('host', 'term.open', { cwd: '/work' })
    expect(request.mock.calls.filter(([, method]) => method === 'term.open')).toHaveLength(1)
    expect(host.textContent).toContain('sh 1')
    expect(selectedTab()).toBe('bash 2')

    await act(() => dock.openNew(project))
    expect(request.mock.calls.filter(([, method]) => method === 'term.open')).toHaveLength(2)
    expect(selectedTab()).toBe('bash 3')

    await act(async () => { await vi.dynamicImportSettled() })
    const search = host.querySelectorAll<HTMLButtonElement>('[aria-label="搜索终端（Ctrl Shift F）"]')
    // 「＋」跟随新对话默认 Agent（默认 Codex，已启用且未确认不可用），普通 shell 改由下拉菜单新建。
    const newTerminal = host.querySelector('[aria-label="在终端中启动 Codex"]')!
    expect(search).toHaveLength(1)
    expect(search[0]?.parentElement?.parentElement).toBe(newTerminal.parentElement)
    await act(() => search[0]?.click())
    expect(host.querySelector('input[aria-label="搜索终端输出"]')).not.toBeNull()
    const firstTab = host.querySelector<HTMLButtonElement>('button[data-qn-tip="sh 1"]')!
    await act(() => firstTab.click())
    expect(host.querySelectorAll('[aria-label="搜索终端（Ctrl Shift F）"]')).toHaveLength(1)
    expect(host.querySelector('[aria-label="搜索终端（Ctrl Shift F）"]')?.getAttribute('aria-expanded')).toBe('false')
    // 侧栏点击在终端中运行的对话：选中对应标签。
    await act(() => dock.focus({ ...project, termId: 'old' }))
    expect(selectedTab()).toBe('sh 1')
    expect(useTerminalDock.getState().focusRequest).toBeNull()
    // 排在后面的隐藏标签页外壳同样铺满区域，必须不接收点击，否则会盖住当前终端和它的快捷键栏。
    const shells = [...host.querySelectorAll('[data-terminal-input][aria-hidden]')].map((view) => view.parentElement!)
    expect(shells.length).toBeGreaterThan(1)
    expect(shells.map((shell) => shell.classList.contains('pointer-events-none')))
      .toEqual(shells.map((shell) => shell.querySelector('[aria-hidden="true"][data-terminal-input]') !== null))
    expect(shells.filter((shell) => !shell.classList.contains('pointer-events-none'))).toHaveLength(1)
    await act(() => host.querySelector<HTMLButtonElement>('button[data-qn-tip="bash 3"]')!.click())

    const scope = terminalScope(project.targetId, project.cwd)
    await act(() => dock.remember(scope, { height: 320 }))
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="最大化终端面板"]')!.click())
    expect(host.querySelector('section')?.style.height).toBe('')
    await act(() => useCodex.setState({ currentCwd: '/another-project' }))
    expect(host.querySelector('section')).toBeNull()
    await act(() => dock.toggle())
    expect(host.querySelector('section')?.style.height).toBe('264px')
    await act(() => useCodex.setState({ currentCwd: project.cwd }))
    expect(host.querySelector('section')?.style.height).toBe('')
    expect(selectedTab()).toBe('bash 3')
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="还原终端面板"]')!.click())
    expect(host.querySelector('section')?.style.height).toBe('320px')

    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="关闭 bash 3"]')!.click())
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(request.mock.calls.filter(([, method]) => method === 'term.close')).toEqual([['host', 'term.close', { termId: 'new-2' }]])
    expect(host.querySelector('button[data-qn-tip="bash 3"]')).toBeNull()
    expect(selectedTab()).toBe('sh 1')

    await act(() => dock.close())
    // 收起期间，目标上的另一个客户端新增了终端，旧标签也已从 daemon 清理。
    tabs.splice(0, 1, { ...existing, termId: 'external', shell: '/bin/zsh', startedAt: 4 })
    await act(() => dock.toggle())
    expect(request.mock.calls.filter(([, method]) => method === 'term.open')).toHaveLength(2)
    expect(request.mock.calls.filter(([, method]) => method === 'term.close')).toHaveLength(1)
    expect(host.querySelector('button[data-qn-tip="sh 1"]')).toBeNull()
    expect(host.querySelector('button[data-qn-tip="zsh 2"]')).not.toBeNull()
    expect(selectedTab()).toBe('bash 1')

    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="在终端中启动 Codex"]')!.click())
    expect(request).toHaveBeenCalledWith('host', 'term.open', { cwd: '/work', agent: { kind: 'codex' } })
    // 预热只在标签提示里说明，标签上不常驻图标。
    expect(host.querySelectorAll('[role="img"][aria-label="预热"]')).toHaveLength(0)
    expect(host.querySelectorAll('button[data-qn-tip="新对话（由预热终端打开）"]')).toHaveLength(1)
  } finally {
    await act(() => root.unmount())
    useCodex.setState(codex, true)
    useTargets.setState(targets, true)
    useTerminalDock.setState(dock, true)
    request.mockReset()
    vi.unstubAllGlobals()
  }
})

it('同项目的聊天各自保留终端，切换时不会接回另一聊天正在启动的标签', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const codex = useCodex.getState()
  const targets = useTargets.getState()
  const dock = useTerminalDock.getState()
  const project = { targetId: 'host', cwd: '/work' }
  const existing: TermInfo = {
    termId: 'project-shell', cwd: project.cwd, shell: '/bin/sh', args: [], pid: 1,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0,
    cols: 80, rows: 24, startedAt: 1,
  }
  const tabs = [existing]
  const delayed = Promise.withResolvers<{ terminals: TermInfo[] }>()
  let delayNextList = false
  let finishStarting = () => {}
  const starting = new Promise<void>((resolve) => { finishStarting = resolve })
  request.mockImplementation(async (_targetId, method, params) => {
    if (method === 'term.list' && delayNextList) {
      delayNextList = false
      return delayed.promise
    }
    if (method === 'term.list') return { terminals: [...tabs] }
    if (method === 'term.open') {
      const { termId, agent } = params as { termId: string; agent?: TermInfo['agent'] }
      const info = { ...existing, termId, shell: '/bin/bash', agent, startedAt: tabs.length + 1 }
      tabs.push(info)
      if (agent) await starting
      return info
    }
    return {}
  })
  useCodex.setState({ currentTargetId: project.targetId, currentCwd: project.cwd,
    currentThreadId: 'thread-a', currentAgent: 'codex', openingThread: null })
  useTargets.setState({ states: { host: { id: 'host', state: 'ready' } } })
  const host = document.createElement('div')
  const root = createRoot(host)
  const pane = () => host.querySelector('section')
  const selectedTab = () => host.querySelector('[aria-pressed="true"]')?.textContent

  try {
    await act(() => root.render(<StrictMode><TooltipProvider><TerminalDock /></TooltipProvider></StrictMode>))
    await act(() => dock.toggle())
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="在终端中启动 Codex"]')!.click())
    expect(request).toHaveBeenCalledWith('host', 'term.open', {
      cwd: '/work', termId: expect.any(String), agent: { kind: 'codex' },
    })
    expect(pane()?.style.height).toBe('264px')

    await act(() => useCodex.setState({ currentThreadId: 'thread-b' }))
    expect(pane()?.classList.contains('hidden')).toBe(true)
    // A 还在启动时切到 B。令 B 的列表慢于 A 的创建回执，旧列表最后返回。
    tabs.push({ ...existing, termId: 'b-shell', shell: '/bin/zsh' })
    dock.rememberOwner('host', 'b-shell', currentTerminalScope(useCodex.getState()))
    delayNextList = true
    await act(() => dock.toggle())
    expect(pane()?.style.height).toBe('264px')
    expect(selectedTab()).toBeUndefined()
    expect(delayNextList).toBe(false)
    await act(finishStarting)
    expect(selectedTab()).toBe('zsh 1')
    await act(() => delayed.resolve({ terminals: [existing] }))
    expect(selectedTab()).toBe('zsh 1')
    await act(() => dock.openNew(project))
    expect(selectedTab()).toBe('bash 2')

    await act(() => useCodex.setState({ currentThreadId: 'thread-a' }))
    expect(pane()?.classList.contains('hidden')).toBe(false)
    expect(selectedTab()).toBe('新对话')
    expect(host.textContent).not.toContain('zsh 1')
    await act(() => dock.openNew(project))
    await act(() => dock.openNew(project))
    const labels = () => [...host.querySelectorAll('button[aria-pressed]')].map(node => node.textContent)
    expect(labels()).toEqual(['新对话', 'bash 2', 'bash 3'])
    await act(() => useCodex.setState({ currentAgent: 'claude' }))
    expect(pane()?.classList.contains('hidden')).toBe(true)
    await act(() => useCodex.setState({ currentThreadId: null }))
    await act(() => dock.toggle())
    expect(selectedTab()).toBe('sh 1')
    expect(host.textContent).not.toContain('新对话')
    expect(host.textContent).not.toContain('zsh 1')

    // 通过侧栏从 B 切到 A 的 Agent，接回同组两个 Shell，排除 B 和项目公共标签。
    const agentTab = tabs.find((tab) => tab.agent)!
    await act(() => useCodex.setState({ currentThreadId: 'thread-b', currentAgent: 'codex' }))
    await act(() => dock.focus({ ...project, termId: agentTab.termId }))
    expect(useCodex.getState().currentThreadId).toBeNull()
    expect(selectedTab()).toBe('新对话')
    expect(labels()).toEqual(['新对话', 'bash 2', 'bash 3'])
    expect(currentTerminalScope(useCodex.getState())).toBe(threadTerminalScope('host', '/work', 'codex', 'thread-a'))
    await act(() => useCodex.setState({ currentThreadId: 'thread-b' }))
    expect(selectedTab()).toBe('bash 2')
    expect(host.textContent).not.toContain('Codex')
    expect(request.mock.calls.filter(([, method]) => method === 'term.open')).toHaveLength(4)
    expect(request.mock.calls.some(([, method]) => method === 'term.close')).toBe(false)
  } finally {
    finishStarting()
    delayed.resolve({ terminals: [] })
    await act(() => root.unmount())
    useCodex.setState(codex, true)
    useTargets.setState(targets, true)
    useTerminalDock.setState(dock, true)
    localStorage.removeItem('qn-terminal-owners')
    request.mockReset()
    vi.unstubAllGlobals()
  }
})

it('分屏组同时显示多块终端，可移出分屏，关闭一块时焦点交给相邻块', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const codex = useCodex.getState()
  const targets = useTargets.getState()
  const dock = useTerminalDock.getState()
  const project = { targetId: 'host', cwd: '/work' }
  const scope = terminalScope(project.targetId, project.cwd)
  const make = (termId: string, startedAt: number): TermInfo => ({
    termId, cwd: project.cwd, shell: '/bin/sh', args: [], pid: 1,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt,
  })
  const tabs = [make('a', 1), make('b', 2), make('c', 3)]
  request.mockImplementation(async (_targetId, method, params) => {
    if (method === 'term.list') return { terminals: [...tabs] }
    if (method === 'term.close') {
      const index = tabs.findIndex((tab) => tab.termId === (params as { termId: string }).termId)
      if (index !== -1) tabs.splice(index, 1)
    }
    return {}
  })
  useCodex.setState({ currentTargetId: project.targetId, currentCwd: project.cwd, currentThreadId: null, openingThread: null })
  useTargets.setState({ states: { host: { id: 'host', state: 'ready' } } })
  // 保存的布局里还有已关闭的终端 gone，读取列表后应被清理。
  useTerminalDock.setState({ preferences: { [scope]: { activeId: 'c', splits: [{ ids: ['c', 'a', 'gone'], direction: 'row' }] } } })
  const host = document.createElement('div')
  const root = createRoot(host)
  const selectedTab = () => host.querySelector('[aria-pressed="true"]')?.textContent
  const shownPanes = () => host.querySelectorAll('div[data-terminal-input][aria-hidden="false"]').length

  try {
    await act(() => root.render(<TooltipProvider><TerminalDock /></TooltipProvider>))
    await act(() => dock.toggle())
    await act(async () => { await vi.dynamicImportSettled() })
    expect(useTerminalDock.getState().preferences[scope]?.splits).toEqual([{ ids: ['c', 'a'], direction: 'row' }])
    const group = host.querySelector('[role="group"][aria-label="分屏组"]')!
    expect(Array.from(group.querySelectorAll('button[data-qn-tip]'), (item) => item.textContent)).toEqual(['sh 3', 'sh 1'])
    expect(selectedTab()).toBe('sh 3')
    expect(shownPanes()).toBe(2)

    // 切到组外的标签只显示它一块。
    await act(() => host.querySelector<HTMLButtonElement>('button[data-qn-tip="sh 2"]')!.click())
    expect(shownPanes()).toBe(1)
    expect(host.querySelector('[aria-label="将当前终端移出分屏"]')).toBeNull()

    await act(() => host.querySelector<HTMLButtonElement>('button[data-qn-tip="sh 3"]')!.click())
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="改为上下排列"]')!.click())
    expect(useTerminalDock.getState().preferences[scope]?.splits?.[0]?.direction).toBe('column')

    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="关闭 sh 3"]')!.click())
    expect(selectedTab()).toBe('sh 1')
    expect(useTerminalDock.getState().preferences[scope]?.splits).toEqual([])
    expect(host.querySelector('[role="group"]')).toBeNull()
    expect(shownPanes()).toBe(1)
  } finally {
    await act(() => root.unmount())
    useCodex.setState(codex, true)
    useTargets.setState(targets, true)
    useTerminalDock.setState(dock, true)
    request.mockReset()
    vi.unstubAllGlobals()
  }
})

it('终端标签右键菜单标识预热结果，并可关闭右侧与其他终端', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const codex = useCodex.getState()
  const targets = useTargets.getState()
  const dock = useTerminalDock.getState()
  const base: TermInfo = {
    termId: 'a', cwd: '/work', shell: '/bin/sh', args: [], pid: 1,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0,
    cols: 80, rows: 24, startedAt: 1,
  }
  const tabs: TermInfo[] = ['a', 'b', 'c'].map((termId, index) => ({ ...base, termId, startedAt: index + 1 }))
  tabs[1]!.prewarmed = true
  request.mockImplementation(async (_targetId, method, params) => {
    if (method === 'term.list') return { terminals: [...tabs] }
    if (method === 'term.close') {
      const index = tabs.findIndex((tab) => tab.termId === (params as { termId: string }).termId)
      if (index !== -1) tabs.splice(index, 1)
    }
    return {}
  })
  useCodex.setState({ currentTargetId: 'host', currentCwd: '/work', currentThreadId: null, openingThread: null })
  useTargets.setState({ states: { host: { id: 'host', state: 'ready' } } })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const prewarmedTab = 'sh 2（由预热终端打开）'
  const pick = async (tab: string, item: string, prewarmed: boolean) => {
    const trigger = host.querySelector(`button[data-qn-tip="${tab}"]`)!.parentElement!
    await act(() => trigger.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 })))
    const menu = document.querySelector('[role="menu"][aria-label="终端标签操作"]')!
    const statusId = menu.getAttribute('aria-describedby')
    expect(menu.textContent?.includes('预热成功')).toBe(prewarmed)
    expect(menu.textContent).not.toContain('创建分支对话')
    if (prewarmed) {
      expect(menu.firstElementChild?.id).toBe(statusId)
      expect(menu.firstElementChild?.textContent).toBe('预热成功')
      expect(menu.firstElementChild?.matches('[role="menuitem"], [tabindex]')).toBe(false)
    } else {
      expect(statusId).toBeNull()
    }
    const entry = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent === item)!
    await act(() => entry.click())
  }
  const closed = () => request.mock.calls.filter(([, method]) => method === 'term.close').map(([, , params]) => (params as { termId: string }).termId)

  try {
    await act(() => root.render(<TooltipProvider><TerminalDock /></TooltipProvider>))
    await act(() => dock.toggle())
    await act(async () => { await vi.dynamicImportSettled() })
    await pick(prewarmedTab, '关闭右侧终端', true)
    expect(closed()).toEqual(['c'])
    await pick('sh 1', '关闭其他终端', false)
    expect(closed()).toEqual(['c', 'b'])
    expect(host.querySelector(`button[data-qn-tip="${prewarmedTab}"]`)).toBeNull()
    expect(host.querySelector('button[data-qn-tip="sh 1"]')).not.toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(codex, true)
    useTargets.setState(targets, true)
    useTerminalDock.setState(dock, true)
    request.mockReset()
    vi.unstubAllGlobals()
  }
})

it('续接已运行的 Agent 时恢复独立组，项目公共终端仍单独显示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const codex = useCodex.getState()
  const targets = useTargets.getState()
  const dock = useTerminalDock.getState()
  const agentTerminals = useAgentTerminals.getState()
  const project = { targetId: 'host', cwd: '/work' }
  const base: TermInfo = {
    termId: 'shell', cwd: project.cwd, shell: '/bin/sh', args: [], pid: 1,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0,
    cols: 80, rows: 24, startedAt: 1,
  }
  const tabs: TermInfo[] = [
    base,
    { ...base, termId: 'a1', startedAt: 2, agent: { kind: 'claude', sessionId: 's1' } },
    { ...base, termId: 'a2', startedAt: 3, agent: { kind: 'claude', sessionId: 's2' } },
  ]
  request.mockImplementation(async (_targetId, method) => method === 'term.list' ? { terminals: [...tabs] } : {})
  useCodex.setState({ currentTargetId: project.targetId, currentCwd: project.cwd, currentThreadId: null, openingThread: null })
  useTargets.setState({ states: { host: { id: 'host', state: 'ready' } } })
  const host = document.createElement('div')
  const root = createRoot(host)
  const tabLabels = () => [...host.querySelectorAll('button[aria-pressed]')].map((button) => button.getAttribute('data-qn-tip'))

  try {
    // 点击时侧栏还没同步到运行中的终端，面板打开时的 term.list 才发现它。
    dock.openNew({ ...project, agent: { kind: 'claude', from: 's2' } })
    await act(() => root.render(<StrictMode><TooltipProvider><TerminalDock /></TooltipProvider></StrictMode>))
    expect(request.mock.calls.some(([, method]) => method === 'term.open')).toBe(false)
    expect(useTerminalDock.getState().preferences[threadTerminalScope('host', '/work', 'claude', 's2')]?.activeId).toBe('a2')
    expect(useTerminalDock.getState().launches).toHaveLength(0)
    await act(() => dock.focus({ ...project, termId: 'a1' }))
    // 当前显示的 Agent 终端排在开头，另一个运行中的 Agent 终端只在侧栏出现。
    expect(tabLabels()).toEqual(['新对话', 'sh 1'])
    await act(() => dock.focus({ ...project, termId: 'shell' }))
    expect(tabLabels()).toEqual(['sh 1'])
    await act(() => dock.focus({ ...project, termId: 'a2' }))
    expect(tabLabels()).toEqual(['新对话'])
    await act(() => useTerminalDock.getState().drop('host', 'a2'))
    expect(tabLabels()).toEqual([])
  } finally {
    await act(() => root.unmount())
    useCodex.setState(codex, true)
    useTargets.setState(targets, true)
    useTerminalDock.setState(dock, true)
    useAgentTerminals.setState(agentTerminals, true)
    request.mockReset()
    vi.unstubAllGlobals()
  }
})

it('终端聊天在输入框底栏显示当前目标的 CPU 和内存，收起快捷键栏不挪动或重复采样', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const codex = useCodex.getState()
  const targets = useTargets.getState()
  const dock = useTerminalDock.getState()
  const agentTerminals = useAgentTerminals.getState()
  const { settings } = useSettings.getState()
  const project = { targetId: 'host', cwd: '/work' }
  const info: TermInfo = {
    termId: 'chat', cwd: project.cwd, shell: '/bin/sh', args: [], pid: 1,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude', sessionId: 'session' }, terminalChat: true, agentCwd: '/worktrees/feature/src',
  }
  const call = vi.spyOn(backend, 'call').mockImplementation(async (_method, params) => {
    if (params && 'method' in params && params.method === 'system.metrics') {
      return { cpuThreads: 8, cpuUsage: 96.7, memoryUsed: Math.round(19.4 * 1024 ** 3), memoryTotal: Math.round(46.3 * 1024 ** 3) }
    }
    return { entries: [], writable: false, revision: '1' }
  })
  request.mockImplementation(async (_targetId, method, params) => {
    if (method === 'term.list') return { terminals: [info] }
    if (method === 'git.branchStatus') return (params as { cwd: string }).cwd === info.cwd
      ? { root: '/work', branch: 'main', ahead: 0, behind: 0 }
      : { root: '/worktrees/feature', branch: 'feature', ahead: 0, behind: 0 }
    return {}
  })
  useCodex.setState({ currentTargetId: project.targetId, currentCwd: project.cwd, currentThreadId: null, openingThread: null })
  useTargets.setState({
    targets: [{ id: 'host', kind: 'ssh', name: '主机', host: 'example', port: 22, username: 'dev', auth: { kind: 'agent' } }],
    states: { host: { id: 'host', state: 'ready' } },
  })
  const configure = (collapsed: boolean, showResourceMetrics = true) => useSettings.setState({ settings: {
    ...settings, agents: { host: { claude: { enabled: true, terminalView: 'chat' } } },
    general: { ...settings.general, showResourceMetrics },
    terminalShortcuts: { keys: [], hidden: [], collapsed },
  } })
  configure(true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const metrics = () => host.querySelectorAll('[aria-label$="查看资源占用"]')
  subscribe.mockClear()
  try {
    await act(() => root.render(<TooltipProvider><TerminalDock /></TooltipProvider>))
    await act(() => dock.focus({ ...project, termId: info.termId }))
    await act(async () => { await vi.dynamicImportSettled() })
    expect(call).toHaveBeenCalledWith('server.req', { targetId: 'host', method: 'system.metrics' })
    expect(metrics()).toHaveLength(1)
    const badge = metrics()[0]!
    expect(request).toHaveBeenCalledWith('host', 'git.branchStatus', { cwd: '/worktrees/feature/src' })
    expect(badge.closest('.qn-vt-composer')?.querySelector('[data-qn-tip^="Git 工作区"]')?.getAttribute('data-qn-tip'))
      .toBe('Git 工作区\n/worktrees/feature')
    expect(badge.closest('.qn-vt-composer')?.textContent).toContain('/worktrees/feature')
    expect(badge.closest('.qn-vt-composer')?.textContent).not.toContain('/worktrees/feature/src')
    await act(() => {
      for (const [name, listener] of subscribe.mock.calls) {
        if (name === 'term.activity') listener('host', { termId: info.termId, busy: false, agentCwd: info.cwd })
      }
    })
    expect(badge.closest('.qn-vt-composer')?.querySelector('[data-qn-tip^="Git 工作区"]')?.getAttribute('data-qn-tip'))
      .toBe('Git 工作区\n/work')
    expect(badge.querySelector('.text-qn-danger')?.textContent).toBe('96.7%')
    expect(badge.textContent).toContain('内存 19.4/46.3 GiB')
    await act(() => configure(false))
    expect(metrics()).toHaveLength(1)
    expect(metrics()[0]).toBe(badge)
    await act(() => configure(true, false))
    expect(metrics()).toHaveLength(0)
    await act(() => configure(true))
    const switchTo = (label: string) => act(() => [...host.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')]
      .find((button) => button.textContent === label)!.click())
    await switchTo('双窗')
    expect(metrics()).toHaveLength(1)
    expect(metrics()[0]?.closest('.qn-vt-composer')).toBeTruthy()
    await act(() => configure(false))
    expect(metrics()).toHaveLength(1)
    await act(() => configure(true))
    await switchTo('终端')
    expect(metrics()).toHaveLength(1)
    expect(metrics()[0]?.closest('.qn-vt-composer')).toBeNull()
    await switchTo('聊天')
    expect(metrics()).toHaveLength(1)
    expect(metrics()[0]?.closest('.qn-vt-composer')).toBeTruthy()
    await act(() => dock.close())
    expect(metrics()).toHaveLength(0)
  } finally {
    await act(() => root.unmount())
    host.remove()
    call.mockRestore()
    useSettings.setState({ settings })
    useCodex.setState(codex, true)
    useTargets.setState(targets, true)
    useTerminalDock.setState(dock, true)
    useAgentTerminals.setState(agentTerminals, true)
    request.mockReset()
    vi.unstubAllGlobals()
  }
})

it('终端标签从当前运行的会话创建分支，使用切换后的 ID 并保留来源终端', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const codex = useCodex.getState()
  const targets = useTargets.getState()
  const dock = useTerminalDock.getState()
  const terminals = useAgentTerminals.getState()
  const source: TermInfo = {
    termId: 'original', cwd: '/work', shell: 'claude', args: [], pid: 1, backend: 'python', supportsResize: true,
    alive: true, busy: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1, agent: { kind: 'claude', sessionId: 'old' },
  }
  const forked: TermInfo = { ...source, termId: 'forked', startedAt: 2, agent: { kind: 'claude', sessionId: 'new' } }
  const tabs: TermInfo[] = [source]
  request.mockImplementation(async (_targetId, method, params) => {
    if (method === 'term.list') return { terminals: [...tabs] }
    if (method === 'term.open') {
      forked.termId = (params as TermInfo).termId
      tabs.push(forked)
      return forked
    }
    return {}
  })
  useCodex.setState({ currentTargetId: 'host', currentCwd: source.cwd, currentThreadId: null, openingThread: null })
  useTargets.setState({ states: { host: { id: 'host', state: 'ready' } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider><TerminalDock /></TooltipProvider>))
    await act(() => dock.focus({ targetId: 'host', cwd: source.cwd, termId: source.termId }))
    await act(() => terminals.followSession('host', source.termId, { kind: 'claude', sessionId: 'current' }))
    await act(() => host.querySelector('.qn-terminal-tab')!
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 })))
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent === '创建分支对话')
    await act(() => item!.click())
    expect(request).toHaveBeenCalledWith('host', 'term.open', {
      cwd: '/work', termId: expect.any(String), agent: { kind: 'claude', from: 'current', fork: true, forkName: '新对话（分支）' },
    })
    expect(request.mock.calls.some(([, method]) => method === 'term.close')).toBe(false)
    const group = threadTerminalScope('host', '/work', 'claude', 'new')
    expect(useTerminalDock.getState().preferences[group]?.activeId).toBe(forked.termId)
    expect(currentTerminalScope(useCodex.getState())).toBe(group)
    expect(useTerminalDock.getState().preferences[terminalScope('host', '/work')]?.activeId).toBe('original')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(codex, true)
    useTargets.setState(targets, true)
    useTerminalDock.setState(dock, true)
    useAgentTerminals.setState(terminals, true)
    request.mockReset()
    vi.unstubAllGlobals()
  }
})

it.each(['排队消息', '欢迎页首条消息', '旧目标首条消息'])('%s在终端就绪后自动发送一次，未就绪时先显示在输入框', async (source) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const codex = useCodex.getState()
  const targets = useTargets.getState()
  const dock = useTerminalDock.getState()
  const agents = useAgentTerminals.getState()
  const targetId = 'host'
  const cwd = '/work'
  const scope = terminalScope(targetId, cwd)
  const info: TermInfo = {
    termId: 'forked-chat', cwd, shell: '/bin/sh', args: [], pid: 1, backend: 'python', supportsResize: true,
    alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1, terminalChat: source !== '旧目标首条消息',
    agent: { kind: 'claude', sessionId: 'forked-session', from: 'source', fork: true },
  }
  request.mockImplementation(async (_target, method) => method === 'term.list' ? { terminals: [] } : method === 'term.open' ? info : {})
  const read = Promise.withResolvers<{ entries: []; writable: true; revision: '0'; status: { state: 'idle'; source: 'hook' } }>()
  const inputs: { action: string; text?: string }[] = []
  const rpc = vi.spyOn(backend, 'call').mockImplementation(async (method, params) => {
    if (method !== 'server.req' || !params || !('method' in params)) return {} as never
    if (params.method === 'term.chatRead') return read.promise
    if (params.method === 'term.chatInput') {
      inputs.push(params.params as typeof inputs[number])
      throw new Error('到此为止')
    }
    return {} as never
  })
  const rule = '─'.repeat(80)
  screen.mockReturnValue([rule, '❯ ', rule])
  useCodex.setState({ currentTargetId: targetId, currentCwd: cwd, currentThreadId: null, openingThread: null })
  useTargets.setState({ states: { [targetId]: { id: targetId, state: 'ready' } } })
  useTerminalDock.setState({ openScopes: new Set([scope]) })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const input = () => host.querySelector<HTMLTextAreaElement>('.qn-composer-editor textarea')
  try {
    await act(() => root.render(<TooltipProvider><TerminalDock /></TooltipProvider>))
    const onAccepted = vi.fn()
    await act(() => openAgentTerminal(targetId, cwd, { kind: 'claude', from: 'source', fork: true }, undefined, source === '排队消息'
      ? { draft: '接着做下一步', draftFiles: [], initialView: 'chat' }
      : { firstMessage: { draft: { text: '接着做下一步', files: [] }, onAccepted }, initialView: 'chat' }))
    await act(() => vi.dynamicImportSettled())
    if (source === '旧目标首条消息') {
      expect(onAccepted).not.toHaveBeenCalled()
      expect(useCodex.getState().notice).toContain('消息已保留')
      expect(input()).toBeNull()
      return
    }
    expect(onAccepted).toHaveBeenCalledTimes(source === '欢迎页首条消息' ? 1 : 0)
    expect(input()?.value).toBe('接着做下一步')
    expect(inputs).toEqual([])
    await act(() => read.resolve({ entries: [], writable: true, revision: '0', status: { state: 'idle', source: 'hook' } }))
    await vi.waitFor(() => expect(inputs.some((item) => item.text === '接着做下一步')).toBe(true))
    // 未送达时正文放回输入框，不再自动重发。
    await vi.waitFor(() => expect(input()?.value).toBe('接着做下一步'))
    const attempts = inputs.length
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
    expect(inputs).toHaveLength(attempts)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(codex, true)
    useTargets.setState(targets, true)
    useTerminalDock.setState(dock, true)
    useAgentTerminals.setState(agents, true)
    request.mockReset()
    rpc.mockRestore()
    screen.mockReset().mockReturnValue(null)
    vi.unstubAllGlobals()
  }
})
