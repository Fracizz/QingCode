import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LOCAL_TARGET, type Project, type SshTarget } from '../../../shared/backendApi'
import { useCodex } from './codex'
import { isCwdUntrusted, useProjectTrust } from './projectTrust'
import { mixedProjectsOf, projectListOf, useProjects } from './projects'
import { useTargets } from './targets'

const { save } = vi.hoisted(() => ({ save: vi.fn() }))
vi.mock('../lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/backend')>(),
  call: save,
}))

const project = (id: string, lastOpenedAt: number, targetId = 'local'): Project =>
  ({ id, targetId, path: `/${id}`, name: id, lastOpenedAt, trusted: true })
const projectIds = (targetId = 'local') => projectListOf(useProjects.getState(), targetId).projects.map(({ id }) => id)

beforeEach(() => {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  })
  save.mockReset()
  useProjects.setState(useProjects.getInitialState())
})

afterEach(() => vi.unstubAllGlobals())

it('切换项目时立即更新会话上下文，迟到的保存不会取消已打开的会话', async () => {
  const project = { id: 'project', targetId: 'local', path: '/project', name: '项目', lastOpenedAt: 1, trusted: true }
  let finishSave!: (value: typeof project) => void
  save.mockReturnValueOnce(new Promise<typeof project>((resolve) => { finishSave = resolve }))
  const refresh = vi.spyOn(useCodex.getState(), 'refreshThreads').mockResolvedValue()
  try {
    const selection = useProjects.getState().select(project)
    expect(useCodex.getState().currentCwd).toBe(project.path)
    useCodex.setState({ currentThreadId: 'history' })
    finishSave(project)
    await selection
    expect(useCodex.getState().currentThreadId).toBe('history')
    expect(refresh).toHaveBeenCalledTimes(1)
  } finally {
    refresh.mockRestore()
  }
})

it('多个目标的项目列表分别缓存，活动目标镜像跟随切换', async () => {
  const a = { id: 'a1', targetId: 'ta', path: '/a', name: 'A', lastOpenedAt: 1 }
  const b = { id: 'b1', targetId: 'tb', path: '/b', name: 'B', lastOpenedAt: 1 }
  save.mockResolvedValueOnce([a]).mockResolvedValueOnce([b])
  await useProjects.getState().load('ta')
  await useProjects.getState().load('tb')
  expect(useProjects.getState().byTarget.ta?.projects).toEqual([a])
  expect(useProjects.getState().byTarget.tb?.projects).toEqual([b])

  useProjects.getState().setActiveTarget('tb')
  expect(useProjects.getState().projects).toEqual([b])
  useProjects.getState().setActiveTarget('ta')
  expect(useProjects.getState().projects).toEqual([a])
})

it('打开项目只更新时间，刷新后继续沿用原有顺序', async () => {
  const recent = project('recent', 2)
  const older = project('older', 1)
  const opened = { ...older, lastOpenedAt: 3 }
  save.mockResolvedValueOnce([recent, older]).mockResolvedValueOnce(opened).mockResolvedValueOnce([opened, recent])
  const { load, select } = useProjects.getState()
  const refresh = vi.spyOn(useCodex.getState(), 'refreshThreads').mockResolvedValue()
  try {
    await load('local')
    await select(older)
    expect(projectIds()).toEqual(['recent', 'older'])
    expect(projectListOf(useProjects.getState(), 'local').projects[1]?.lastOpenedAt).toBe(3)
    await load('local')
    expect(projectIds()).toEqual(['recent', 'older'])
  } finally {
    refresh.mockRestore()
  }
})

