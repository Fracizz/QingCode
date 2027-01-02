// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { sessionKey } from '../../lib/agents'
import * as backend from '../../lib/backend'
import { backendTransportIo } from '../../lib/codexTransport'
import { duplicateTitleSuffixes, threadKey, toThreadSummaries, type ThreadSummary } from '../../lib/threads'
import { useCodex } from '../../store/codex'
import { threadListKey } from '../../store/codexState'
import { threadPrefsKey, useModels } from '../../store/models'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { useThreadPrefs } from '../../store/threadPrefs'
import piLogo from '../pi-logo.svg'
import { TooltipProvider, tooltipDelay } from '../primitives'
import { useAgentTerminals, type AgentTerminalEntry } from '../../features/terminal/agentTerminals'
import { useProjectLaunches, useTerminalDock } from '../../features/terminal/dockState'
import { defaultAppSettings, mergeAppSettings } from '../../features/settings/settingsModel'
import { useSettings } from '../../features/settings/settingsStore'
import { WelcomePane } from './WelcomePane'
import { LaunchingTerminalRow, TerminalPendingThreadRow, ThreadRow } from './ThreadRow'

it.each([
  { agent: 'codex', label: 'Codex', model: 'gpt-5.5', modelLabel: 'gpt-5.5' },
  { agent: 'claude', label: 'Claude', model: 'claude-opus-5-5', modelLabel: 'Opus 5.5' },
  { agent: 'pi', label: 'Pi', model: 'openai/gpt-5.5', modelLabel: 'openai/gpt-5.5' },
] as const)('对话行显示 $label 的图标，提示卡显示会话模型和精确到秒的时间', async ({ agent, label, model, modelLabel }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const createdAt = new Date(2026, 10, 30, 11, 23, 14).getTime()
  const updatedAt = createdAt + 27_000
  const targetId = 'local'
  const [thread] = toThreadSummaries([{ id: 'thread', name: '拉取代码', cwd: '/project', createdAt: createdAt / 1000, updatedAt, model }], agent)
  const { sessions } = useCodex.getState()
  const { threadPrefs } = useModels.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const render = (summary: ThreadSummary, sortable = false) => root.render(
    <TooltipProvider><ThreadRow thread={summary} targetId={targetId} current={false} onActivate={() => {}} sortProps={sortable ? {} : undefined} /></TooltipProvider>,
  )

  try {
    await act(() => render(thread!, true))
    const mark = host.querySelector(`[data-qn-tip="${label}"] > ${agent === 'pi' ? 'img' : 'svg'}`)
    expect(mark).toBeTruthy()
    if (agent === 'pi') expect(mark?.getAttribute('src')).toBe(piLogo)
    await act(() => host.querySelector('button')!.focus())
    const preview = () => document.querySelector('[role="tooltip"]')?.textContent
    expect(preview()).toContain(`模型${modelLabel}`)
    expect(preview()).toMatch(/创建时间\s*2026.*11:23:14/)
    expect(preview()).toMatch(/更新时间\s*2026.*11:23:41/)
    expect([...document.querySelectorAll('[role="tooltip"] kbd')].map((key) => key.textContent)).toEqual(['Alt+↑', 'Alt+↓'])
    await act(() => render({ ...thread!, createdAt: undefined }))
    expect(preview()).not.toContain('创建时间')
    expect(preview()).toMatch(/更新时间\s*2026.*11:23:41/)
    expect(preview()).not.toContain('拖动排序')

    const view = { id: thread!.id, status: 'idle', activeTurnId: null, items: [], pendingApprovals: [],
      lastTurnConfig: { model: 'reported-model', effort: null } }
    await act(() => useCodex.setState({ sessions: { ...sessions,
      [sessionKey(targetId, agent)]: { state: { threads: { [thread!.id]: view } } },
    } } as never))
    expect(preview()).toContain('模型reported-model')

    await act(() => {
      useCodex.setState({ sessions })
      useModels.setState({ threadPrefs: { ...threadPrefs,
        [threadPrefsKey(targetId, agent, thread!.id)]: { model: 'unsent-selection', effort: null, serviceTier: null },
      } })
      render({ ...thread!, model: undefined })
    })
    expect(preview()).not.toContain('模型')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState({ sessions })
    useModels.setState({ threadPrefs })
    vi.unstubAllGlobals()
  }
})

