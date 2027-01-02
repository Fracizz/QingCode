import { describe, expect, it, vi } from 'vitest'
import { archivedThreadKey, sessionKey } from './agents'
import { createGateway, setGateway } from './client'
import { MOCK_FP } from './mock'
import { NativeRequestError } from './native'
import { useApp, type AgentSession } from './store'
import { threadListStatus } from './threadRead'
import type { Connection, Project, Target } from './types'
import { applyGroupOrder, changeThreadPreference, closeTopSheet, displayPath, filterProjects, groupWorkspaceThreads, isWorkspaceTabDoubleTap, moveWorkspaceProject, orderWorkspaceProjects, placeWorkspaceGroup, orderWorkspaceThreads, placeWorkspaceThread, readCachedWorkspaceProject, recentThreadStatus, refreshWorkspaceProjectOrder, registerBackHandler, setWorkspaceSortByRecentUpdate, startWorkspaceObserver, stickyGroupOrder, workspaceGroupKey, pinnedFirst, toggleProjectCollapse, toggleProjectPin, workspaceProjectKey, threadPreviewLine, updateWorkspaceProjects, useWorkspace, visibleWorkspaceThreads, type WorkspaceThread } from './workspace'

const laptop: Project = { id: 'laptop', targetId: 'local', name: 'sandbox', path: 'C:\\sandbox', lastOpenedAt: 1 }
const remote: Project = { id: 'remote', targetId: 'ssh', name: 'sandbox', path: '/srv/sandbox', lastOpenedAt: 0 }
const targets = [
  { id: 'local', name: '本机', kind: 'local' },
  { id: 'ssh', name: 'CI', kind: 'ssh', host: 'ci.test', port: 22, username: 'runner', auth: { kind: 'agent' } },
] satisfies [Target, Target]
const thread = (project: Project, patch: Partial<WorkspaceThread> = {}): WorkspaceThread => ({
  id: 'same-id',
  agent: 'codex',
  targetId: project.targetId,
  projectId: project.id,
  title: '定位构建问题',
  cwd: project.path,
  updatedAt: 1,
  preview: '',
  ...patch,
})

