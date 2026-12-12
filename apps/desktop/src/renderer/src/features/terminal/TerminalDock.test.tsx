// @vitest-environment jsdom
import type { TermInfo } from '@qn/protocol'
import { act, StrictMode, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { openOriginConversation, openWorkerThread, useDelegation } from '../delegation/delegationStore'
import { openAgentTerminal } from './agentConversation'
import { useAgentTerminals } from './agentTerminals'
import { terminalScope, useTerminalDock } from './dockState'
import { TerminalDock } from './TerminalDock'

const request = vi.hoisted(() => vi.fn<(targetId: string, method: string, params: unknown) => Promise<unknown>>())
vi.mock('../workspace/serverCall', () => ({ serverCall: request, onServerEvt: () => () => undefined }))
vi.mock('./terminalSession', async (importOriginal) => ({
  ...await importOriginal<typeof import('./terminalSession')>(),
  mountTerminalSession: () => ({ setReady() {}, setVisible() {}, setInteractive() {}, setFont() {}, setGpuAcceleration() {}, dispose() {} }),
}))
vi.mock('../../lib/cn', () => ({ cn: (...classes: unknown[]) => classes.filter(Boolean).join(' ') }))
vi.mock('../../components/ui', () => ({
  EmptyState: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ErrorNote: ({ message }: { message: string }) => <p>{message}</p>,
  IconButton: ({ label, children, disabled, onClick, 'aria-expanded': expanded }: {
    label: string; children: ReactNode; disabled?: boolean; onClick?: () => void; 'aria-expanded'?: boolean
  }) => <button aria-label={label} aria-expanded={expanded} disabled={disabled} onClick={onClick}>{children}</button>,
  Spinner: ({ label }: { label: string }) => <p>{label}</p>,
}))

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

it('Claude 派发在原终端失效后只续接一次，之后重复查看同一标签', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const codex = useCodex.getState()
  const targets = useTargets.getState()
  const dock = useTerminalDock.getState()
  const terminals = useAgentTerminals.getState()
  const delegation = useDelegation.getState()
  const task = {
    id: 'task', agent: 'claude', cwd: 'C:\\repo', status: 'completed', turns: 1, createdAt: 1, updatedAt: 1,
    originTargetId: 'local', workerTargetId: 'host', prompt: 'check', threadId: 'sid', termId: 'old',
  } as const
  const resumed: TermInfo = {
    termId: 'resumed', cwd: 'c:/repo', shell: 'powershell', args: [], pid: 1,
    backend: 'conpty', supportsResize: true, alive: true, lastSeq: 1,
    cols: 80, rows: 24, startedAt: 1, agent: { kind: 'claude', sessionId: 'sid', from: 'sid' },
  }
  const remote: TermInfo[] = [{ ...resumed, termId: 'old', agent: { kind: 'claude', sessionId: 'other' } }]
  let finishOpen!: () => void
  const opening = new Promise<void>((resolve) => { finishOpen = resolve })
  request.mockImplementation(async (_targetId, method) => {
    if (method === 'term.list') return { terminals: [...remote] }
    if (method === 'term.open') {
      await opening
      remote.push(resumed)
      return resumed
    }
    return {}
  })
  useCodex.setState({ currentTargetId: 'host', currentCwd: task.cwd, currentThreadId: null, openingThread: null })
  useTargets.setState({ selectedId: 'host', states: { host: { id: 'host', state: 'ready' } } })
  useTerminalDock.setState({ openScopes: new Set(), preferences: {}, owners: {} })
  useAgentTerminals.setState({ links: {}, entries: {} })
  const host = document.createElement('div')
  const root = createRoot(host)
  const opens = () => request.mock.calls.filter(([, method]) => method === 'term.open')
  const scope = terminalScope('host', task.cwd)

  try {
    await act(() => root.render(<StrictMode><TooltipProvider><TerminalDock /></TooltipProvider></StrictMode>))
    await act(() => openWorkerThread(task))
    expect(opens()).toEqual([['host', 'term.open', { cwd: task.cwd, agent: { kind: 'claude', from: 'sid' } }]])
    await act(() => openWorkerThread(task))
    expect(opens()).toHaveLength(1)
    await act(async () => {
      finishOpen()
      await vi.dynamicImportSettled()
    })
    const screen = '[data-terminal-input][aria-hidden="false"]'
    const terminal = host.querySelector(screen)
    expect(terminal).not.toBeNull()
    expect(useTerminalDock.getState().preferences[scope]?.activeId).toBe(resumed.termId)

    await act(() => dock.close())
    // 模拟切回目标时关联还没刷新，只能从目标终端列表匹配会话。
    await act(() => useAgentTerminals.setState({ links: {}, entries: {} }))
    await act(() => openWorkerThread(task))
    await act(() => openWorkerThread({ ...task, termId: undefined }))
    expect(useTerminalDock.getState().preferences[scope]?.activeId).toBe(resumed.termId)
    expect(host.querySelector(screen)).toBe(terminal)
    expect(opens()).toHaveLength(1)

    await act(() => dock.close())
    remote[1] = { ...resumed, alive: false, exit: { code: 0, signal: null, reason: 'hibernated' } }
    await act(() => openWorkerThread({ ...task, termId: undefined }))
    expect(useTerminalDock.getState().preferences[scope]?.activeId).toBe(resumed.termId)
    expect(opens()).toHaveLength(1)
  } finally {
    finishOpen()
    await act(() => root.unmount())
    useCodex.setState(codex, true)
    useTargets.setState(targets, true)
    useTerminalDock.setState(dock, true)
    useAgentTerminals.setState(terminals, true)
    useDelegation.setState(delegation, true)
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
  let finishStarting = () => {}
  const starting = new Promise<void>((resolve) => { finishStarting = resolve })
  request.mockImplementation(async (_targetId, method, params) => {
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
    await act(() => openAgentTerminal(project.targetId, project.cwd, { kind: 'codex' }))
    expect(request).toHaveBeenCalledWith('host', 'term.open', {
      cwd: '/work', termId: expect.any(String), agent: { kind: 'codex' },
    })
    expect(pane()?.style.height).toBe('')

    await act(() => useCodex.setState({ currentThreadId: 'thread-b' }))
    expect(pane()?.classList.contains('hidden')).toBe(true)
    await act(() => dock.toggle())
    expect(pane()?.style.height).toBe('264px')
    expect(selectedTab()).toBeUndefined()
    await act(finishStarting)
    expect(selectedTab()).toBeUndefined()
    await act(() => dock.openNew(project))
    expect(selectedTab()).toBe('bash 1')

    await act(() => useCodex.setState({ currentThreadId: 'thread-a' }))
    expect(pane()?.classList.contains('hidden')).toBe(false)
    expect(selectedTab()).toBe('新对话')
    expect(host.textContent).not.toContain('bash 1')
    await act(() => useCodex.setState({ currentAgent: 'claude' }))
    expect(pane()?.classList.contains('hidden')).toBe(true)
    await act(() => useCodex.setState({ currentThreadId: null }))
    await act(() => dock.toggle())
    expect(selectedTab()).toBe('sh 1')
    expect(host.textContent).not.toContain('新对话')
    expect(host.textContent).not.toContain('bash 1')

    // 显式从侧栏转到聊天 A 的终端时，只在项目草稿页接回该标签。
    const agentTab = tabs.find((tab) => tab.agent)!
    await act(() => useCodex.setState({ currentThreadId: 'thread-b', currentAgent: 'codex' }))
    await act(() => dock.focus({ ...project, termId: agentTab.termId }))
    expect(useCodex.getState().currentThreadId).toBeNull()
    expect(selectedTab()).toBe('新对话')
    await act(() => useCodex.setState({ currentThreadId: 'thread-b' }))
    expect(selectedTab()).toBe('bash 1')
    expect(host.textContent).not.toContain('Codex')
    expect(request.mock.calls.filter(([, method]) => method === 'term.open')).toHaveLength(2)
    expect(request.mock.calls.some(([, method]) => method === 'term.close')).toBe(false)
  } finally {
    finishStarting()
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

it('运行中的 Agent 终端不占标签，只在当前显示时单独列出；侧栏结束后同步移除', async () => {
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
    await act(() => root.render(<StrictMode><TooltipProvider><TerminalDock /></TooltipProvider></StrictMode>))
    await act(() => dock.focus({ ...project, termId: 'a1' }))
    // 当前显示的 Agent 终端排在开头，另一个运行中的 Agent 终端只在侧栏出现。
    expect(tabLabels()).toEqual(['新对话', 'sh 1'])
    await act(() => dock.focus({ ...project, termId: 'shell' }))
    expect(tabLabels()).toEqual(['sh 1'])
    await act(() => dock.focus({ ...project, termId: 'a2' }))
    expect(tabLabels()).toEqual(['新对话', 'sh 1'])
    await act(() => useTerminalDock.getState().drop('host', 'a2'))
    expect(tabLabels()).toEqual(['sh 1'])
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

it('终端任务卡片保持派发顺序，切换终端后隐藏另一终端的任务', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const codex = useCodex.getState()
  const targets = useTargets.getState()
  const dock = useTerminalDock.getState()
  const layout = useDock.getState()
  const projects = useProjects.getState()
  const delegation = useDelegation.getState()
  const agentTerminals = useAgentTerminals.getState()
  const project = { targetId: 'host', cwd: '/work' }
  const terminal: TermInfo = {
    termId: 'delegating', cwd: project.cwd, shell: '/bin/sh', args: [], pid: 1,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1,
    agent: { kind: 'claude' }, delegationReady: true,
  }
  request.mockImplementation(async (_targetId, method) => method === 'term.list' ? {
    terminals: [terminal, { ...terminal, termId: 'other', startedAt: 2 }],
  } : {})
  useCodex.setState({ currentTargetId: project.targetId, currentCwd: project.cwd, currentThreadId: null, openingThread: null })
  useTargets.setState({ selectedId: 'host', states: { host: { id: 'host', state: 'ready' } } })
  useProjects.setState({ projects: [{ id: 'project', targetId: 'host', path: '/work', name: 'work', trusted: true, lastOpenedAt: 1 }] })
  useDock.setState({ view: 'delegations' })
  const task = {
    id: 'task', agent: 'claude', cwd: '/elsewhere', status: 'running', turns: 1, createdAt: 1, updatedAt: 3,
    originTargetId: 'host', originTerminalId: terminal.termId, originThreadId: 'claude-session', originCwd: '/work',
    workerTargetId: 'worker', prompt: 'task prompt', result: 'worker result',
  } as const
  const otherTask = { ...task, id: 'second', agent: 'codex', prompt: 'second prompt', createdAt: 2 } as const
  useDelegation.setState({
    settings: { ...delegation.settings, enabled: true, coordinators: ['host'] },
    tasks: { task, second: otherTask },
  })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)

  try {
    await act(() => root.render(<TooltipProvider><TerminalDock /></TooltipProvider>))
    await act(() => openOriginConversation(task))
    expect(useDock.getState().view).toBe('chat')
    expect(useCodex.getState().currentThreadId).toBeNull()
    expect(host.textContent).toContain('2 个执行方')
    const cards = () => Array.from(host.querySelectorAll('ul > li'), (card) => card.textContent)
    const expectCardOrder = () => expect(cards()).toEqual([expect.stringContaining('task prompt'), expect.stringContaining('second prompt')])
    expectCardOrder()
    await act(() => useDelegation.getState().receive({ ...otherTask, updatedAt: 4, activity: 'checking files' }))
    expectCardOrder()
    expect(cards()[1]).toContain('checking files')
    await act(() => useDelegation.getState().receive({ ...otherTask, status: 'waiting', updatedAt: 5 }))
    expectCardOrder()
    await act(() => useDelegation.getState().receive({ ...task, status: 'completed', updatedAt: 5 }))
    expectCardOrder()
    expect(cards()[0]).toContain('已完成')

    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="派发给其他 Agent"]')!.click())
    expect(useDelegation.getState().dispatch).toEqual({ ...project, terminalId: terminal.termId })
    await act(() => dock.focus({ ...project, termId: 'other' }))
    expect(host.textContent).not.toContain('2 个执行方')
    const tab = host.querySelector('button[aria-pressed="true"]')!.parentElement!
    await act(() => tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 })))
    expect(document.querySelector('[role="menu"][aria-label="终端标签操作"]')?.textContent).toContain('复制派发说明')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(codex, true)
    useTargets.setState(targets, true)
    useTerminalDock.setState(dock, true)
    useDock.setState(layout, true)
    useProjects.setState(projects, true)
    useDelegation.setState(delegation, true)
    useAgentTerminals.setState(agentTerminals, true)
    request.mockReset()
    vi.unstubAllGlobals()
  }
})