it.each([true, false])('项目保存后立即可见，后续列表刷新失败仍保留项目（trusted=%s）', async (trusted) => {
  const targetId = 'added-host'
  const other = project('other', 2, targetId)
  const added = { ...project('added', 3, targetId), trusted }
  const { add, load } = useProjects.getState()
  const originalTrust = useProjectTrust.getState()
  const refresh = vi.spyOn(useCodex.getState(), 'refreshThreads').mockResolvedValue()
  let failLoad!: (reason: Error) => void
  save.mockResolvedValueOnce([other, { ...added, hidden: true, trusted: false }])
    .mockResolvedValueOnce(added)
    .mockReturnValueOnce(new Promise<Project[]>((_, reject) => { failLoad = reject }))
  try {
    await load(targetId)
    expect(await add(targetId, added.path, trusted)).toEqual(added)
    expect(save).toHaveBeenCalledTimes(3)
    expect(save).toHaveBeenNthCalledWith(2, 'projects.save', { targetId, path: added.path, trusted, hidden: false })
    expect(projectListOf(useProjects.getState(), targetId).projects).toEqual([other, added])
    expect(useProjects.getState().selectedId).toBe(added.id)
    expect(isCwdUntrusted(targetId, added.path)).toBe(!trusted)

    failLoad(new Error('读取失败'))
    await vi.waitFor(() => expect(projectListOf(useProjects.getState(), targetId).error).toBe('读取失败'))
    expect(projectListOf(useProjects.getState(), targetId).projects).toEqual([other, added])
  } finally {
    refresh.mockRestore()
    useProjectTrust.setState(originalTrust, true)
  }
})

it('上下拖动后的顺序跨重载保留，新项目追加到末尾', async () => {
  const a = project('a', 3)
  const b = project('b', 2)
  const c = project('c', 1)
  const added = project('added', 4)
  save.mockResolvedValueOnce([a, b, c]).mockResolvedValueOnce([added, a, c])
  const { load, move } = useProjects.getState()
  await load('local')
  move('a', 'c', 'after')
  expect(projectIds()).toEqual(['b', 'c', 'a'])
  move('c', 'b', 'before')
  expect(projectIds()).toEqual(['c', 'b', 'a'])
  move('c', 'missing', 'before')
  expect(projectIds()).toEqual(['c', 'b', 'a'])

  useProjects.setState(useProjects.getInitialState())
  await load('local')
  expect(projectIds()).toEqual(['c', 'a', 'added'])
})

it('置顶组和普通组各自保留排序，取消置顶后回到原来的顺序', async () => {
  save.mockResolvedValueOnce([project('a', 4), project('b', 3), project('c', 2), project('d', 1)])
  const { load, move, togglePin } = useProjects.getState()
  await load('local')
  togglePin('d')
  togglePin('b')
  expect(projectIds()).toEqual(['d', 'b', 'a', 'c'])

  move('d', 'b', 'after')
  move('c', 'a', 'before')
  move('c', 'b', 'before')
  expect(projectIds()).toEqual(['b', 'd', 'c', 'a'])
  expect(localStorage.getItem('qn.projects.pinned')).toBe('["b","d"]')

  togglePin('b')
  expect(projectIds()).toEqual(['d', 'c', 'b', 'a'])
})

it('迟到的旧列表响应不覆盖其他目标，各目标的项目顺序独立', async () => {
  const local = [project('a', 2), project('b', 1)]
  const remote = [project('c', 2, 'remote'), project('d', 1, 'remote')]
  let finishLocal!: (projects: Project[]) => void
  save.mockReturnValueOnce(new Promise<Project[]>((resolve) => { finishLocal = resolve }))
    .mockResolvedValueOnce(remote).mockResolvedValueOnce(local).mockResolvedValueOnce(remote)
  const { load, move } = useProjects.getState()
  const pendingLocal = load('local')
  await load('remote')
  move('d', 'c', 'before')
  finishLocal(local)
  await pendingLocal
  expect(projectIds('remote')).toEqual(['d', 'c'])
  expect(projectIds('local')).toEqual(['a', 'b'])
  await load('local')
  expect(projectIds('local')).toEqual(['a', 'b'])
  await load('remote')
  expect(projectIds('remote')).toEqual(['d', 'c'])
})

