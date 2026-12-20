import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitCommitRef, GitStatusResult } from '@qn/protocol'
import { repoKey } from './gitModel'
import { refreshGit, startGitPolling, useGit } from './gitStore'

const { callMock, listeners } = vi.hoisted(() => ({
  callMock: vi.fn(),
  listeners: new Map<string, (targetId: string, payload: unknown) => void>(),
}))
vi.mock('../../lib/backend', () => ({
  on: (name: string, listener: (payload: unknown) => void) =>
    listeners.set(name, (_targetId, payload) => listener(payload)),
}))
vi.mock('../workspace/serverCall', () => ({
  serverCall: callMock,
  onServerEvt: (name: string, listener: (targetId: string, payload: unknown) => void) => listeners.set(name, listener),
}))

type Params = Record<string, unknown>
type Calls = Array<[string, string, Params]>
const calls = (): Calls => callMock.mock.calls as Calls

const commit = {
  hash: 'abcdef123456',
  parents: [],
  author: 'me',
  email: 'me@example.com',
  date: 1_700_000_000_000,
  subject: 'init',
}
const branches = { current: 'main', local: [{ name: 'main', head: 'abc' }], remote: [] }

let upstream: string | undefined
let hook: ((method: string, params: Params) => Promise<unknown> | null) | null

const status = (): GitStatusResult => ({
  root: '/repo',
  branch: 'main',
  head: 'abc',
  upstream,
  ahead: 1,
  behind: 2,
  files: [],
})

const base = async (method: string, params: Params = {}): Promise<unknown> => {
  switch (method) {
    case 'git.status':
      return status()
    case 'git.branchStatus':
      return { branch: 'main', upstream, ahead: 1, behind: 2 }
    case 'git.branches':
      return branches
    case 'git.log':
      return { commits: params.skip ? [] : [commit] }
    case 'git.commitFiles':
      return { files: [{ path: 'src/a.ts', status: 'M' }] }
    default:
      return {}
  }
}

beforeEach(() => {
  useGit.setState({ repos: {} })
  upstream = undefined
  hook = null
  callMock.mockReset()
  callMock.mockImplementation(async (_targetId: string, method: string, params: Params = {}) => {
    const custom = hook?.(method, params)
    return custom ?? base(method, params)
  })
})