describe('移动工作台', () => {
  it.each(['sessions', 'projects', 'connections'] as const)('只识别连续双击同一标签 %s', (tab) => {
    expect(isWorkspaceTabDoubleTap(null, { tab, at: 100 })).toBe(false)
    expect(isWorkspaceTabDoubleTap({ tab, at: 100 }, { tab, at: 400 })).toBe(true)
    expect(isWorkspaceTabDoubleTap({ tab, at: 100 }, { tab, at: 500 })).toBe(false)
    const other = tab === 'sessions' ? 'projects' : 'sessions'
    expect(isWorkspaceTabDoubleTap({ tab: other, at: 100 }, { tab, at: 200 })).toBe(false)
  })

  it('按项目名、主机、来源和路径搜索', () => {
    const projects = [laptop, remote]
    expect(filterProjects(projects, targets, ' ci.TEST ')).toEqual([remote])
    expect(filterProjects(projects, targets, '本机')).toEqual([laptop])
    expect(filterProjects(projects, targets, 'sandbox')).toEqual(projects)
    expect(filterProjects(projects, targets, '/srv')).toEqual([remote])
  })

  it('默认显示所有连接的项目，指定连接后只搜索该连接下的项目', () => {
    const otherRemote = { ...remote, id: 'other', targetId: 'other-ssh' }
    const projects = [laptop, remote, otherRemote]
    expect(filterProjects(projects, targets, '')).toEqual(projects)
    expect(filterProjects(projects, targets, '', 'ssh')).toEqual([remote])
    expect(filterProjects(projects, targets, 'sandbox', 'local')).toEqual([laptop])
    expect(filterProjects(projects, targets, '本机', 'ssh')).toEqual([])
    expect(filterProjects(projects, targets, '', 'missing')).toEqual([])
  })

  it('项目名可跳字模糊搜索，路径只匹配连续文字', () => {
    const project = { ...laptop, name: 'QingCode-Next', path: '/work/repo' }
    for (const query of ['qcnext', 'qing next', 'CODE']) expect(filterProjects([project], targets, query)).toEqual([project])
    for (const query of ['nextqing', 'wkrp']) expect(filterProjects([project], targets, query)).toEqual([])
  })

  it('对话搜索只匹配标题，不匹配摘要、Agent、项目名和路径', () => {
    const rows = [thread(laptop, { id: 'a', title: '修复 Login 页面' }), thread(laptop, { id: 'b', title: '其他', preview: 'login', agent: 'claude' })]
    const ids = (query: string) => groupWorkspaceThreads(rows, [laptop], query).flatMap(({ threads }) => threads.map(({ id }) => id))
    expect(ids(' login ')).toEqual(['a'])
    for (const query of ['claude', laptop.name, laptop.path]) expect(ids(query)).toEqual([])
  })

  it('按项目和目标分组，同名项目和同 id 会话互不覆盖', () => {
    const status = [thread(laptop), thread(remote, { updatedAt: 4 }), thread(remote, { agent: 'claude', updatedAt: 2 })]
    expect(groupWorkspaceThreads(status, [laptop, remote], '').map(({ project, threads }) => (
      [project.id, threads.map((item) => item.agent)]
    ))).toEqual([['remote', ['codex', 'claude']], ['laptop', ['codex']]])
  })

  it('归档只隐藏当前电脑、目标和 Agent 的对应会话', () => {
    const archivedThread = thread(laptop)
    const otherThreads = [thread(remote), thread(laptop, { agent: 'claude' })]
    const all = [archivedThread, ...otherThreads]
    const archived = { [archivedThreadKey('desktop-a', laptop.targetId, archivedThread)]: true } as const
    expect(visibleWorkspaceThreads(all, 'desktop-a', archived)).toEqual(otherThreads)
    expect(visibleWorkspaceThreads(all, 'desktop-b', archived)).toEqual(all)
  })

  it('恢复手机上的会话置顶、本地别名和项目排序，并按电脑区分', async () => {
    const gateway = createGateway()
    const app = useApp.getState()
    const workspace = useWorkspace.getState()
    const desktopId = 'desktop-organization'
    const connection: Connection = { id: desktopId, name: '电脑', host: 'localhost', port: 38500,
      fp: MOCK_FP, token: 'mock-token', desktopName: '电脑', createdAt: 0 }
    const older = thread(laptop, { agent: 'claude' })
    const newer = thread(laptop, { id: 'newer', updatedAt: 2 })
    const nextProject = { ...laptop, id: 'second' }
    const third = thread(laptop, { id: 'third', title: '拖到前面', updatedAt: 3 })
    setGateway(gateway)
    useApp.setState({ connections: [connection], activeId: desktopId })
    useWorkspace.setState({ preferences: {} })
    let stop = startWorkspaceObserver()
    try {
      changeThreadPreference(desktopId, older, { pinned: true, title: '本地别名' })
      moveWorkspaceProject(desktopId, nextProject, [laptop, nextProject], -1)
      toggleProjectPin(desktopId, remote)
      toggleProjectPin(desktopId, laptop)
      toggleProjectCollapse(desktopId, remote)
      placeWorkspaceThread(desktopId, laptop, [newer, third], 0, 1)
      // 置顶项目之间调整置顶列表；置顶与普通项目不能互换；普通项目写入分组顺序。
      const [pinA, pinB] = [workspaceProjectKey(laptop), workspaceProjectKey(remote)]
      placeWorkspaceGroup(desktopId, ['x', pinA, 'y'], pinA, 'x')
      placeWorkspaceGroup(desktopId, ['x', pinA, 'y'], 'y', 'x')
      placeWorkspaceGroup(desktopId, [], pinB, pinA)
      placeWorkspaceGroup(desktopId, [], pinA, pinB)
      await vi.waitFor(async () => expect(await gateway.storageGet('workspace.sessions')).toContain('本地别名'))
      stop()
      useWorkspace.setState({ preferences: {} })
      stop = startWorkspaceObserver()
      await vi.waitFor(() => expect(useWorkspace.getState().preferences[desktopId]).toBeDefined())
      const prefs = useWorkspace.getState().preferences[desktopId]
      expect(groupWorkspaceThreads([newer, older], [laptop], '', prefs)[0]?.threads.map(({ title }) => title))
        .toEqual(['本地别名', newer.title])
      expect(groupWorkspaceThreads([newer, older], [laptop], '本地别名', prefs)[0]?.threads).toHaveLength(1)
      // 拖动保存的会话顺序持久化；置顶仍优先。
      expect(groupWorkspaceThreads([newer, older, third], [laptop], '', prefs)[0]?.threads.map(({ title }) => title))
        .toEqual(['本地别名', third.title, newer.title])
      expect(orderWorkspaceProjects([laptop, nextProject], prefs?.projectOrders.local)).toEqual([nextProject, laptop])
      // 置顶项目持久化，后置顶的排在前面；再次切换即取消。
      expect(prefs?.pinnedProjects).toEqual([workspaceProjectKey(laptop), workspaceProjectKey(remote)])
      expect(prefs?.groupOrder).toEqual(['y', 'x', pinA])
      // 收起状态持久化。
      expect(prefs?.collapsedProjects).toEqual([workspaceProjectKey(remote)])
      toggleProjectCollapse(desktopId, remote)
      expect(useWorkspace.getState().preferences[desktopId]?.collapsedProjects).toBeUndefined()
      toggleProjectPin(desktopId, laptop)
      expect(useWorkspace.getState().preferences[desktopId]?.pinnedProjects).toEqual([workspaceProjectKey(remote)])
      expect(useWorkspace.getState().preferences['another-desktop']).toBeUndefined()
    } finally {
      stop()
      // 等排队的写入落盘，避免漏到后面用假计时器的用例里。
      await new Promise((resolve) => setTimeout(resolve, 100))
      useApp.setState(app)
      useWorkspace.setState(workspace)
      setGateway(null)
    }
  })

  it('重开后按配对电脑恢复排序模式和最后应用的活动顺序', async () => {
    const gateway = createGateway()
    const app = useApp.getState()
    const workspace = useWorkspace.getState()
    const first: Connection = { id: 'first', name: '电脑', host: 'localhost', port: 38500,
      fp: MOCK_FP, token: 'mock-token', desktopName: '电脑', createdAt: 0 }
    const second = { ...first, id: 'second', host: 'other.test' }
    await gateway.storageSet('workspace.sessions', JSON.stringify({
      [first.id]: { fingerprint: first.fp, activityPriority: [[workspaceProjectKey(laptop), 4]] },
      [second.id]: { fingerprint: second.fp, activityPriority: [] },
    }))
    setGateway(gateway)
    useApp.setState({ connections: [first, second], activeId: first.id, eventsConnected: false })
    useWorkspace.setState({ sortByRecentUpdate: {}, recentProjectRecency: {} })
    let stop = startWorkspaceObserver()
    const sortOptions = () => useWorkspace.getState().sortByRecentUpdate
    const appliedOrder = () => useWorkspace.getState().recentProjectRecency
    const firstOrder = new Map([[workspaceProjectKey(laptop), 20], [workspaceProjectKey(remote), 10]])
    const secondOrder = new Map([[workspaceProjectKey(laptop), 1], [workspaceProjectKey(remote), 8]])
    const reopen = () => {
      stop()
      useWorkspace.setState({ sortByRecentUpdate: {}, recentProjectRecency: {} })
      stop = startWorkspaceObserver()
    }
    try {
      await vi.waitFor(() => expect(sortOptions()).toEqual({ [first.id]: true, [second.id]: true }))
      refreshWorkspaceProjectOrder(first.id, firstOrder)
      useApp.setState({ activeId: second.id })
      refreshWorkspaceProjectOrder(second.id, secondOrder)
      await vi.waitFor(async () => {
        const saved = JSON.parse((await gateway.storageGet('workspace.sessions')) ?? '{}')
        expect(saved[first.id]?.recentProjectRecency).toEqual([...firstOrder])
        expect(saved[second.id]?.recentProjectRecency).toEqual([...secondOrder])
        expect(saved[first.id].activityPriority).toBeUndefined()
      })
      reopen()
      await vi.waitFor(() => expect(appliedOrder()).toEqual({ [first.id]: firstOrder, [second.id]: secondOrder }))

      // 启动时旧快照还在读取，用户此时切回固定顺序应以新选择为准。
      useApp.setState({ activeId: first.id })
      reopen()
      setWorkspaceSortByRecentUpdate(first.id, false)
      await vi.waitFor(async () => {
        const saved = JSON.parse((await gateway.storageGet('workspace.sessions')) ?? '{}')
        expect(saved[first.id]?.sortByRecentUpdate).toBe(false)
        expect(saved[second.id]?.sortByRecentUpdate).toBe(true)
        expect(saved[first.id].recentProjectRecency).toBeUndefined()
      })
      reopen()
      await vi.waitFor(() => expect(sortOptions()).toEqual({ [first.id]: false, [second.id]: true }))
      expect(appliedOrder()[first.id]).toBeUndefined()
      expect(appliedOrder()[second.id]).toEqual(secondOrder)
    } finally {
      stop()
      useApp.setState(app)
      useWorkspace.setState(workspace)
      setGateway(null)
    }
  })

  it('立即保存已读到的历史，重开后电脑离线也能按原项目分组', async () => {
    const gateway = createGateway()
    const app = useApp.getState()
    const workspace = useWorkspace.getState()
    const conn: Connection = {
      id: 'desktop-a', name: '电脑', host: '192.168.1.2', port: 38500,
      fp: MOCK_FP, token: 'mock-token', desktopName: '电脑', createdAt: 0,
    }
    const project = { ...laptop, name: '自定义项目名', lastOpenedAt: Date.UTC(2026, 10, 26) }
    const row = thread(project, { preview: '上一条消息', activity: 'running' })
    const savedRow = thread(project)
    // 旧版缓存中另一台电脑的历史可能比本次更新更晚读到。
    await gateway.storageSet('workspace.sessions', JSON.stringify({ 'desktop-b': [thread(remote)] }))
    setGateway(gateway)
    useApp.setState({
      connections: [conn], activeId: conn.id,
      selectedTargetId: project.targetId, selectedProjectId: project.id, projects: [project],
    })
    useWorkspace.setState({ threads: {}, projects: {} })
    vi.useFakeTimers()
    let stop = startWorkspaceObserver()
    try {
      const write = vi.spyOn(gateway, 'storageSet')
      useApp.setState({ threads: [row] })
      await vi.advanceTimersByTimeAsync(25)
      const payload = write.mock.calls.find(([key]) => key === 'workspace.sessions')?.[1]
      expect(JSON.parse(payload ?? '{}')).toEqual({
        'desktop-a': { fingerprint: MOCK_FP, projects: [project], threads: [savedRow] },
        'desktop-b': { projects: [remote], threads: [thread(remote)] },
      })
      stop()

      useWorkspace.setState({ threads: {}, projects: {} })
      vi.spyOn(gateway, 'rpc').mockRejectedValue(new Error('电脑离线'))
      const matching = readCachedWorkspaceProject(conn, project.targetId, project.id)
      const mismatched = readCachedWorkspaceProject({ ...conn, fp: 'another-certificate' }, project.targetId, project.id)
      await vi.advanceTimersByTimeAsync(25)
      await expect(matching).resolves.toEqual(project)
      await expect(mismatched).resolves.toBeUndefined()
      stop = startWorkspaceObserver()
      await useWorkspace.getState().loadProjects(conn.id)
      await vi.advanceTimersByTimeAsync(10)
      const current = useWorkspace.getState()
      const projects = current.projects[conn.id]!
      expect(projects.error).toBe(true)
      expect(groupWorkspaceThreads(current.threads[conn.id]!, projects.items, '')).toEqual([
        { project, threads: [savedRow] },
      ])
      expect(current.threads['desktop-b']).toEqual([thread(remote)])
    } finally {
      stop()
      vi.useRealTimers()
      useApp.setState(app)
      useWorkspace.setState(workspace)
      setGateway(null)
    }
  })

  it('终端聊天刷新空列表后只移除同目标已核实的 Claude 占位，持久化后不再出现', async () => {
    const gateway = createGateway()
    const app = useApp.getState()
    const workspace = useWorkspace.getState()
    const conn: Connection = { id: 'empty-claude', name: '电脑', host: 'localhost', port: 38500,
      fp: MOCK_FP, token: 'mock-token', desktopName: '电脑', createdAt: 0 }
    const empty = thread(laptop, { agent: 'claude', title: '未命名对话' })
    const english = { ...empty, id: 'en', title: 'Untitled chat' }
    const legacy = { ...empty, id: 'legacy', title: 'Untitled session' }
    const kept = [
      { ...empty, id: 'sent', title: '已收到首条消息' }, { ...empty, id: 'unknown' },
      { ...empty, agent: 'codex' }, thread(remote, { agent: 'claude', title: '未命名对话' }),
    ]
    await gateway.storageSet('workspace.sessions', JSON.stringify({
      [conn.id]: { fingerprint: conn.fp, projects: [laptop, remote], threads: [empty, english, legacy, ...kept] },
    }))
    setGateway(gateway)
    const key = sessionKey('local', 'claude')
    const request = vi.fn(async () => ({ data: [], emptySessionIds: [empty.id, english.id, legacy.id, 'sent'] }))
    const session = { key, agent: 'claude', targetId: 'local', rpc: { request }, transport: {}, state: { threads: {} } } as unknown as AgentSession
    useApp.setState({
      connections: [conn], activeId: conn.id, eventsConnected: false, targets, threads: [],
      selectedProjectId: laptop.id, selectedTargetId: 'local', projects: [laptop], sessions: { [key]: session },
      ensureOpen: async () => true, agentSettings: { defaultAgent: 'claude', agents: { local: {
        claude: { enabled: true, terminalView: 'chat' }, codex: { enabled: false }, pi: { enabled: false },
      } } },
    })
    useWorkspace.setState({ threads: {}, projects: {} })
    const stop = startWorkspaceObserver()
    try {
      await useApp.getState().refreshThreads()
      await vi.waitFor(async () => {
        expect(useWorkspace.getState().threads[conn.id]).toEqual(kept)
        const saved = JSON.parse((await gateway.storageGet('workspace.sessions')) ?? '{}')
        expect(saved[conn.id]?.threads).toEqual(kept)
      })
    } finally {
      stop()
      useApp.setState(app)
      useWorkspace.setState(workspace)
      setGateway(null)
    }
  })

  it.each(['删除通知', '刷新目标列表'])('%s 清理当前电脑的项目与三个 Agent 的会话缓存', async (trigger) => {
    const gateway = createGateway()
    const app = useApp.getState()
    const workspace = useWorkspace.getState()
    const conn: Connection = { id: 'removal', name: '电脑', host: 'localhost', port: 38500,
      fp: MOCK_FP, token: 'mock-token', desktopName: '电脑', createdAt: 0 }
    const kept = { ...remote, id: 'kept', targetId: 'disabled' }
    const disabledTarget = { ...targets[1], id: kept.targetId, enabled: false }
    const remainingTargets = [targets[0], disabledTarget]
    const projects = [laptop, remote, kept]
    const retained = [thread(laptop), thread(kept)]
    const removed = (['codex', 'claude', 'pi'] as const).map((agent) => thread(remote, { agent }))
    const rows = [...retained, ...removed]
    const other = { ...conn, id: 'another-computer' }
    await gateway.storageSet('workspace.sessions', JSON.stringify({
      [conn.id]: { fingerprint: conn.fp, projects, threads: rows },
      [other.id]: { fingerprint: other.fp, projects: [remote], threads: removed },
    }))
    setGateway(gateway)
    useApp.setState({ connections: [conn, other], activeId: conn.id, eventsConnected: false, targets: [...targets, disabledTarget] })
    useWorkspace.setState({ threads: {}, projects: {} })
    const stop = startWorkspaceObserver()
    try {
      await vi.waitFor(() => expect(useWorkspace.getState().threads[conn.id]).toHaveLength(rows.length))
      // 旧网关仍可能返回遗留项目，新的目标列表应优先。
      vi.spyOn(gateway, 'rpc').mockImplementation(async (_conn, method) => (
        method === 'targets.list' ? remainingTargets : projects
      ) as never)
      if (trigger === '删除通知') useApp.getState().handleGatewayEvent({ name: 'target.removed', payload: { id: remote.targetId } })
      else await useApp.getState().loadTargets()
      await useWorkspace.getState().loadProjects(conn.id)

      expect(useWorkspace.getState().projects[conn.id]?.items.map((project) => project.id)).toEqual([laptop.id, kept.id])
      expect(useWorkspace.getState().threads[conn.id]).toEqual(retained)
      expect(useWorkspace.getState().threads[other.id]).toEqual(removed)
      await vi.waitFor(async () => {
        expect(await readCachedWorkspaceProject(conn, remote.targetId, remote.id)).toBeUndefined()
        expect(await readCachedWorkspaceProject(other, remote.targetId, remote.id)).toEqual(remote)
      })
    } finally {
      stop()
      useApp.setState(app)
      useWorkspace.setState(workspace)
      setGateway(null)
    }
  })

  it('实时审批高于运行状态并覆盖列表中的旧状态', () => {
    const row = thread(laptop, { unread: true, activity: 'running' })
    const view = { id: row.id, activeTurnId: null, items: [] }
    expect(recentThreadStatus(row, { [row.id]: { ...view, status: 'running', pendingApprovals: [
      { requestId: 1, threadId: row.id, kind: 'command', title: '', detail: '', method: '', raw: null },
    ] } })).toBe('pending')
    expect(recentThreadStatus(row, { [row.id]: { ...view, status: 'idle', pendingApprovals: [] } })).toBe('unread')
    expect(recentThreadStatus(row)).toBe('running')
  })

  it('Claude 轮次结束后会话行显示等待后台任务，只剩命令时提示新结果', () => {
    const row = thread(laptop, { agent: 'claude', unread: true, activity: 'idle' })
    const view = { id: row.id, activeTurnId: null, items: [], status: 'idle' as const, activity: 'completed' as const, pendingApprovals: [] }
    expect(recentThreadStatus(row, { [row.id]: { ...view, backgroundTasks: [{ id: 'check', type: 'local_agent', description: '检查' }] } })).toBe('waiting')
    expect(recentThreadStatus(row, { [row.id]: { ...view, backgroundTasks: [{ id: 'build', type: 'local_bash', description: '构建' }] } })).toBe('unread')
    expect(recentThreadStatus(row, { [row.id]: { ...view, backgroundTasks: [] } })).toBe('unread')
  })

  it('Android 返回键先关闭最上层弹层', () => {
    const order: number[] = []
    const first = registerBackHandler(() => order.push(1))
    const second = registerBackHandler(() => order.push(2))
    try {
      expect(closeTopSheet()).toBe(true)
      second()
      expect(closeTopSheet()).toBe(true)
      expect(order).toEqual([2, 1])
    } finally {
      first()
      second()
    }
    expect(closeTopSheet()).toBe(false)
  })
})