it('项目默认展开，重载后按目标恢复折叠记录及当前项目', async () => {
  const local = project('a', 1)
  const localOther = project('c', 2)
  const remote = project('b', 1, 'remote')
  const { load, select, setExpanded } = useProjects.getState()
  const previousStates = useTargets.getState().states
  const setContext = vi.spyOn(useCodex.getState(), 'setContext')
  const refresh = vi.spyOn(useCodex.getState(), 'refreshThreads').mockResolvedValue()
  save.mockResolvedValueOnce([local, localOther]).mockResolvedValueOnce(local).mockResolvedValueOnce(localOther)
    .mockResolvedValueOnce([remote]).mockResolvedValueOnce(remote)
    .mockResolvedValueOnce([local, localOther]).mockResolvedValueOnce([remote])
  try {
    await load('local')
    expect(useProjects.getState().treeByTarget.get('local')).toBeUndefined()
    await select(local)
    await select(localOther)
    expect(useProjects.getState().treeByTarget.get('local')?.collapsedIds).toEqual([])
    setExpanded(local, false)
    expect(useProjects.getState().treeByTarget.get('local')?.collapsedIds).toEqual(['a'])
    expect(useProjects.getState().selectedId).toBe(localOther.id)
    await load('remote')
    await select(remote)

    useProjects.setState(useProjects.getInitialState())
    useTargets.setState({ states: { local: { id: 'local', state: 'ready' } } })
    setContext.mockClear()
    // 侧栏同时铺开多个目标，load 不切换活动目标：先模拟 App 选定活动目标。
    useProjects.setState({ targetId: 'local' })
    await load('local')
    expect(useProjects.getState().selectedId).toBe(localOther.id)
    expect(useProjects.getState().treeByTarget.get('local')?.collapsedIds).toEqual(['a'])
    expect(setContext).toHaveBeenLastCalledWith('local', localOther.path, true)

    await load('remote')
    expect(useProjects.getState().selectedId).toBe(localOther.id)
    useProjects.getState().setActiveTarget('remote')
    expect(useProjects.getState().selectedId).toBe(remote.id)
    expect(useProjects.getState().treeByTarget.get('remote')?.collapsedIds).toEqual([])
    expect(setContext).toHaveBeenLastCalledWith('remote', remote.path, false)
    expect(save.mock.calls.filter(([method]) => method === 'projects.save')).toHaveLength(3)
  } finally {
    setContext.mockRestore()
    refresh.mockRestore()
    useTargets.setState({ states: previousStates })
  }
})

it.each([true, false])('恢复旧版项目展开记录（collapsed=%s）', async (collapsed) => {
  const local = project('a', 1)
  localStorage.setItem('qn.projects.tree.local', JSON.stringify({ projectId: local.id, collapsed }))
  save.mockResolvedValueOnce([local])
  useProjects.setState({ targetId: 'local' })
  await useProjects.getState().load('local')
  expect(useProjects.getState().selectedId).toBe(local.id)
  expect(useProjects.getState().treeByTarget.get('local')?.collapsedIds).toEqual(collapsed ? ['a'] : [])
})

it('当前项目已删除时保留其他项目的折叠记录', async () => {
  const saved = { projectId: 'gone', collapsedIds: ['gone', 'a'] }
  localStorage.setItem('qn.projects.tree.local', JSON.stringify(saved))
  save.mockResolvedValueOnce([project('a', 1)])
  await useProjects.getState().load('local')
  expect(useProjects.getState().selectedId).toBeNull()
  expect(useProjects.getState().treeByTarget.get('local')).toEqual({ projectId: null, collapsedIds: ['a'] })
})

it('已删除的项目不会从上次展开状态恢复', async () => {
  localStorage.setItem('qn.projects.tree.local', JSON.stringify({ projectId: 'gone', collapsed: false }))
  save.mockResolvedValueOnce([project('available', 1)])
  await useProjects.getState().load('local')
  expect(useProjects.getState().selectedId).toBeNull()
  expect(localStorage.getItem('qn.projects.tree.local')).toBeNull()
})