describe('refresh', () => {
  it('按 targetId + cwd 分仓加载 status / branches / log', async () => {
    await useGit.getState().refresh('local', '/repo')
    const repo = useGit.getState().repos[repoKey('local', '/repo')]
    expect(repo?.status).toEqual(status())
    expect(repo?.branches?.current).toBe('main')
    expect(repo?.commits).toEqual([commit])
    expect(repo?.hasMore).toBe(false)
    expect(repo?.loading).toBe(false)
    expect(repo?.error).toBeNull()
    expect(useGit.getState().repos[repoKey('local', '/other')]).toBeUndefined()

    await refreshGit('local', '/other')
    expect(useGit.getState().repos[repoKey('local', '/other')]?.status).toEqual(status())
  })

  it('并发刷新合并为一次请求；includeLog=false 不重载历史', async () => {
    await Promise.all([
      useGit.getState().refresh('local', '/repo'),
      useGit.getState().refresh('local', '/repo'),
    ])
    expect(calls().filter(([, method]) => method === 'git.status')).toHaveLength(1)

    callMock.mockClear()
    await useGit.getState().refresh('local', '/repo', false)
    expect(calls().some(([, method]) => method === 'git.log')).toBe(false)
    expect(calls().some(([, method]) => method === 'git.status')).toBe(true)
  })

  it('在途轮询遇到整刷请求会升级为含 log 的刷新', async () => {
    await Promise.all([
      useGit.getState().refresh('local', '/weak', false),
      useGit.getState().refresh('local', '/weak', true),
    ])
    expect(calls().filter(([, method]) => method === 'git.status')).toHaveLength(1)
    expect(calls().filter(([, method]) => method === 'git.log')).toHaveLength(1)
  })

  it('git.log 失败不挡住 status / branches，成功后清掉历史错误', async () => {
    hook = (method) =>
      method === 'git.log' ? Promise.reject({ code: 'params', message: 'git log 参数无效' }) : null
    await useGit.getState().refresh('local', '/log-fail')
    const key = repoKey('local', '/log-fail')
    expect(useGit.getState().repos[key]?.status).toEqual(status())
    expect(useGit.getState().repos[key]?.error).toBeNull()
    expect(useGit.getState().repos[key]?.historyError).toContain('git log 参数无效')

    hook = null
    await useGit.getState().refresh('local', '/log-fail')
    expect(useGit.getState().repos[key]?.historyError).toBeNull()
    expect(useGit.getState().repos[key]?.commits).toEqual([commit])
  })

  it('轻量轮询：内容不变不换引用、不切 loading，HEAD 不变不读分支', async () => {
    await useGit.getState().refresh('local', '/quiet')
    const key = repoKey('local', '/quiet')
    const before = useGit.getState().repos[key]
    callMock.mockClear()
    const seen: boolean[] = []
    const unsub = useGit.subscribe((s) => seen.push(s.repos[key]?.loading ?? false))
    await useGit.getState().refresh('local', '/quiet', false)
    unsub()
    expect(useGit.getState().repos[key]).toBe(before)
    expect(seen).toEqual([])
    expect(calls().map(([, method]) => method)).toEqual(['git.status'])
  })

  it('not_repo 错误给出空态码并清掉旧状态', async () => {
    await useGit.getState().refresh('local', '/repo')
    hook = (method) =>
      method.startsWith('git.') ? Promise.reject({ code: 'not_repo', message: 'fatal: not a git repo' }) : null
    await useGit.getState().refresh('local', '/repo')
    const repo = useGit.getState().repos[repoKey('local', '/repo')]
    expect(repo?.errorCode).toBe('not_repo')
    expect(repo?.error).toBe('当前目录不是 Git 仓库')
    expect(repo?.status).toBeNull()
    useGit.getState().clearError('local', '/repo')
    expect(useGit.getState().repos[repoKey('local', '/repo')]?.error).toBeNull()
  })
})