describe('会话排序', () => {
  it('与电脑侧栏一致按更新时间从新到旧排列，不随运行状态或未读重排', () => {
    const rows = [
      thread(laptop, { id: 'old-active', createdAt: 1, updatedAt: 99, activity: 'running', unread: true }),
      thread(laptop, { id: 'new-idle', createdAt: 9, updatedAt: 9 }),
      thread(laptop, { id: 'mid-done', createdAt: 5, updatedAt: 50, activity: 'completed', unread: true }),
    ]
    expect(groupWorkspaceThreads(rows, [laptop], '')[0]?.threads.map((item) => item.id)).toEqual(['old-active', 'mid-done', 'new-idle'])
  })

  it('置顶项目排在最前，其余保持原顺序', () => {
    expect(pinnedFirst(['a', 'b', 'c', 'd'], ['c', 'x', 'b'], (item) => item)).toEqual(['c', 'b', 'a', 'd'])
    expect(pinnedFirst(['a', 'b'], undefined, (item) => item)).toEqual(['a', 'b'])
  })

  it('项目分组位置固定：已有项目不随会话状态重排，新项目插到最前', () => {
    const a = thread(laptop, { id: 'a' })
    const c = thread(remote, { id: 'c' })
    const before = [{ project: laptop, threads: [a] }, { project: remote, threads: [c] }]
    const fixed = stickyGroupOrder(before.map(workspaceGroupKey), [])
    // remote 的会话变成待审批后排到了最前，但分组位置不变。
    const fresh = [{ project: remote, threads: [c] }, { project: laptop, threads: [a] }]
    const next = stickyGroupOrder(fresh.map(workspaceGroupKey), fixed)
    expect(next).toEqual(fixed)
    expect(applyGroupOrder(fresh, next).map((group) => group.project.id)).toEqual([laptop.id, remote.id])
    expect(applyGroupOrder(fresh, [])).toBe(fresh)
    expect(stickyGroupOrder(['x', ...fixed], fixed)).toEqual(['x', ...fixed])
    // 被搜索暂时过滤掉的项目保留原位。
    expect(stickyGroupOrder([fixed[1]!], fixed)).toEqual(fixed)
  })
})