it('收起全部会话只影响指定目标，未加载的目标也会改写本机记录', async () => {
  const saved = JSON.stringify({ projectId: 'a', expandedIds: ['a', 'b'] })
  localStorage.setItem('qn.projects.tree.local', saved)
  localStorage.setItem('qn.projects.tree.remote', saved)
  save.mockResolvedValueOnce([project('a', 1), project('b', 2)])
    .mockResolvedValueOnce([project('a', 1), project('b', 2), project('c', 3)])
  await useProjects.getState().collapseAll('local')
  const folded = { projectId: 'a', collapsedIds: ['a', 'b'] }
  expect(useProjects.getState().treeByTarget.get('local')).toEqual(folded)
  expect(JSON.parse(localStorage.getItem('qn.projects.tree.local')!)).toEqual(folded)
  expect(localStorage.getItem('qn.projects.tree.remote')).toBe(saved)

  await useProjects.getState().load('local')
  expect(useProjects.getState().treeByTarget.get('local')).toEqual(folded)
})

it('隐藏保留项目信任，删除后即使列表刷新失败也清理项目和置顶记录', async () => {
  save.mockResolvedValueOnce([project('a', 2), project('b', 1)])
  const { load, setHidden, togglePin, remove } = useProjects.getState()
  await load('local')
  togglePin('a')
  save.mockResolvedValueOnce({ ...project('a', 2), hidden: true })
  await setHidden(projectListOf(useProjects.getState(), 'local').projects[0]!, true)
  expect(save).toHaveBeenLastCalledWith('projects.save', { id: 'a', targetId: 'local', name: 'a', path: '/a', hidden: true })
  expect(projectListOf(useProjects.getState(), 'local').projects.map(({ id, hidden }) => [id, hidden === true]))
    .toEqual([['a', true], ['b', false]])
  expect(projectListOf(useProjects.getState(), 'local').projects[0]?.trusted).toBe(true)

  save.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('列表刷新失败'))
  await remove('a')
  expect(save).toHaveBeenCalledWith('projects.remove', { id: 'a' })
  expect(projectIds()).toEqual(['b'])
  expect(useProjects.getState().pinned).toEqual([])
})

it('批量删除与隐藏跨目标逐项提交，失败项保留并返回原因', async () => {
  save.mockResolvedValueOnce([project('a', 3), project('b', 2)]).mockResolvedValueOnce([project('c', 1, 'remote')])
  const { load, togglePin, removeMany, setHiddenMany } = useProjects.getState()
  await load('local')
  await load('remote')
  togglePin('a')
  const all = ['local', 'remote'].flatMap((id) => projectListOf(useProjects.getState(), id).projects)

  save.mockReset()
  save.mockImplementation(async (method: string, params: { id: string }) => {
    if (params.id === 'b') throw new Error('磁盘已满')
    return { ...all.find(({ id }) => id === params.id)!, hidden: true }
  })
  const hideErrors = await setHiddenMany(all, true)
  expect([...hideErrors.keys()]).toEqual(['b'])
  expect(hideErrors.get('b')).toContain('磁盘已满')
  expect(['local', 'remote'].flatMap((id) => projectListOf(useProjects.getState(), id).projects.map((item) => [item.id, item.hidden === true])))
    .toEqual([['a', true], ['b', false], ['c', true]])

  save.mockReset()
  save.mockImplementation(async (method: string, params: { id?: string; targetId?: string }) => {
    if (method === 'projects.list') return params.targetId === 'local' ? [project('b', 2)] : []
    if (params.id === 'b') throw new Error('主机未连接')
  })
  const removeErrors = await removeMany(['a', 'b', 'c'])
  expect([...removeErrors.keys()]).toEqual(['b'])
  expect(projectIds()).toEqual(['b'])
  expect(projectIds('remote')).toEqual([])
  expect(useProjects.getState().pinned).toEqual([])
  // 每个受影响的目标只刷新一次列表。
  expect(save.mock.calls.filter(([method]) => method === 'projects.list').map(([, params]) => params))
    .toEqual([{ targetId: 'local' }, { targetId: 'remote' }])
})

it('按最近打开重排普通项目，置顶项目仍排在前面', async () => {
  save.mockResolvedValueOnce([project('a', 3), project('b', 2), project('c', 1)])
  const { load, move, togglePin, sortByRecent } = useProjects.getState()
  await load('local')
  move('a', 'c', 'after')
  togglePin('c')
  expect(projectIds()).toEqual(['c', 'b', 'a'])
  sortByRecent('local')
  expect(projectIds()).toEqual(['c', 'a', 'b'])
  expect(localStorage.getItem('qn.projects.order.local')).toBe('["a","b","c"]')
})