it.each([
  ['悬停等待中', '失焦'],
  ['已悬停显示', '失焦'],
  ['键盘聚焦', '失焦'],
  ['已悬停显示', '隐藏'],
] as const)('%s 的对话提示在窗口%s时收起，返回后等待新操作', async (state, deactivation) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const thread: ThreadSummary = {
    id: 'thread-preview', title: '对话标题', preview: '对话摘要', cwd: '/project', updatedAt: 0, agent: 'codex',
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(<TooltipProvider delayDuration={tooltipDelay}>
      <ThreadRow thread={thread} targetId="local" current={false} onActivate={() => {}} />
    </TooltipProvider>))
    const title = host.querySelector('button')!
    const tooltip = () => document.querySelector('[role="tooltip"]')?.textContent
    const move = () => title.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, cancelable: true }))
    const focus = () => title.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))

    await act(() => {
      if (state === '键盘聚焦') title.focus()
      else move()
      if (state === '已悬停显示') vi.advanceTimersByTime(tooltipDelay)
    })
    if (state === '悬停等待中') expect(tooltip()).toBeUndefined()
    else expect(tooltip()).toContain(thread.preview)

    await act(() => {
      if (deactivation === '隐藏') {
        hidden.mockReturnValue(true)
        document.dispatchEvent(new Event('visibilitychange'))
      } else window.dispatchEvent(new Event('blur'))
    })
    expect(tooltip()).toBeUndefined()

    await act(() => {
      if (deactivation === '隐藏') {
        hidden.mockReturnValue(false)
        document.dispatchEvent(new Event('visibilitychange'))
      }
      window.dispatchEvent(new Event('focus'))
      if (state === '键盘聚焦') focus()
      else move()
      vi.advanceTimersByTime(tooltipDelay)
    })
    expect(tooltip()).toBeUndefined()

    await act(() => {
      if (state === '键盘聚焦') {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
        focus()
      } else {
        title.dispatchEvent(new MouseEvent('pointerout', { bubbles: true }))
        move()
        vi.advanceTimersByTime(tooltipDelay)
      }
    })
    expect(tooltip()).toContain(thread.preview)
  } finally {
    await act(() => root.unmount())
    host.remove()
    hidden.mockRestore()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('打开有新结果的会话后移除未读图标，同时保留当前会话选中态', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const thread: ThreadSummary = {
    id: 'thread', title: '拉取代码', preview: '', cwd: '/project', updatedAt: Date.now(),
    agent: 'codex', activity: 'completed',
  }
  const targetId = 'local'
  const key = threadKey(thread.agent, thread.id)
  const { openThread } = useCodex.getState()
  const prefs = useThreadPrefs.getState()
  prefs.setUnread(targetId, key, true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const render = (current: boolean) => root.render(
    <TooltipProvider>
      <ThreadRow thread={thread} targetId={targetId} current={current} onActivate={() => {}} />
    </TooltipProvider>,
  )
  const open = vi.fn(async () => {
    useThreadPrefs.getState().setUnread(targetId, key, false)
    render(true)
  })
  useCodex.setState({ openThread: open })

  try {
    await act(() => render(false))
    expect(host.querySelector('[aria-label="有新结果"] svg.lucide-circle-check')).toBeTruthy()
    // 完成通知据此判断侧栏是否已标出结果，当前行不显示标记，也就不带该属性。
    expect(host.querySelector(`[data-result-row="${targetId}/${key}"]`)).toBeTruthy()
    expect(host.querySelector('button')?.textContent).toBe(thread.title)

    await act(() => host.querySelector('button')!.click())
    expect(open).toHaveBeenCalledExactlyOnceWith(thread.id, thread.agent)
    expect(host.querySelector('button[aria-current="true"]')).toBeTruthy()
    expect(host.querySelector('[data-result-row]')).toBeNull()
    expect(host.querySelector('[role="img"]')).toBeNull()

    await act(() => render(false))
    expect(host.querySelector('[role="img"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState({ openThread })
    useThreadPrefs.setState(prefs)
    vi.unstubAllGlobals()
  }
})

it('选择终端聊天时，点击已有 Claude 对话只在原行显示启动状态，新建和分支才增加占位行', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const thread: ThreadSummary = { id: 'original', title: '附件名称缩略与滚动UI', preview: '', cwd: '/project', updatedAt: 0, agent: 'claude' }
  const dock = useTerminalDock.getState()
  const previousSettings = useSettings.getState()
  useSettings.setState({ settings: mergeAppSettings(defaultAppSettings(), { agents: { local: { claude: { terminalView: 'chat' } } } }) })
  const project = { targetId: 'local', cwd: thread.cwd }
  function Rows() {
    const launches = useProjectLaunches(project.targetId, project.cwd)
    return <>
      {launches.map((launch) => <LaunchingTerminalRow key={launch.id} launch={launch} />)}
      <ThreadRow thread={thread} targetId={project.targetId} current={false} onActivate={() => {}} />
    </>
  }
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider><Rows /></TooltipProvider>))
    const row = host.querySelector('button')!
    await act(() => row.click())
    const request = useTerminalDock.getState().newRequest!
    expect(request.agent).toEqual({ kind: 'claude', from: thread.id })
    expect(host.textContent).not.toContain('新对话')
    expect(row.textContent).toContain(thread.title)
    expect(row.getAttribute('aria-busy')).toBe('true')
    // 面板已消费请求，term.open 还未返回，再点一次也不能排入第二次续接。
    await act(() => useTerminalDock.setState({ newRequest: null }))
    await act(() => row.click())
    expect(useTerminalDock.getState().newRequest).toBeNull()
    await act(() => dock.bindLaunch(request.launchId!, 'term-1'))
    expect(row.getAttribute('aria-busy')).toBe('true')
    await act(() => dock.finishLaunch(request.launchId))
    expect(row.getAttribute('aria-busy')).toBe('false')
    await act(() => dock.openNew({ ...project, agent: { kind: 'claude', from: thread.id, fork: true } }))
    expect(host.textContent).toContain('新对话')
    expect(row.getAttribute('aria-busy')).toBe('false')
    await act(() => dock.openNew({ ...project, agent: { kind: 'claude' } }))
    expect(host.textContent).toContain('新对话')
  } finally {
    await act(() => root.unmount())
    useTerminalDock.setState(dock, true)
    useSettings.setState(previousSettings, true)
    vi.unstubAllGlobals()
  }
})