describe('threadPreviewLine', () => {
  it('预览与标题相同或只是标题的延续时不重复显示', () => {
    expect(threadPreviewLine('额度不用两地方都显示', '额度不用两地方都显示')).toBe('')
    expect(threadPreviewLine('梳理前端组件 封装...', '梳理前端组件  封装 方便统一维护')).toBe('')
    expect(threadPreviewLine('确认子智能体适配状态', '适配子智能体了吗')).toBe('适配子智能体了吗')
    expect(threadPreviewLine('标题', '  ')).toBe('')
  })

  it('摘要先被截断时仍隐藏重复行，保留独立内容', () => {
    const title = '[Screenshot_2026-11-29-08-07-10-79.png] 请检查截图里的对话卡片' + '，核对标题与摘要'.repeat(20)
    const excerpt = title.slice(0, 160)
    expect(threadPreviewLine(title, `${excerpt}…`)).toBe('')
    expect(threadPreviewLine(title, excerpt)).toBe('')
    expect(threadPreviewLine(title, '[Screenshot_2026-11-29-08-07-10-79.png] 请检查截图里的字体')).toBe(
      '[Screenshot_2026-11-29-08-07-10-79.png] 请检查截图里的字体',
    )
  })
})

describe('displayPath', () => {
  it('Windows 路径去掉前导斜杠并换成反斜杠，其余原样', () => {
    expect(displayPath('/D:/code/qingcode-next')).toBe('D:\\code\\qingcode-next')
    expect(displayPath('d:/x')).toBe('D:\\x')
    expect(displayPath('/D:')).toBe('D:\\')
    expect(displayPath('/home/code/QingCode')).toBe('/home/code/QingCode')
  })
})