it('把显示顺序写成手动顺序时，隐藏项目和置顶原位置保持不动', async () => {
  save.mockResolvedValueOnce(['a', 'b', 'c', 'd', 'e'].map((id, index) => project(id, 5 - index)))
  const { load, togglePin, adoptOrder } = useProjects.getState()
  await load('local')
  togglePin('d')
  togglePin('e')
  // b 已隐藏，不在显示顺序里。
  adoptOrder('local', ['e', 'd', 'c', 'a'])
  expect(useProjects.getState().pinned).toEqual(['e', 'd'])
  expect(localStorage.getItem('qn.projects.order.local')).toBe('["c","b","a","d","e"]')
  expect(projectIds()).toEqual(['e', 'd', 'c', 'b', 'a'])
})

it('混排按筛选主机重置最近顺序，保留置顶、其他主机和新项目的位置', async () => {
  const previous = useTargets.getState().targets
  const remote: SshTarget = { id: 'remote', kind: 'ssh', name: 'Remote', host: 'host', port: 22, username: 'user', auth: { kind: 'agent' } }
  useTargets.setState({ targets: [LOCAL_TARGET, remote] })
  const local = [project('a', 2), project('b', 3), project('c', 1)]
  const other = [project('remote-a', 4, remote.id), project('remote-b', 1, remote.id)]
  const { load, moveMixed, sortMixedByRecent, togglePin } = useProjects.getState()
  const mixedIds = () => mixedProjectsOf(useProjects.getState(), [LOCAL_TARGET.id, remote.id]).map(({ id }) => id)
  try {
    save.mockResolvedValueOnce(local).mockResolvedValueOnce(other)
    await load(LOCAL_TARGET.id)
    await load(remote.id)
    togglePin('c')
    moveMixed('remote-a', 'a', 'after')
    moveMixed('c', 'remote-b', 'after')
    expect(mixedIds()).toEqual(['c', 'a', 'remote-a', 'b', 'remote-b'])
    sortMixedByRecent(LOCAL_TARGET.id)
    expect(mixedIds()).toEqual(['c', 'b', 'remote-a', 'a', 'remote-b'])
    expect(projectIds()).toEqual(['c', 'a', 'b'])

    save.mockResolvedValueOnce([project('new', 10), ...local])
    await load(LOCAL_TARGET.id)
    expect(mixedIds()).toEqual(['c', 'b', 'remote-a', 'a', 'remote-b', 'new'])
    expect(JSON.parse(localStorage.getItem('qn.projects.mixedOrder')!)).toEqual(mixedIds())
  } finally {
    useTargets.setState({ targets: previous })
  }
})

it('切目标前已按会话目录打开对话时，不恢复上次项目覆盖它', async () => {
  const last = project('last', 1, 'remote')
  const mirror = { ...project('mirror', 2, 'remote'), path: '/mirror' }
  localStorage.setItem('qn.projects.tree.remote', JSON.stringify({ projectId: last.id, collapsedIds: [] }))
  const previous = useCodex.getState()
  try {
    // 会话在独立工作区：不是任何项目，保持会话上下文，不选项目。
    useCodex.setState({ currentTargetId: 'remote', currentCwd: '/worktrees/task' })
    save.mockResolvedValueOnce([last, mirror])
    useProjects.getState().setActiveTarget('remote')
    await vi.waitFor(() => expect(useProjects.getState().byTarget.remote?.loading).toBe(false))
    expect(useProjects.getState().selectedId).toBeNull()
    expect(useCodex.getState().currentCwd).toBe('/worktrees/task')

    // 会话目录正是某个项目时选中该项目，仍不切换上下文。
    useProjects.setState({ targetId: null, selectedId: null })
    useCodex.setState({ currentCwd: '/mirror' })
    useProjects.getState().setActiveTarget('remote')
    expect(useProjects.getState().selectedId).toBe(mirror.id)
    expect(useCodex.getState().currentCwd).toBe('/mirror')
  } finally {
    useCodex.setState({ currentTargetId: previous.currentTargetId, currentCwd: previous.currentCwd })
  }
})