describe('操作', () => {
  it('操作期间防重复点击，成功后整刷', async () => {
    const gate: { release?: () => void } = {}
    hook = (method) => {
      if (method !== 'git.stage') return null
      return new Promise((resolve) => {
        gate.release = () => resolve({})
      })
    }
    const first = useGit.getState().stage('local', '/repo', ['a.ts'])
    expect(useGit.getState().repos[repoKey('local', '/repo')]?.operation).toBe('stage')
    expect(await useGit.getState().stage('local', '/repo', ['a.ts'])).toBe(false)
    expect(calls().filter(([, method]) => method === 'git.stage')).toHaveLength(1)
    gate.release?.()
    expect(await first).toBe(true)
    expect(useGit.getState().repos[repoKey('local', '/repo')]?.operation).toBeNull()
    expect(calls().filter(([, method]) => method === 'git.status')).toHaveLength(1)
  })

  it('失败保留 operationError，同时尽力刷新状态', async () => {
    hook = (method) =>
      method === 'git.commit'
        ? Promise.reject({ code: 'git_failed', message: 'fatal: hooks failed' })
        : null
    expect(await useGit.getState().commit('local', '/repo', 'msg')).toBe(false)
    const repo = useGit.getState().repos[repoKey('local', '/repo')]
    expect(repo?.operationError).toContain('Git 命令失败')
    expect(repo?.operation).toBeNull()
    expect(repo?.error).toBeNull()
  })

  it('push 无 upstream 时带 setUpstream', async () => {
    await useGit.getState().refresh('local', '/repo')
    callMock.mockClear()
    expect(await useGit.getState().push('local', '/repo')).toBe(true)
    expect(calls().find(([, method]) => method === 'git.push')?.[2]).toEqual({
      cwd: '/repo',
      setUpstream: true,
    })

    upstream = 'origin/main'
    await useGit.getState().refresh('local', '/repo')
    callMock.mockClear()
    await useGit.getState().push('local', '/repo')
    expect(calls().find(([, method]) => method === 'git.push')?.[2]).toEqual({ cwd: '/repo' })
  })

  it.each(['stage', 'unstage', 'discard'] as const)('旧服务的 %s 不提交有通配符歧义的整批路径', async (operation) => {
    const paths = ['other.ts', '[id].ts']
    await useGit.getState().refresh('local', '/repo')
    expect(await useGit.getState()[operation]('local', '/repo', paths)).toBe(false)
    expect(calls().some(([, method]) => method === 'git.' + operation)).toBe(false)
    hook = (method) => method === 'git.status' ? Promise.resolve({ ...status(), supportsLiteralPaths: true }) : null
    await useGit.getState().refresh('local', '/repo')
    expect(await useGit.getState()[operation]('local', '/repo', paths)).toBe(true)
    expect(calls().find(([, method]) => method === 'git.' + operation)?.[2].paths).toEqual(paths)
  })

  it('目标支持时按暂存区内容放弃工作区修改', async () => {
    hook = (method) => method === 'git.status'
      ? Promise.resolve({ ...status(), supportsDiscardUnstaged: true }) : null
    await useGit.getState().refresh('local', '/repo')
    await useGit.getState().discard('local', '/repo', ['both.ts'])
    expect(calls().find(([, method]) => method === 'git.discard')?.[2]).toEqual({
      cwd: '/repo', paths: ['both.ts'], includeUntracked: false, source: 'index',
    })
  })

  it('switch / commit / discard 参数透传', async () => {
    await useGit.getState().switchBranch('local', '/repo', 'feature/x', true)
    await useGit.getState().commit('local', '/repo', 'msg', true)
    await useGit.getState().discard('local', '/repo', ['new.ts'], true)
    expect(calls().find(([, method]) => method === 'git.switch')?.[2]).toEqual({
      cwd: '/repo', branch: 'feature/x', create: true,
    })
    expect(calls().find(([, method]) => method === 'git.commit')?.[2]).toEqual({
      cwd: '/repo', message: 'msg', amend: true,
    })
    expect(calls().find(([, method]) => method === 'git.discard')?.[2]).toEqual({
      cwd: '/repo', paths: ['new.ts'], includeUntracked: true,
    })
  })
})