describe('最近会话的新结果标记', () => {
  const conn: Connection = {
    id: 'desktop-unread', name: '电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '电脑', createdAt: 0,
  }
  const session = (threads: Record<string, unknown>) =>
    ({ 'codex:local': { state: { threads } } }) as unknown as ReturnType<typeof useApp.getState>['sessions']
  const view = (activity: string) => ({ id: 'same-id', status: 'idle', activeTurnId: null, items: [], pendingApprovals: [], activity })

  async function observe(cached: WorkspaceThread, run: () => void): Promise<WorkspaceThread | undefined> {
    const gateway = createGateway()
    const app = useApp.getState()
    const workspace = useWorkspace.getState()
    setGateway(gateway)
    useApp.setState({
      connections: [conn], activeId: conn.id, page: 'workspace', sessions: session({}),
      selectedTargetId: null, selectedProjectId: null, selectedThreadId: null, threads: [], archivedThreads: {},
    })
    useWorkspace.setState({ threads: { [conn.id]: [cached] }, projects: {} })
    const stop = startWorkspaceObserver()
    try {
      run()
      return useWorkspace.getState().threads[conn.id]?.[0]
    } finally {
      stop()
      useApp.setState(app)
      useWorkspace.setState(workspace)
      setGateway(null)
    }
  }

  it('首次读入的历史会话不算新结果，也不改动更新时间', async () => {
    const result = await observe(thread(laptop, { activity: 'idle', updatedAt: 5 }), () => {
      // 打开会话时先写入历史，再切到对话页；中间这一步不能被当成"刚完成"。
      useApp.setState({ sessions: session({ 'same-id': view('completed') }) })
      useApp.setState({ page: 'chat', selectedTargetId: 'local', selectedThreadId: 'same-id', selectedAgent: 'codex' })
    })
    expect(result).toMatchObject({ updatedAt: 5 })
    expect(result?.unread).toBeFalsy()
  })

  it('点开会话不改变排序：电脑列表以服务器时间为准，清除未读不抬高时间', async () => {
    // 旧缓存里的时间曾被「恢复会话刷新 updatedAt」抬高到 9，电脑列表给出的排序时间是 5。
    const result = await observe(thread(laptop, { updatedAt: 9, unread: true }), () => {
      const { targetId: _target, projectId: _project, ...summary } = thread(laptop, { updatedAt: 5 })
      useApp.setState({ selectedTargetId: 'local', selectedProjectId: laptop.id, threads: [summary] })
      useApp.setState({ page: 'chat', selectedThreadId: 'same-id', selectedAgent: 'codex' })
    })
    expect(result).toMatchObject({ updatedAt: 5, unread: false })
  })

  it('重新进入时拉取离开期间的未读，之后发现的会话也补上', async () => {
    const gateway = createGateway()
    const app = useApp.getState()
    const workspace = useWorkspace.getState()
    const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async () => ({
      threads: [{ agent: 'codex', threadId: 'same-id' }, { agent: 'codex', threadId: 'later' }],
    }) as never)
    setGateway(gateway)
    useApp.setState({ connections: [conn], activeId: conn.id, page: 'workspace', sessions: session({}), eventsConnected: false })
    useWorkspace.setState({ threads: { [conn.id]: [thread(laptop)] }, projects: {} })
    const stop = startWorkspaceObserver()
    const rows = () => useWorkspace.getState().threads[conn.id]!
    try {
      // 目标早已就绪时不会再收到 target.state，事件流连上就要拉取。
      useApp.setState({ eventsConnected: true })
      await vi.waitFor(() => expect(rows()[0]?.unread).toBe(true))
      useWorkspace.setState({ threads: { [conn.id]: [...rows(), thread(laptop, { id: 'later' })] } })
      await vi.waitFor(() => expect(rows()[1]?.unread).toBe(true))
      expect(rpc).toHaveBeenCalledWith(conn, 'server.req', { targetId: 'local', method: 'thread.unread.list', params: {} })
    } finally {
      stop()
      useApp.setState(app)
      useWorkspace.setState(workspace)
      setGateway(null)
    }
  })

  it.each(['切换电脑', '重连目标', '重连网关'])('%s 后立即核对未读，旧查询不能挡住新结果或覆盖实时事件', async (scenario) => {
    const gateway = createGateway()
    const app = useApp.getState()
    const workspace = useWorkspace.getState()
    const other = { ...conn, id: 'other' }
    const old = Promise.withResolvers<unknown>()
    const current = Promise.withResolvers<unknown>()
    const read = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
      .mockRejectedValue(new Error('network'))
    vi.spyOn(gateway, 'rpc').mockImplementation(async (connection, _, params) =>
      connection === conn && (params as { method: string }).method === 'thread.unread.list' ? read() : {})
    setGateway(gateway)
    useApp.setState({ connections: [conn, other], activeId: conn.id, page: 'workspace', eventsConnected: false, targetStates: {} })
    useWorkspace.setState({ threads: { [conn.id]: [thread(laptop)] } })
    const stop = startWorkspaceObserver()
    const row = () => useWorkspace.getState().threads[conn.id]![0]!
    try {
      useApp.setState({ eventsConnected: true })
      if (scenario === '切换电脑') {
        useApp.setState({ activeId: other.id })
        useApp.setState({ activeId: conn.id })
      } else if (scenario === '重连目标') {
        useApp.setState({ targetStates: { local: { id: 'local', state: 'connecting' } } })
        useApp.setState({ targetStates: { local: { id: 'local', state: 'ready' } } })
      } else {
        useApp.setState({ eventsConnected: false })
        useApp.setState({ eventsConnected: true })
      }
      expect(read).toHaveBeenCalledTimes(2)
      useApp.getState().handleGatewayEvent({ name: 'server.evt', payload: {
        targetId: laptop.targetId, name: 'thread.unread', payload: { agent: 'codex', threadId: row().id, unread: true },
      } })
      expect(row().unread).toBe(true)
      current.resolve({ threads: [] })
      old.resolve({ threads: [] })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(row().unread).toBe(true)
    } finally {
      stop()
      old.resolve({})
      current.resolve({})
      useApp.setState(app)
      useWorkspace.setState(workspace)
      setGateway(null)
    }
  })

  it.each([true, 'reuse'] as const)('首次核对失败后补齐待审批、待回答、失败、中断和未读，已处理的状态可清除（设置刷新 %s）', async (refreshSettings) => {
    const gateway = createGateway()
    const app = useApp.getState()
    const workspace = useWorkspace.getState()
    const ids = ['pending', 'input', 'failed', 'interrupted', 'unread']
    const rows = ids.map((id) => thread(laptop, { id, activity: 'idle' }))
    const attention = ids.slice(0, 4).map((threadId, at) => ({
      agent: 'codex', threadId, at, approvals: Number(at === 0), questions: Number(at === 1), failed: at > 1, interrupted: at === 3,
    }))
    let phase = 'offline'
    vi.spyOn(gateway, 'rpc').mockImplementation(async (_, method, params) => {
      if (method === 'projects.list') return [laptop]
      if (phase === 'offline') throw new Error('network')
      if (phase === 'cleared') return { threads: [] }
      return { threads: (params as { method: string }).method === 'thread.attention.list'
        ? attention : [{ agent: 'codex', threadId: 'unread' }] }
    })
    setGateway(gateway)
    useApp.setState({ connections: [conn], activeId: conn.id, page: 'workspace', targets, eventsConnected: false,
      targetStates: { local: { id: 'local', state: 'ready' } }, sessions: {}, loadAgentSettings: async () => {},
      discoverWorkspaceSessions: async () => [] })
    useWorkspace.setState({ tab: 'sessions', threads: { [conn.id]: rows }, projects: {} })
    const stop = startWorkspaceObserver()
    const statuses = () => useWorkspace.getState().threads[conn.id]!.map((row) => threadListStatus(conn.id, row))
    try {
      useApp.setState({ eventsConnected: true })
      await new Promise((resolve) => setTimeout(resolve, 0))
      phase = 'ready'
      await workspace.loadProjects(conn.id, { refreshSettings, targetsReady: Promise.resolve() })
      await vi.waitFor(() => expect(statuses()).toEqual(ids), { timeout: 300 })
      phase = 'cleared'
      await workspace.loadProjects(conn.id, { refreshSettings: true, targetsReady: Promise.resolve() })
      await vi.waitFor(() => expect(statuses()).toEqual(ids.map(() => 'idle')), { timeout: 300 })
    } finally {
      stop()
      useApp.setState(app)
      useWorkspace.setState(workspace)
      setGateway(null)
    }
  })

  it('目标晚于首次查找才就绪时补查该目标的会话，各 Agent 分开返回', async () => {
    const gateway = createGateway()
    const app = useApp.getState()
    const workspace = useWorkspace.getState()
    vi.spyOn(gateway, 'rpc').mockResolvedValue({ threads: [] } as never)
    const discovered = { ...thread(laptop, { id: 'from-desktop', agent: 'claude', updatedAt: 7 }), preview: '' }
    const discover = vi.fn(async (_projects: readonly Project[], _manual?: boolean, agent?: string) => agent === 'claude' ? [discovered] : [])
    setGateway(gateway)
    useApp.setState({
      connections: [conn], activeId: conn.id, page: 'workspace', eventsConnected: true, sessions: session({}),
      targetStates: { local: { state: 'connecting' } }, discoverWorkspaceSessions: discover,
    } as never)
    useWorkspace.setState({ tab: 'sessions', threads: { [conn.id]: [] },
      projects: { [conn.id]: { items: [laptop, remote], loading: false, error: false, loaded: true } } })
    const stop = startWorkspaceObserver()
    try {
      useApp.setState({ targetStates: { local: { state: 'ready' } } } as never)
      await vi.waitFor(() => expect(useWorkspace.getState().threads[conn.id]?.map((item) => item.id)).toEqual(['from-desktop']))
      expect(discover.mock.calls.map(([projects, manual, agent]) => [projects.map((item) => item.id), manual, agent]))
        .toEqual([[['laptop'], false, 'codex'], [['laptop'], false, 'claude'], [['laptop'], false, 'pi']])
      // 已就绪的目标再次更新状态不重复查找。
      useApp.setState({ targetStates: { local: { state: 'ready' } } } as never)
      expect(discover).toHaveBeenCalledTimes(3)
    } finally {
      stop()
      useApp.setState(app)
      useWorkspace.setState(workspace)
      setGateway(null)
    }
  })

  it('切回同一台电脑立即重查，迟到的项目快照不能覆盖这次结果', async () => {
    const gateway = createGateway()
    const app = useApp.getState()
    const workspace = useWorkspace.getState()
    const first = Promise.withResolvers<Project[]>()
    const other = { ...conn, id: 'other' }
    const rpc = vi.spyOn(gateway, 'rpc').mockImplementationOnce(async () => await first.promise as never).mockResolvedValueOnce([remote])
    setGateway(gateway)
    useApp.setState({ connections: [conn, other], activeId: conn.id, page: 'workspace', targets, eventsConnected: false })
    useWorkspace.setState({ tab: 'projects', projects: {} })
    const stop = startWorkspaceObserver()
    try {
      const pending = workspace.loadProjects(conn.id)
      useApp.setState({ activeId: other.id })
      useApp.setState({ activeId: conn.id })
      await workspace.loadProjects(conn.id)
      expect(rpc).toHaveBeenCalledTimes(2)
      first.resolve([laptop])
      await pending
      expect(useWorkspace.getState().projects[conn.id]).toMatchObject({ items: [remote], loading: false, error: false })
    } finally {
      stop()
      useApp.setState(app)
      useWorkspace.setState(workspace)
      setGateway(null)
    }
  })

  it('切回时跳过项目缓存，按已有目录并行查三种 Agent，只为新增目录补查', async () => {
    const gateway = createGateway()
    const app = useApp.getState()
    const workspace = useWorkspace.getState()
    const projects = Promise.withResolvers<Project[]>()
    const discover = vi.fn(async (_items: readonly Project[], _manual?: boolean, _agent?: string) => [])
    const settings = vi.fn(async () => {})
    const rpc = vi.spyOn(gateway, 'rpc').mockResolvedValueOnce([laptop])
      .mockImplementationOnce(async () => await projects.promise as never)
    setGateway(gateway)
    useApp.setState({ connections: [conn], activeId: conn.id, page: 'workspace', targets, eventsConnected: true,
      loadAgentSettings: settings, discoverWorkspaceSessions: discover })
    useWorkspace.setState({ tab: 'projects', projects: {} })
    try {
      await workspace.loadProjects(conn.id)
      useWorkspace.setState({ tab: 'sessions' })
      const loading = workspace.loadProjects(conn.id, { refreshSettings: 'reuse', targetsReady: Promise.resolve() })
      await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(3))
      expect(settings).toHaveBeenCalledExactlyOnceWith('reuse')
      expect(rpc).toHaveBeenCalledTimes(2)
      projects.resolve([laptop, remote])
      await loading
      expect(discover.mock.calls.map(([items, manual, agent]) => [items.map(({ id }) => id), manual, agent]))
        .toEqual([laptop, remote].flatMap((item) => ['codex', 'claude', 'pi'].map((agent) => [[item.id], true, agent])))
    } finally {
      projects.resolve([])
      useApp.setState(app)
      useWorkspace.setState(workspace)
      setGateway(null)
    }
  })

  it('读取项目时添加或移除目录，旧回包不会覆盖新列表', async () => {
    const gateway = createGateway()
    const app = useApp.getState()
    const workspace = useWorkspace.getState()
    const rpc = vi.spyOn(gateway, 'rpc').mockResolvedValueOnce([laptop]).mockResolvedValueOnce([remote])
    setGateway(gateway)
    useApp.setState({ connections: [conn], activeId: conn.id, page: 'workspace', targets })
    useWorkspace.setState({ tab: 'projects', projects: { [conn.id]: { items: [laptop], loading: false, error: false, loaded: true } } })
    try {
      const loading = useWorkspace.getState().loadProjects(conn.id)
      updateWorkspaceProjects(conn, [remote], laptop)
      await loading
      expect(rpc).toHaveBeenCalledTimes(2)
      expect(useWorkspace.getState().projects[conn.id]?.items).toEqual([remote])
    } finally {
      useApp.setState(app)
      useWorkspace.setState(workspace)
      setGateway(null)
    }
  })

  it('读取项目遇到网络失败时补读一次；已读到过项目时失败不弹错误条，下次仍会重读', async () => {
    const gateway = createGateway()
    const app = useApp.getState()
    const workspace = useWorkspace.getState()
    const rpc = vi.spyOn(gateway, 'rpc')
      .mockRejectedValueOnce(new NativeRequestError('断开', 'network'))
      .mockResolvedValueOnce([laptop] as never)
    setGateway(gateway)
    useApp.setState({ connections: [conn], activeId: conn.id, page: 'workspace', targets: [] } as never)
    useWorkspace.setState({ tab: 'projects', projects: {} })
    try {
      await useWorkspace.getState().loadProjects(conn.id)
      expect(rpc).toHaveBeenCalledTimes(2)
      expect(useWorkspace.getState().projects[conn.id]).toMatchObject({ items: [expect.objectContaining({ id: laptop.id })], error: false, loaded: true })

      rpc.mockReset().mockRejectedValue(new NativeRequestError('断开', 'network'))
      await useWorkspace.getState().loadProjects(conn.id)
      expect(rpc).toHaveBeenCalledTimes(2)
      expect(useWorkspace.getState().projects[conn.id]).toMatchObject({ items: [expect.objectContaining({ id: laptop.id })], error: false, loading: false })

      // 授权类失败不重试，没有读到过项目时照常提示。
      rpc.mockReset().mockRejectedValue(new NativeRequestError('拒绝', 'unauthorized'))
      useWorkspace.setState({ projects: {} })
      await useWorkspace.getState().loadProjects(conn.id)
      expect(rpc).toHaveBeenCalledTimes(1)
      expect(useWorkspace.getState().projects[conn.id]).toMatchObject({ error: true, loaded: false })
    } finally {
      useApp.setState(app)
      useWorkspace.setState(workspace)
      setGateway(null)
    }
  })

  it('下拉刷新时 Agent 设置与项目列表并行读取', async () => {
    const gateway = createGateway()
    const app = useApp.getState()
    const workspace = useWorkspace.getState()
    let releaseProjects!: () => void
    const projectsGate = new Promise<void>((resolve) => { releaseProjects = resolve })
    vi.spyOn(gateway, 'rpc').mockImplementation(async (_conn, method) => {
      if (method === 'projects.list') await projectsGate
      return [] as never
    })
    const loadAgentSettings = vi.fn(async () => undefined)
    setGateway(gateway)
    useApp.setState({ connections: [conn], activeId: conn.id, page: 'workspace', loadAgentSettings } as never)
    useWorkspace.setState({ tab: 'projects', projects: {} })
    try {
      const loading = useWorkspace.getState().loadProjects(conn.id, { refreshSettings: true })
      expect(loadAgentSettings).toHaveBeenCalledExactlyOnceWith('refresh')
      releaseProjects()
      await loading
    } finally {
      releaseProjects()
      useApp.setState(app)
      useWorkspace.setState(workspace)
      setGateway(null)
    }
  })

  it('下拉刷新先按已有项目查会话，已打开的 Agent 返回即结束，新项目补查，内容没变不重绘', async () => {
    const gateway = createGateway()
    const app = useApp.getState()
    const workspace = useWorkspace.getState()
    const projects = Promise.withResolvers<Project[]>()
    const cold = Promise.withResolvers<WorkspaceThread[]>()
    vi.spyOn(gateway, 'rpc').mockImplementation(async (_conn, method) => (method === 'projects.list' ? await projects.promise : []) as never)
    const fresh = { ...laptop, id: 'fresh', path: '/fresh', name: 'fresh' }
    const row = thread(laptop, { id: 'same', agent: 'claude', updatedAt: 7 })
    const late = thread(laptop, { id: 'late', agent: 'codex', updatedAt: 9 })
    const discover = vi.fn(async (items: readonly Project[], _manual?: boolean, agent?: string) =>
      agent === 'codex' && items[0]?.id === laptop.id ? cold.promise : agent === 'claude' && items[0]?.id === laptop.id ? [{ ...row }] : [])
    setGateway(gateway)
    useApp.setState({ connections: [conn], activeId: conn.id, page: 'workspace', eventsConnected: true, targets: [],
      sessions: { 'claude:local': { opened: true, state: { threads: {} } } },
      loadAgentSettings: vi.fn(async () => undefined), discoverWorkspaceSessions: discover } as never)
    const threads = [row]
    useWorkspace.setState({ tab: 'sessions', threads: { [conn.id]: threads },
      projects: { [conn.id]: { items: [laptop], loading: false, error: false, loaded: true } } })
    try {
      const loading = useWorkspace.getState().loadProjects(conn.id, { refreshSettings: true })
      // 项目列表尚未返回就已开始查找。
      expect(discover.mock.calls.map(([items, manual, agent]) => [items.map(({ id }) => id), manual, agent]))
        .toEqual([[[laptop.id], true, 'codex'], [[laptop.id], true, 'claude'], [[laptop.id], true, 'pi']])
      projects.resolve([laptop, fresh])
      // 未打开的 Codex 仍在启动，不拖住刷新。
      await loading
      expect(discover.mock.calls.slice(3).map(([items]) => items.map(({ id }) => id))).toEqual([['fresh'], ['fresh'], ['fresh']])
      expect(useWorkspace.getState().threads[conn.id]).toBe(threads)
      cold.resolve([late])
      await vi.waitFor(() => expect(useWorkspace.getState().threads[conn.id]?.map(({ id }) => id)).toEqual(['late', 'same']))
    } finally {
      useApp.setState(app)
      useWorkspace.setState(workspace)
      setGateway(null)
    }
  })

  it('下拉刷新只补查运行环境变更或新启用的 Agent，其他目标复用结果', async () => {
    const gateway = createGateway()
    const app = useApp.getState()
    const workspace = useWorkspace.getState()
    const items = [{ ...laptop, lastOpenedAt: 0 }, remote]
    vi.spyOn(gateway, 'rpc').mockResolvedValue(items as never)
    const write = vi.spyOn(gateway, 'storageSet')
    const discover = vi.fn(async () => [])
    setGateway(gateway)
    useApp.setState({ connections: [conn], activeId: conn.id, page: 'workspace', eventsConnected: true, targets: [], sessions: {},
      agentSettings: { agents: { local: { codex: { enabled: false } } } }, discoverWorkspaceSessions: discover,
      loadAgentSettings: vi.fn(async () => { useApp.setState({ agentSettings: { agents: { local: { claude: { enabled: true, runtimeId: 'new' }, pi: { enabled: false } } } } } as never) }),
    } as never)
    useWorkspace.setState({ tab: 'sessions', threads: {},
      projects: { [conn.id]: { items, loading: false, error: false, loaded: true } } })
    try {
      await useWorkspace.getState().loadProjects(conn.id, { refreshSettings: true })
      expect(discover.mock.calls.slice(6)).toEqual([[[items[0]], true, 'codex'], [[items[0]], true, 'claude']])
      expect(useWorkspace.getState().projects[conn.id]?.items).toBe(items)
      expect(write).not.toHaveBeenCalled()
    } finally {
      useApp.setState(app)
      useWorkspace.setState(workspace)
      setGateway(null)
    }
  })

  it('运行中的会话在后台结束时标记为有新结果', async () => {
    const running = await observe(thread(laptop, { activity: 'idle', updatedAt: 5 }), () => {
      useApp.setState({ sessions: session({ 'same-id': view('running') }) })
      useApp.setState({ sessions: session({ 'same-id': view('completed') }) })
    })
    expect(running).toMatchObject({ unread: true, activity: 'completed' })
    // 列表里还是运行中、读入时已经结束，同样是用户还没看过的结果。
    const listed = await observe(thread(laptop, { activity: 'running', updatedAt: 5 }), () => {
      useApp.setState({ sessions: session({ 'same-id': view('failed') }) })
    })
    expect(listed).toMatchObject({ unread: true, activity: 'failed' })
  })
})