it('终端对话的右键分支在新终端里分出会话，不走对话分支', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const thread: ThreadSummary = { id: 'cli-thread', title: '终端对话', preview: '', cwd: '/project', updatedAt: 0, agent: 'claude' }
  const before = useCodex.getState()
  const prefs = useThreadPrefs.getState()
  const dock = useTerminalDock.getState()
  const forkThread = vi.fn(async () => true)
  const openNew = vi.fn()
  useCodex.setState({ forkThread })
  useTerminalDock.setState({ openNew })
  useThreadPrefs.getState().markTerminal('local', [threadKey(thread.agent, thread.id)])
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider>
      <ThreadRow thread={thread} targetId="local" current={false} onActivate={() => {}} />
    </TooltipProvider>))
    await act(() => host.querySelector('button')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    const menu = document.querySelector('[role="menu"]')!
    expect(menu.textContent).toContain('在终端中创建分支')
    await act(() => menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true })))
    expect(forkThread).not.toHaveBeenCalled()
    expect(openNew).toHaveBeenCalledExactlyOnceWith({
      targetId: 'local', cwd: '/project', agent: { kind: 'claude', from: 'cli-thread', fork: true, forkName: '终端对话（分支）' },
    })
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState({ forkThread: before.forkThread })
    useTerminalDock.setState({ openNew: dock.openNew })
    useThreadPrefs.setState(prefs)
    vi.unstubAllGlobals()
  }
})

it.each(['running', 'pending', 'input'] as const)('Codex 对话处于 %s 时可用右键快捷键分支，归档须先确认', async (activity) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const thread: ThreadSummary = {
    id: 'live-thread', title: '正在运行的对话', preview: '', cwd: '/project', updatedAt: 0,
    agent: 'codex', activity,
  }
  const before = useCodex.getState()
  const forkThread = vi.fn(async () => true)
  const archiveThread = vi.fn(async () => true)
  useCodex.setState({ forkThread, archiveThread })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(<TooltipProvider>
      <ThreadRow thread={thread} targetId="local" current={false} onActivate={() => {}} />
    </TooltipProvider>))
    const title = host.querySelector('button')!
    const openMenu = () => act(() => title.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    const press = (key: string) => act(() => document.querySelector('[role="menu"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })))

    await openMenu()
    await press('x')
    expect(forkThread).toHaveBeenCalledExactlyOnceWith(thread.id, thread.agent)

    await openMenu()
    await press('a')
    expect(archiveThread).not.toHaveBeenCalled()
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('归档会结束 Codex 正在执行的工作')
    const confirm = [...dialog.querySelectorAll('button')].find((button) => button.textContent === '归档')!
    await act(() => confirm.click())
    expect(archiveThread).toHaveBeenCalledExactlyOnceWith(thread.id, thread.agent, { targetId: 'local', allowRunning: true })
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState({ forkThread: before.forkThread, archiveThread: before.archiveThread })
    vi.unstubAllGlobals()
  }
})

it.each([
  { agent: 'codex', activity: 'running', warning: '归档会结束 Codex 正在执行的工作' },
  { agent: 'codex', activity: 'pending', warning: '归档会结束 Codex 正在执行的工作' },
  { agent: 'claude', activity: 'running', warning: 'Claude 会继续执行当前工作' },
  { agent: 'claude', activity: 'input', warning: 'Claude 仍会等待你的回应' },
  { agent: 'pi', activity: 'running', warning: 'Pi 会继续执行当前工作' },
  { agent: 'claude', activity: 'idle', warning: null },
  // 只剩后台命令时行首不显示运行或等待，归档仍先确认。
  { agent: 'claude', activity: 'idle', warning: 'Claude 会继续执行当前工作', command: true },
] as const)('$agent 对话处于 $activity 时从侧栏归档（后台命令=$command）', async ({ agent, activity, warning, ...rest }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const thread: ThreadSummary = {
    id: 'thread', title: '拉取代码', preview: '', cwd: '/project', updatedAt: 0, agent, activity,
  }
  const targetId = 'remote'
  const before = useCodex.getState()
  const archiveThread = vi.fn(async () => true)
  const onActivate = vi.fn()
  useCodex.setState({ archiveThread })
  if ('command' in rest) {
    const view = { id: thread.id, status: 'idle', activity: 'completed', activeTurnId: null, items: [], pendingApprovals: [],
      backgroundTasks: [{ id: 'dev', type: 'local_bash', description: 'pnpm dev' }] }
    useCodex.setState({ sessions: { [sessionKey(targetId, agent)]: { state: { threads: { [thread.id]: view } } } } as never })
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(<TooltipProvider>
      <ThreadRow thread={thread} targetId={targetId} current={false} onActivate={onActivate} />
    </TooltipProvider>))
    if ('command' in rest) expect(host.querySelector('[aria-label="等待中"], [aria-label="运行中"]')).toBeNull()
    const archive = host.querySelector<HTMLButtonElement>('[aria-label="归档"]')!
    const dialog = () => document.querySelector('[role="dialog"]')
    const dialogButton = (label: string) => [...dialog()!.querySelectorAll('button')].find((button) => button.textContent === label)!

    await act(() => archive.click())
    expect(onActivate).not.toHaveBeenCalled()
    if (!warning) {
      expect(dialog()).toBeNull()
      expect(archiveThread).toHaveBeenCalledExactlyOnceWith(thread.id, agent, { targetId, allowRunning: false })
      return
    }

    expect(archiveThread).not.toHaveBeenCalled()
    expect(dialog()?.textContent).toContain(warning)
    await act(() => dialogButton('取消').click())
    expect(dialog()).toBeNull()
    expect(archiveThread).not.toHaveBeenCalled()

    await act(() => archive.click())
    await act(() => dialogButton('归档').click())
    expect(archiveThread).toHaveBeenCalledExactlyOnceWith(thread.id, agent, { targetId, allowRunning: true })
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState({ archiveThread: before.archiveThread, sessions: before.sessions })
    vi.unstubAllGlobals()
  }
})