describe('历史分页与提交文件', () => {
  it('滚动分页追加，短页后 hasMore=false', async () => {
    const full = Array.from({ length: 30 }, (_, index) => ({ ...commit, hash: `h${index}` }))
    hook = (method, params) =>
      method === 'git.log'
        ? Promise.resolve({ commits: params.skip ? [full[29]!, { ...commit, hash: 'last' }] : full })
        : null
    await useGit.getState().refresh('local', '/repo')
    const key = repoKey('local', '/repo')
    expect(useGit.getState().repos[key]?.hasMore).toBe(true)
    await useGit.getState().loadMore('local', '/repo')
    expect(useGit.getState().repos[key]?.commits).toHaveLength(31)
    expect(useGit.getState().repos[key]?.hasMore).toBe(false)
    await useGit.getState().loadMore('local', '/repo')
    expect(calls().filter(([, method, params]) => method === 'git.log' && params.skip !== 0)).toEqual([
      ['local', 'git.log', { cwd: '/repo', skip: 29, limit: 31 }],
    ])
  })

  it('分页边界变化时重读首页，避免不同 HEAD 的提交混合', async () => {
    const full = Array.from({ length: 30 }, (_, index) => ({ ...commit, hash: `h${index}` }))
    hook = (method) => method === 'git.log' ? Promise.resolve({ commits: full }) : null
    await useGit.getState().refresh('local', '/repo')

    hook = (method, params) => method === 'git.log'
      ? Promise.resolve({ commits: params.skip ? [full[28]!, full[29]!] : [commit, ...full.slice(0, 29)] })
      : null
    await useGit.getState().loadMore('local', '/repo')
    expect(useGit.getState().repos[repoKey('local', '/repo')]).toMatchObject({
      commits: [commit, ...full.slice(0, 29)], hasMore: true, logLoading: false,
    })
  })

  it('已加载的分页边界变化时丢弃旧页，即使首页保持相同', async () => {
    const oldHistory = Array.from({ length: 60 }, (_, index) => ({ ...commit, hash: `h${index}` }))
    const first = oldHistory.slice(0, 30)
    const newTail = { ...commit, hash: 'new-tail' }
    hook = (method, params) => method === 'git.log'
      ? Promise.resolve({ commits: params.skip ? oldHistory.slice(29) : first })
      : null
    await useGit.getState().refresh('local', '/repo')
    await useGit.getState().loadMore('local', '/repo')

    hook = (method, params) => method === 'git.log'
      ? Promise.resolve({ commits: params.skip === 59 ? [] : params.skip === 29 ? [first[29]!, newTail] : first })
      : null
    await useGit.getState().loadMore('local', '/repo')
    expect(useGit.getState().repos[repoKey('local', '/repo')]?.commits).toEqual(first)
    await useGit.getState().loadMore('local', '/repo')
    expect(useGit.getState().repos[repoKey('local', '/repo')]).toMatchObject({
      commits: [...first, newTail], hasMore: false, logLoading: false,
    })
  })

  it('在途分页不能追加到刷新替换过的历史', async () => {
    const full = Array.from({ length: 30 }, (_, index) => ({ ...commit, hash: `h${index}` }))
    hook = (method) => method === 'git.log' ? Promise.resolve({ commits: full }) : null
    await useGit.getState().refresh('local', '/repo')

    let resolveOlderPage!: (result: { commits: typeof full }) => void
    const olderPage = new Promise<{ commits: typeof full }>((resolve) => { resolveOlderPage = resolve })
    hook = (method, params) => method === 'git.log'
      ? (params.skip ? olderPage : Promise.resolve({ commits: [commit] }))
      : null
    const load = useGit.getState().loadMore('local', '/repo')
    await useGit.getState().refresh('local', '/repo')
    resolveOlderPage({ commits: [full[29]!, { ...commit, hash: 'old' }] })
    await load
    expect(useGit.getState().repos[repoKey('local', '/repo')]).toMatchObject({
      commits: [commit], hasMore: false, logLoading: false,
    })
  })

  it('提交没变、只移动引用时更新已加载各页的标记，保留分页状态', async () => {
    const main: GitCommitRef = { kind: 'branch', name: 'main', current: true }
    const tag: GitCommitRef = { kind: 'tag', name: 'v1' }
    const history = Array.from({ length: 31 }, (_, index) => ({ ...commit, hash: `h${index}` }))
    const withRefs = (marks: Record<number, GitCommitRef[]>) =>
      history.map((item, index) => marks[index] ? { ...item, refs: marks[index] } : item)
    let current = withRefs({ 0: [main] })
    hook = (method, params) => method === 'git.log'
      ? Promise.resolve({ commits: current.slice(Number(params.skip), Number(params.skip) + Number(params.limit)) })
      : null
    const state = () => useGit.getState().repos[repoKey('local', '/repo')]!
    await useGit.getState().refresh('local', '/repo')
    await useGit.getState().loadMore('local', '/repo')
    expect(state()).toMatchObject({ commits: current, hasMore: false })

    const before = state().commits
    current = withRefs({ 0: [main] })
    await useGit.getState().refresh('local', '/repo')
    expect(state().commits).toBe(before)

    current = withRefs({ 0: [main], 30: [tag] })
    await useGit.getState().refresh('local', '/repo')
    expect(state().commits[30]?.refs).toEqual([tag])
    expect(state().commits[0]).toBe(before[0])
    expect(state().hasMore).toBe(false)
  })

  it('提交文件按 hash 缓存，不重复请求', async () => {
    const files = await useGit.getState().loadCommitFiles('local', '/repo', 'abcdef1')
    expect(files).toEqual([{ path: 'src/a.ts', status: 'M' }])
    await useGit.getState().loadCommitFiles('local', '/repo', 'abcdef1')
    expect(calls().filter(([, method]) => method === 'git.commitFiles')).toHaveLength(1)
  })
})