it('重新配对换了证书指纹后丢弃该电脑的会话缓存，只改地址时保留', async () => {
  const gateway = createGateway()
  const app = useApp.getState()
  const workspace = useWorkspace.getState()
  const conn: Connection = {
    id: 'desktop-repair', name: '电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '电脑', createdAt: 0,
  }
  setGateway(gateway)
  useApp.setState({ connections: [conn], activeId: null })
  useWorkspace.setState({ threads: { [conn.id]: [thread(laptop)] }, projects: { [conn.id]: { items: [laptop], loading: false, error: false, loaded: true } } })
  const stop = startWorkspaceObserver()
  try {
    useApp.setState({ connections: [{ ...conn, host: 'frp.example.com' }] })
    expect(useWorkspace.getState().threads[conn.id]).toHaveLength(1)
    useApp.setState({ connections: [{ ...conn, fp: 'ef'.repeat(32), token: 'new-token' }] })
    expect(useWorkspace.getState().threads[conn.id]).toBeUndefined()
    expect(useWorkspace.getState().projects[conn.id]).toBeUndefined()
  } finally {
    stop()
    useApp.setState(app)
    useWorkspace.setState(workspace)
    setGateway(null)
  }
})

describe('会话拖动排序', () => {
  it('排过的会话按保存顺序，没排过的新会话保持原顺序排在最前', () => {
    const a = thread(laptop, { id: 'a' })
    const b = thread(laptop, { id: 'b' })
    const c = thread(laptop, { id: 'c' })
    const fresh = thread(laptop, { id: 'fresh' })
    const key = (item: WorkspaceThread) => JSON.stringify([item.targetId, item.agent, item.id])
    expect(orderWorkspaceThreads([a, b, c], []).map(({ id }) => id)).toEqual(['a', 'b', 'c'])
    expect(orderWorkspaceThreads([fresh, a, b, c], [key(c), key(a), key(b)]).map(({ id }) => id)).toEqual(['fresh', 'c', 'a', 'b'])
    // 保存过但已不在列表里的会话不影响其余顺序。
    expect(orderWorkspaceThreads([a, b], [JSON.stringify(['local', 'codex', 'gone']), key(b), key(a)]).map(({ id }) => id)).toEqual(['b', 'a'])
  })
})