it('归档期间侧栏和最近对话同步显示进度，连点只提交一次，失败后可用右键重试', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const before = useCodex.getState()
  const projects = useProjects.getState()
  const targets = useTargets.getState()
  const prefs = useThreadPrefs.getState()
  const targetId = 'archive-host'
  const cwd = '/project'
  const thread: ThreadSummary = { id: 'slow', title: '等待归档', preview: '', cwd, updatedAt: Date.now(), agent: 'codex' }
  const key = sessionKey(targetId, thread.agent)
  const onActivate = vi.fn()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  vi.spyOn(backend, 'call').mockResolvedValue({ initialize: null, lastSeq: 0, truncated: false })
  vi.spyOn(backendTransportIo, 'onRecv').mockReturnValue(() => {})
  useTargets.setState({ selectedId: targetId, states: { [targetId]: { id: targetId, state: 'ready' } } })
  useProjects.setState({ selectedId: 'p', projects: [{ id: 'p', name: '项目', path: cwd, targetId, trusted: true, lastOpenedAt: 0 }] })
  useCodex.setState({
    currentTargetId: targetId, currentCwd: cwd, currentThreadId: null, notice: null,
    threadLists: { [threadListKey({ targetId, cwd })]: { targetId, cwd, threads: [thread], loading: false, error: null } },
    refreshThreads: async () => {},
  })
  try {
    expect(await before.ensureOpen(targetId, thread.agent)).toBe(true)
    let fail!: () => void
    const request = vi.spyOn(useCodex.getState().sessions[key]!.rpc, 'request')
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error('目标机拒绝归档')) }))
      .mockResolvedValue({})
    await act(() => root.render(<TooltipProvider>
      <section><ThreadRow thread={thread} targetId={targetId} current={false} onActivate={onActivate} /></section>
      <aside><ThreadRow thread={thread} targetId="another" current={false} onActivate={onActivate} /></aside>
      <WelcomePane onConnect={() => {}} onAddTarget={() => {}} />
    </TooltipProvider>))
    const archive = () => host.querySelector<HTMLButtonElement>('section [aria-label="归档"]')
    const recent = () => host.querySelector<HTMLButtonElement>('nav[aria-label="最近对话"] button')
    await act(() => useCodex.setState({ openingThread: { targetId, agent: thread.agent, threadId: thread.id } }))
    expect(archive()?.disabled).toBe(true)
    await act(() => useCodex.setState({ openingThread: null }))
    const button = archive()!
    await act(() => {
      button.click()
      button.click()
    })
    expect(request).toHaveBeenCalledExactlyOnceWith('thread/archive', { threadId: thread.id })
    expect(useCodex.getState().notice).toBeNull()
    expect(archive()).toBeNull()
    expect(host.querySelector('section [role="status"]')?.textContent).toContain('正在归档…')
    expect(host.querySelector('aside [aria-label="归档"]')).toBeTruthy()
    expect(recent()?.disabled).toBe(true)
    expect(recent()?.textContent).toContain('正在归档…')
    expect(onActivate).not.toHaveBeenCalled()

    await act(() => fail())
    expect(useCodex.getState().notice).toContain('目标机拒绝归档')
    expect(recent()?.disabled).toBe(false)
    expect(archive()?.disabled).toBe(false)
    await act(() => host.querySelector('section button')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    await act(() => document.querySelector('[role="menu"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true })))
    expect(request).toHaveBeenCalledTimes(2)
    expect(recent()).toBeNull()
    expect(useCodex.getState().threadChanges.size).toBe(0)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.getState().sessions[key]?.transport.dispose()
    useCodex.setState(before)
    useProjects.setState(projects)
    useTargets.setState(targets)
    useThreadPrefs.setState(prefs)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it('归档已关联终端的对话时，关闭终端期间也防止重复操作，关闭失败保留会话', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const before = useCodex.getState()
  const terminals = useAgentTerminals.getState()
  const thread: ThreadSummary = { id: 'linked', title: '终端对话', preview: '', cwd: '/project', updatedAt: 0, agent: 'claude' }
  useAgentTerminals.setState({ links: { local: { 'claude:linked': { termId: 'term', cwd: thread.cwd } } } })
  let fail!: () => void
  const call = vi.spyOn(backend, 'call').mockImplementation(() => new Promise((_, reject) => {
    fail = () => reject(new Error('终端关闭失败'))
  }))
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider>
      <ThreadRow thread={thread} targetId="local" current={false} onActivate={() => {}} />
    </TooltipProvider>))
    const archive = () => host.querySelector<HTMLButtonElement>('[aria-label="归档"]')
    await act(() => archive()!.click())
    expect(host.querySelector('[role="status"]')?.textContent).toContain('正在归档…')
    expect(archive()).toBeNull()
    await act(() => fail())
    expect(call).toHaveBeenCalledExactlyOnceWith('server.req', { targetId: 'local', method: 'term.close', params: { termId: 'term' } })
    expect(useCodex.getState().notice).toContain('终端关闭失败')
    expect(archive()?.disabled).toBe(false)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(before)
    useAgentTerminals.setState(terminals)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('%s 对话的复制子菜单只显示可用的复制入口', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const thread: ThreadSummary = {
    id: 'copy-thread', title: '拉取代码', preview: '', cwd: '/project', updatedAt: 0, agent,
    storagePath: '/sessions/copy-thread.jsonl',
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider>
      <ThreadRow thread={thread} targetId="local" current={false} onActivate={() => {}} />
    </TooltipProvider>))
    await act(() => host.querySelector('button')!
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    const copy = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((item) => item.textContent === '复制')!
    await act(() => copy.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })))
    const submenu = document.getElementById(copy.getAttribute('aria-controls') ?? '')
    expect(submenu).toBeTruthy()
    expect([...submenu!.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)).toEqual([
      '复制标题', '复制对话 ID', ...(agent !== 'pi' ? ['复制对话存储路径'] : []), '复制 CLI 续聊命令',
    ])
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'pi'] as const)('侧栏仅为支持删除的 Agent 确认删除工作中的会话（%s）', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const thread: ThreadSummary = {
    id: 'thread', title: '拉取代码', preview: '', cwd: '/project', updatedAt: 0,
    agent, activity: agent === 'codex' ? 'pending' : 'running',
  }
  const { deleteThread } = useCodex.getState()
  const remove = vi.fn(async () => true)
  useCodex.setState({ deleteThread: remove })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider>
      <ThreadRow thread={thread} targetId="remote" current={false} onActivate={() => {}} />
    </TooltipProvider>))
    const openMenu = () => act(() => host.querySelector('button')!
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    const removeItem = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((item) => item.textContent === '永久删除')!
    const dialog = () => document.querySelector('[role="dialog"]')
    const dialogButton = (label: string) => [...dialog()!.querySelectorAll('button')].find((button) => button.textContent === label)!

    await openMenu()
    expect(removeItem().hasAttribute('data-disabled')).toBe(agent === 'pi')
    await act(() => removeItem().click())
    expect(remove).not.toHaveBeenCalled()
    if (agent === 'pi') {
      expect(dialog()).toBeNull()
      return
    }
    expect(dialog()?.textContent).toContain('永久删除会结束当前工作')
    await act(() => dialogButton('取消').click())
    expect(remove).not.toHaveBeenCalled()

    await openMenu()
    await act(() => removeItem().click())
    await act(() => dialogButton('永久删除').click())
    expect(remove).toHaveBeenCalledExactlyOnceWith(thread.id, agent, { targetId: 'remote', allowRunning: true })
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState({ deleteThread })
    vi.unstubAllGlobals()
  }
})