describe('轮询', () => {
  it('徽标独立轮询分支状态，面板可见时复用完整状态', async () => {
    vi.useFakeTimers()
    const stopBadge = startGitPolling('local', '/repo', 'badge')
    let stopPanel: (() => void) | undefined
    try {
      await vi.advanceTimersByTimeAsync(5_000)
      expect(calls().map(([, method]) => method)).toEqual(['git.branchStatus'])
      expect(useGit.getState().repos[repoKey('local', '/repo')]).toMatchObject({
        branchStatus: { branch: 'main', ahead: 1, behind: 2 }, status: null,
      })
      stopPanel = startGitPolling('local', '/repo')
      callMock.mockClear()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(calls().map(([, method]) => method)).toEqual(['git.status', 'git.branches'])
      expect(useGit.getState().repos[repoKey('local', '/repo')]?.branchStatus?.root).toBe('/repo')
      stopPanel()
      callMock.mockClear()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(calls().map(([, method]) => method)).toEqual(['git.branchStatus'])
      expect(useGit.getState().repos[repoKey('local', '/repo')]?.branchStatus?.root).toBe('/repo')
    } finally {
      stopPanel?.()
      stopBadge()
      vi.useRealTimers()
    }
  })

  it('旧目标仅回退 git.status，徽标缓存不含文件清单', async () => {
    hook = (method) => method === 'git.branchStatus' ? Promise.reject({ code: 'method' }) : null
    await useGit.getState().refreshBranch('legacy', '/repo')
    expect(calls().map(([, method]) => method)).toEqual(['git.branchStatus', 'git.status'])
    expect(useGit.getState().repos[repoKey('legacy', '/repo')]?.branchStatus).toEqual({
      root: '/repo', branch: 'main', ahead: 1, behind: 2,
    })
  })

  it('可见时每 5s 刷新，全部注销后停止', async () => {
    vi.useFakeTimers()
    const stop1 = startGitPolling('local', '/repo')
    const stop2 = startGitPolling('local', '/repo')
    try {
      await vi.advanceTimersByTimeAsync(5_000)
      expect(calls().filter(([, method]) => method === 'git.status').length).toBeGreaterThan(0)
      stop1()
      const afterOneStop = calls().length
      await vi.advanceTimersByTimeAsync(5_000)
      expect(calls().length).toBeGreaterThan(afterOneStop)
      stop2()
      const afterAllStops = calls().length
      await vi.advanceTimersByTimeAsync(10_000)
      expect(calls().length).toBe(afterAllStops)
    } finally {
      stop1()
      stop2()
      vi.useRealTimers()
    }
  })

  it('文件树每 15s 读取完整状态，其余时间只刷新徽标', async () => {
    vi.useFakeTimers()
    const stopBadge = startGitPolling('local', '/repo', 'badge')
    const stopTree = startGitPolling('local', '/repo', 'tree')
    try {
      await vi.advanceTimersByTimeAsync(10_000)
      expect(calls().map(([, method]) => method)).toEqual(['git.branchStatus', 'git.branchStatus'])
      callMock.mockClear()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(calls().map(([, method]) => method)).toEqual(['git.status', 'git.branches'])
      stopTree()
      callMock.mockClear()
      await vi.advanceTimersByTimeAsync(15_000)
      expect(calls().some(([, method]) => method === 'git.status')).toBe(false)
    } finally {
      stopTree()
      stopBadge()
      vi.useRealTimers()
    }
  })

  it('普通目录只探测一次，不随轮询和文件变化重试', async () => {
    vi.useFakeTimers()
    hook = () => Promise.reject({ code: 'not_repo', message: '' })
    const stop = startGitPolling('local', '/plain', 'tree')
    try {
      await useGit.getState().refresh('local', '/plain', false)
      callMock.mockClear()
      listeners.get('fs.changed')!('local', { paths: ['/plain/a'] })
      await vi.advanceTimersByTimeAsync(30_000)
      expect(calls()).toEqual([])
    } finally {
      stop()
      vi.useRealTimers()
    }
  })
})

describe('文件变化', () => {
  const statusCalls = () => calls().filter(([, method]) => method === 'git.status').length
  const change = (path: string, targetId = 'local') => listeners.get('fs.changed')!(targetId, { paths: [path] })

  it('合并连续变化并限频，忽略其他目标和目录，文件树隐藏后取消', async () => {
    vi.useFakeTimers()
    const stop = startGitPolling('local', '/repo', 'tree')
    try {
      change('/repo/a', 'other')
      change('/repository/a')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(statusCalls()).toBe(0)

      change('/repo/a')
      change('/repo/b')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(statusCalls()).toBe(1)

      change('/repo/a')
      await vi.advanceTimersByTimeAsync(4_900)
      expect(statusCalls()).toBe(1)
      await vi.advanceTimersByTimeAsync(100)
      expect(statusCalls()).toBe(2)

      change('/repo/a')
      stop()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(statusCalls()).toBe(2)
    } finally {
      stop()
      vi.useRealTimers()
    }
  })

  it('读取期间又有变化时，等在途读取结束后再读一次', async () => {
    vi.useFakeTimers()
    const stop = startGitPolling('local', '/repo', 'tree')
    let release!: (value: unknown) => void
    hook = (method) => method === 'git.status' ? new Promise((resolve) => { release = resolve }) : null
    try {
      const reading = useGit.getState().refresh('local', '/repo', false)
      change('/repo/a')
      await vi.advanceTimersByTimeAsync(2_000)
      expect(statusCalls()).toBe(1)
      hook = null
      release(status())
      await reading
      await vi.advanceTimersByTimeAsync(0)
      expect(statusCalls()).toBe(2)
    } finally {
      stop()
      vi.useRealTimers()
    }
  })
})