it('桌面收到 Claude 的回答确认后，侧栏将待回答切回运行中', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const thread: ThreadSummary = {
    id: 'claude-question', title: '确认目标分支', preview: '', cwd: '/project', updatedAt: Date.now(),
    agent: 'claude', activity: 'input',
  }
  const targetId = 'claude-host'
  const key = sessionKey(targetId, thread.agent)
  const before = useCodex.getState()
  let receive: Parameters<typeof backendTransportIo.onRecv>[0] = () => undefined
  const emit = (msg: unknown) => receive({ targetId, agent: thread.agent, seq: null, msg })
  vi.spyOn(backend, 'call').mockResolvedValue({ initialize: null, lastSeq: 0, truncated: false, capabilities: { chat: true } })
  vi.spyOn(backendTransportIo, 'onRecv').mockImplementation((listener) => {
    receive = listener
    return () => { receive = () => undefined }
  })
  vi.spyOn(backendTransportIo, 'send').mockImplementation(async (_targetId, _agent, msg) => {
    const { id } = msg as { id: number }
    emit({ id, result: { data: [] } })
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    expect(await before.ensureOpen(targetId, thread.agent)).toBe(true)
    emit({ method: 'thread/status/changed', params: {
      threadId: thread.id, status: { type: 'active', activeFlags: ['waitingOnUserInput'] },
    } })
    emit({ id: 'question', method: 'item/tool/requestUserInput', params: {
      threadId: thread.id, turnId: 'turn1', itemId: 'question-item',
      questions: [{ id: 'branch', header: '分支', question: '目标分支？', options: [] }],
    } })
    await act(() => root.render(
      <TooltipProvider>
        <ThreadRow thread={thread} targetId={targetId} current={false} onActivate={() => {}} />
      </TooltipProvider>,
    ))
    expect(host.querySelector('[aria-label="待回答"]')).toBeTruthy()

    await act(() => emit({ method: 'serverRequest/resolved', params: { requestId: 'question' } }))
    expect(host.querySelector('[aria-label="待回答"]')).toBeNull()
    expect(host.querySelector('[aria-label="运行中"]')).toBeTruthy()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.getState().sessions[key]?.transport.dispose()
    useCodex.setState(before)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it.each([
  { agent: 'codex', source: 'list' },
  { agent: 'claude', source: 'prefs' },
  { agent: 'pi', source: 'prefs' },
] as const)('分支对话在时间旁显示分支标记（$agent，来源 $source）', async ({ agent, source }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const targetId = `fork-${agent}`
  const [plain] = toThreadSummaries([{ id: 'plain', name: '原对话', cwd: '/project', updatedAt: Date.now() }], agent)
  const [branch] = toThreadSummaries([{
    id: 'branch', name: '原对话 (2)', cwd: '/project', updatedAt: Date.now(),
    ...(source === 'list' ? { forkedFromId: 'plain' } : {}),
  }], agent)
  if (source === 'prefs') useThreadPrefs.getState().setForkedFrom(targetId, threadKey(agent, 'branch'), 'plain')
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const render = (summary: ThreadSummary) => root.render(
    <TooltipProvider><ThreadRow thread={summary} targetId={targetId} current={false} onActivate={() => {}} /></TooltipProvider>,
  )

  try {
    await act(() => render(plain!))
    expect(host.querySelector('[aria-label="聊天分支"]')).toBeNull()
    await act(() => render(branch!))
    expect(host.querySelector('[aria-label="聊天分支"] svg.lucide-git-branch')).toBeTruthy()
    useThreadPrefs.getState().forget(targetId, threadKey(agent, 'branch'))
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it.each([
  { main: 'idle', spinners: 1, accent: false },
  { main: 'running', spinners: 1, accent: true },
  { main: 'pending', spinners: 1, accent: false },
] as const)('主聊 $main 且侧聊运行时，行尾提示侧聊，同一行最多一个转圈，点击打开主聊并展开侧聊', async ({ main, spinners, accent }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const targetId = 'local'
  const thread: ThreadSummary = { id: 'parent', title: '主聊', preview: '', cwd: '/project', updatedAt: 0, agent: 'claude' }
  const view = (status: 'running' | 'idle', pending = false) => ({
    status, pendingApprovals: pending ? [{ kind: 'command' }] : [],
  })
  const before = useCodex.getState()
  const key = JSON.stringify([targetId, '/project', 'claude', 'parent'])
  const side = {
    targetId, agent: 'claude' as const, cwd: '/project', parentThreadId: 'parent', threadId: 'side', draft: '', draftId: Symbol(),
    annotations: [], open: false, busy: false, firstMessage: '', expired: false, error: null,
  }
  const threads = { parent: view(main === 'running' ? 'running' : 'idle', main === 'pending'), side: view('running') }
  const selectSideChat = vi.fn()
  const openThread = vi.fn(async () => {
    useCodex.setState({ currentTargetId: targetId, currentCwd: '/project', currentAgent: 'claude', currentThreadId: 'parent', openingThread: null })
  })
  const onActivate = vi.fn()
  useCodex.setState({
    openThread, selectSideChat, sideChats: { [key]: side },
    sessions: { [sessionKey(targetId, 'claude')]: { state: { threads } } } as never,
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(<TooltipProvider>
      <ThreadRow thread={thread} targetId={targetId} current={false} onActivate={onActivate} />
    </TooltipProvider>))
    const indicator = host.querySelector<HTMLButtonElement>('[aria-label="侧聊运行中，点击展开"]')!
    expect(indicator).toBeTruthy()
    expect(host.querySelectorAll('svg[class*="spin_2s"]')).toHaveLength(spinners)
    expect(indicator.className.includes('text-qn-accent')).toBe(accent)
    // 行首仍是主聊自己的状态。
    expect(host.querySelector('[role="img"][aria-label="运行中"]') !== null).toBe(main === 'running')

    await act(() => indicator.click())
    expect(onActivate).toHaveBeenCalledOnce()
    expect(openThread).toHaveBeenCalledExactlyOnceWith('parent', 'claude')
    expect(selectSideChat).toHaveBeenCalledExactlyOnceWith(key)

    // 侧聊只等后台任务时保留入口，不转圈。
    const waiting = { ...view('idle'), backgroundTasks: [{ id: 'check', type: 'local_agent', description: '检查' }] }
    await act(() => useCodex.setState({ sessions: { [sessionKey(targetId, 'claude')]: { state: { threads: { ...threads, side: waiting } } } } as never }))
    expect(host.querySelector('[aria-label="侧聊等待中，点击展开"]')).toBeTruthy()
    expect(host.querySelectorAll('svg[class*="spin_2s"]')).toHaveLength(main === 'running' ? 1 : 0)

    // 侧聊停下后提示消失。
    await act(() => useCodex.setState({ sessions: { [sessionKey(targetId, 'claude')]: { state: { threads: { ...threads, side: view('idle') } } } } as never }))
    expect(host.querySelector('[aria-label^="侧聊"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState({
      openThread: before.openThread, selectSideChat: before.selectSideChat, sideChats: before.sideChats, sessions: before.sessions,
      currentTargetId: before.currentTargetId, currentCwd: before.currentCwd, currentAgent: before.currentAgent,
      currentThreadId: before.currentThreadId, openingThread: before.openingThread,
    })
    vi.unstubAllGlobals()
  }
})

it.each([false, true])('终端占位行只能关闭终端（工作中=%s 时先确认）', async (busy) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const original = useAgentTerminals.getState()
  const entry: AgentTerminalEntry = { termId: 't1', cwd: '/project', windows: false, kind: 'claude', startedAt: Date.now() }
  useAgentTerminals.setState({ entries: { local: [entry] }, busy: busy ? { local: { t1: true } } : {} })
  const call = vi.spyOn(backend, 'call').mockResolvedValue(undefined as never)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const activate = vi.fn()
  try {
    await act(() => root.render(<TooltipProvider><TerminalPendingThreadRow entry={entry} title="新对话" targetId="local" projectCwd="/project" onActivate={activate} /></TooltipProvider>))
    expect(host.querySelector('[aria-label="归档"]')).toBeNull()
    expect(host.querySelector('button')?.textContent).toBe('新对话')
    if (busy) {
      await act(() => host.querySelector('button')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
      const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      expect(items.map((item) => item.textContent)).toEqual(['仅关闭终端'])
      await act(() => items[0]!.click())
    } else {
      await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="仅关闭终端"]')!.click())
    }
    expect(activate).not.toHaveBeenCalled()
    if (busy) {
      expect(call).not.toHaveBeenCalled()
      const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent === '关闭')!
      await act(() => confirm.click())
    }
    expect(call).toHaveBeenCalledWith('server.req', { targetId: 'local', method: 'term.close', params: { termId: 't1' } })
    expect(useAgentTerminals.getState().entries.local).toEqual([])
  } finally {
    await act(() => root.unmount())
    host.remove()
    useAgentTerminals.setState(original, true)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('终端标记排在时间之前，没有终端时不留空位（%s）', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const original = useAgentTerminals.getState()
  const thread: ThreadSummary = { id: 'linked', title: '对话', preview: '', cwd: '/project', updatedAt: Date.now(), agent }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const time = () => [...host.querySelectorAll('[aria-hidden="true"]')].find((node) => node.textContent === '刚刚')!
  try {
    useAgentTerminals.setState({ links: {} })
    await act(() => root.render(<TooltipProvider><ThreadRow thread={thread} targetId="local" current={false} onActivate={() => {}} /></TooltipProvider>))
    // 时间与 Agent 图标直接相邻，中间没有占位元素。
    expect(time().nextElementSibling).toBe(time().parentElement!.lastElementChild)
    expect(time().className).not.toContain('min-w-')
    await act(() => useAgentTerminals.setState({ links: { local: { [threadKey(agent, 'linked')]: { termId: 'term', cwd: thread.cwd } } } }))
    expect(time().previousElementSibling!.querySelector('[aria-label="正在终端中运行"]')).toBeTruthy()
    expect(time().nextElementSibling).toBe(time().parentElement!.lastElementChild)
    expect(time().className).toContain('min-w-')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useAgentTerminals.setState(original, true)
    vi.unstubAllGlobals()
  }
})

it.each([false, true, '后台命令'] as const)('会话行可仅关闭终端并保留对话（工作中=%s 时先确认）', async (busy) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const original = useAgentTerminals.getState()
  const archiveThread = vi.spyOn(useCodex.getState(), 'archiveThread')
  const thread: ThreadSummary = { id: 'linked', title: '终端对话', preview: '', cwd: '/project', updatedAt: 0, agent: 'claude' }
  useAgentTerminals.setState({ links: { local: { 'claude:linked': { termId: 'term', cwd: thread.cwd } } }, busy: busy === true ? { local: { term: true } } : {},
    status: busy === '后台命令' ? { local: { term: { state: 'done', backgroundTasks: 1, backgroundCommands: 1, source: 'hook' } } } : {} })
  let finish!: () => void
  const call = vi.spyOn(backend, 'call').mockImplementation(() => new Promise((resolve) => { finish = () => resolve(undefined as never) }))
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const activate = vi.fn()
  const close = () => host.querySelector<HTMLButtonElement>('[aria-label="仅关闭终端"]')
  try {
    await act(() => root.render(<TooltipProvider><ThreadRow thread={thread} targetId="local" current={false} onActivate={activate} /></TooltipProvider>))
    if (busy === '后台命令') expect(host.querySelector('[role="img"][aria-label="有新结果"]')).toBeTruthy()
    await act(() => close()!.click())
    if (busy) {
      expect(call).not.toHaveBeenCalled()
      const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent === '关闭')!
      await act(() => confirm.click())
    }
    expect(close()!.disabled).toBe(true)
    await act(() => close()!.click())
    await act(() => finish())
    expect(call).toHaveBeenCalledExactlyOnceWith('server.req', { targetId: 'local', method: 'term.close', params: { termId: 'term' } })
    expect(archiveThread).not.toHaveBeenCalled()
    expect(activate).not.toHaveBeenCalled()
    await act(() => useAgentTerminals.setState({ links: {} }))
    expect(close()).toBeNull()
    expect(host.textContent).toContain('终端对话')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useAgentTerminals.setState(original, true)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it('同名对话与占位行按稳定 ID 区分，标题不改写，短码碰撞时保持稳定编号', () => {
  const rows = [
    { title: '新对话', key: 'term:one-0011' },
    { title: '新对话', key: 'term:two-0022' },
    { title: '单独对话', key: 'codex:alone' },
    { title: '同一标题', key: 'codex:0000' },
    { title: '同一标题', key: 'claude:0000' },
  ]
  const result = duplicateTitleSuffixes(rows)
  expect(result).toEqual(new Map([
    ['term:one-0011', '#0011'], ['term:two-0022', '#0022'],
    ['claude:0000', '#1'], ['codex:0000', '#2'],
  ]))
  expect(duplicateTitleSuffixes(rows.slice().reverse())).toEqual(result)
  expect(rows[0]?.title).toBe('新对话')
})

it.each(['terminal', 'chat', 'sdk'] as const)('Claude %s 模式仅 SDK 可永久删除，关闭终端失败时保留对话', async (terminalView) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const before = useCodex.getState()
  const settings = useSettings.getState()
  const terminals = useAgentTerminals.getState()
  const thread: ThreadSummary = { id: 'linked', title: '终端对话', preview: '', cwd: '/project', updatedAt: 0, agent: 'claude' }
  useSettings.setState({ settings: mergeAppSettings(defaultAppSettings(), { agents: { local: { claude: { terminalView } } } }) })
  useAgentTerminals.setState({ links: { local: { 'claude:linked': { termId: 'term', cwd: thread.cwd } } } })
  const call = vi.spyOn(backend, 'call').mockRejectedValue(new Error('终端关闭失败'))
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider>
      <ThreadRow thread={thread} targetId="local" current={false} onActivate={() => {}} deleteTitleSuffix="#abcd" />
    </TooltipProvider>))
    expect(host.querySelector('button')?.textContent).toBe('终端对话')
    await act(() => host.querySelector('button')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent?.startsWith('永久删除'))!
    expect(item.hasAttribute('data-disabled')).toBe(terminalView !== 'sdk')
    await act(() => item.click())
    if (terminalView !== 'sdk') {
      expect(item.textContent).toContain('仅 SDK 模式可用')
      expect(document.querySelector('[role="dialog"]')).toBeNull()
      expect(call).not.toHaveBeenCalled()
      return
    }
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('先关闭关联终端')
    expect(dialog.textContent).toContain('终端对话 #abcd')
    await act(() => [...dialog.querySelectorAll('button')].find(button => button.textContent === '永久删除')!.click())
    expect(call).toHaveBeenCalledExactlyOnceWith('server.req', { targetId: 'local', method: 'term.close', params: { termId: 'term' } })
    expect(useCodex.getState().notice).toContain('终端关闭失败')
    expect(host.textContent).toContain('终端对话')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(before)
    useAgentTerminals.setState(terminals)
    useSettings.setState(settings)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it('shows Git markers and preview details only for linked worktrees', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const calls = vi.spyOn(backend, 'call').mockImplementation(async (_method, params) => {
    if (!params || !('method' in params) || params.method !== 'git.workspaceInfo') throw new Error('unexpected call')
    const { cwd } = params.params as { cwd: string }
    if (cwd === '/plain') return null
    return cwd === '/repo'
      ? { root: cwd, branch: 'main', linked: false }
      : { root: '/other', branch: 'feature/topic', linked: true }
  })
  const render = (showGit: boolean) => root.render(<TooltipProvider delayDuration={tooltipDelay}>
    {(['claude', 'codex', 'pi'] as const).map((agent) => <ThreadRow key={agent} targetId="local"
      thread={{ agent, id: 'one', cwd: '/other/src', title: agent, preview: 'Example', updatedAt: 0 }}
      projectCwd="/repo" showGit={showGit} current={false} onActivate={() => {}} />)}
    {['/repo', '/plain'].map((cwd) => <ThreadRow key={cwd} targetId="local"
      thread={{ agent: 'codex', id: cwd, cwd, title: cwd === '/repo' ? 'Primary' : 'Plain', preview: '', updatedAt: 0 }}
      projectCwd={cwd} showGit={showGit} current={false} onActivate={() => {}} />)}
  </TooltipProvider>)
  try {
    await act(() => render(false))
    expect(calls).not.toHaveBeenCalled()
    await act(() => render(true))
    expect(calls).toHaveBeenCalledTimes(3)
    expect(host.querySelectorAll('[aria-label="Git 关联工作树"]')).toHaveLength(3)
    expect(host.querySelector('[aria-label="Git 仓库"]')).toBeNull()
    expect(host.textContent).not.toContain('feature/topic')
    const tooltip = () => document.querySelector('[role="tooltip"]')?.textContent
    const linked = host.querySelector('button')!
    await act(() => {
      linked.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, cancelable: true }))
      vi.advanceTimersByTime(tooltipDelay)
    })
    expect(tooltip()).toContain('feature/topic')
    expect(tooltip()).toContain('/other')
    expect(tooltip()).toContain('Example')
    const primary = [...host.querySelectorAll('button')].find((button) => button.textContent === 'Primary')!
    await act(() => primary.focus())
    expect(tooltip()).toContain('Primary')
    expect(tooltip()).not.toContain('/repo')
    expect(tooltip()).not.toContain('Git 仓库')
    await act(() => linked.focus())
    expect(tooltip()).toContain('feature/topic')
    await act(() => render(false))
    expect(host.querySelector('[aria-label="Git 关联工作树"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    calls.mockRestore()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