describe('增删行数', () => {
  const key = repoKey('local', '/repo')
  const stats = (added: number) => ({ staged: [], unstaged: [{ path: 'a.ts', added, removed: 0 }] })
  const statCalls = () => calls().filter(([, method]) => method === 'git.diffStat').length
  const dirty = () => ({ ...status(), files: [{ path: 'a.ts', index: '.', worktree: 'M', conflict: false }] })
  const diffStats = () => useGit.getState().repos[key]?.diffStats
  const settle = () => new Promise((resolve) => setTimeout(resolve))

  it('面板可见且有改动时才读取，内容不变沿用旧引用', async () => {
    let reply = stats(1)
    let files = dirty()
    hook = (method) => method === 'git.status' ? Promise.resolve(files)
      : method === 'git.diffStat' ? Promise.resolve(reply) : null
    const stopTree = startGitPolling('local', '/repo', 'tree')
    let stopPanel: (() => void) | undefined
    try {
      await useGit.getState().refresh('local', '/repo')
      expect(statCalls()).toBe(0)

      stopPanel = startGitPolling('local', '/repo')
      await useGit.getState().refresh('local', '/repo')
      await settle()
      const first = diffStats()
      expect(first).toEqual(stats(1))

      reply = stats(1)
      await useGit.getState().refresh('local', '/repo', false)
      await settle()
      expect(statCalls()).toBe(2)
      expect(diffStats()).toBe(first)

      reply = stats(2)
      await useGit.getState().refresh('local', '/repo', false)
      await settle()
      expect(diffStats()).toEqual(stats(2))

      files = status()
      await useGit.getState().refresh('local', '/repo', false)
      await settle()
      expect(statCalls()).toBe(3)
      expect(diffStats()).toBeNull()
    } finally {
      stopPanel?.()
      stopTree()
    }
  })

  it('文件列表不等待行数，在途读取不重叠，操作后补读一次', async () => {
    const pending: Array<(value: unknown) => void> = []
    hook = (method) => method === 'git.status' ? Promise.resolve(dirty())
      : method === 'git.diffStat' ? new Promise((resolve) => pending.push(resolve)) : null
    const stop = startGitPolling('local', '/repo')
    try {
      await useGit.getState().refresh('local', '/repo')
      expect(useGit.getState().repos[key]?.status?.files).toHaveLength(1)
      expect(diffStats()).toBeNull()

      await useGit.getState().refresh('local', '/repo', false)
      expect(statCalls()).toBe(1)
      await useGit.getState().stage('local', '/repo', ['a.ts'])
      expect(statCalls()).toBe(1)

      pending[0]!(stats(1))
      await settle()
      expect(statCalls()).toBe(2)
      pending[1]!(stats(2))
      await settle()
      expect(diffStats()).toEqual(stats(2))
      expect(statCalls()).toBe(2)
    } finally {
      stop()
    }
  })

  it('统计很慢时轮询按耗时错开，手动刷新立即读取', async () => {
    let now = 0
    let took = 1_000
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    hook = (method) => method === 'git.status' ? Promise.resolve(dirty())
      : method === 'git.diffStat' ? Promise.resolve(stats(1)).finally(() => { now += took }) : null
    const stop = startGitPolling('local', '/repo')
    const read = async (at: number, manual = false) => {
      now = at
      await useGit.getState().refresh('local', '/repo', manual)
      await settle()
      return statCalls()
    }
    try {
      expect(await read(0)).toBe(1)
      expect(await read(10_000)).toBe(1)
      expect(await read(10_000, true)).toBe(2)
      expect(await read(20_000)).toBe(2)
      took = 400
      expect(await read(21_000)).toBe(3)
      expect(await read(21_500)).toBe(4)
    } finally {
      stop()
      clock.mockRestore()
    }
  })

  it.each(['method', 'unknown_method'])('旧目标返回 %s 时不再请求也不提示，重新连接后再试', async (code) => {
    hook = (method) => method === 'git.status' ? Promise.resolve(dirty())
      : method === 'git.diffStat' ? Promise.reject({ code, message: '未知方法' }) : null
    const stop = startGitPolling('local', '/repo')
    try {
      await useGit.getState().refresh('local', '/repo')
      await settle()
      await useGit.getState().refresh('local', '/repo')
      await useGit.getState().refresh('local', '/repo', false)
      await settle()
      expect(statCalls()).toBe(1)
      expect(useGit.getState().repos[key]).toMatchObject({ error: null, operationError: null, diffStats: null })

      listeners.get('target.state')!('', { id: 'local', state: 'ready' })
      await useGit.getState().refresh('local', '/repo')
      await settle()
      expect(statCalls()).toBe(2)
      listeners.get('target.state')!('', { id: 'local', state: 'ready' })
    } finally {
      stop()
    }
  })

  it('临时失败保留已有数字，下次刷新重试', async () => {
    let fail = false
    hook = (method) => method === 'git.status' ? Promise.resolve(dirty())
      : method === 'git.diffStat' ? (fail ? Promise.reject({ code: 'git_failed', message: 'x' }) : Promise.resolve(stats(1))) : null
    const stop = startGitPolling('local', '/repo')
    try {
      await useGit.getState().refresh('local', '/repo')
      await settle()
      fail = true
      await useGit.getState().refresh('local', '/repo')
      await settle()
      expect(diffStats()).toEqual(stats(1))
      expect(useGit.getState().repos[key]?.error).toBeNull()
      await useGit.getState().refresh('local', '/repo')
      await settle()
      expect(statCalls()).toBe(3)
    } finally {
      stop()
    }
  })
})
