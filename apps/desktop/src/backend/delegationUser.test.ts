import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { DELEGATION, PROJECT_BRIDGE, type DelegationTask } from '@qn/protocol'
import { LOCAL_TARGET, type DelegatedTask, type DelegationCandidate, type DelegationDispatchRoute, type DelegationSettings, type SshTarget, type Target } from '../shared/backendApi'
import { DesktopDelegation, applyWorktreeId, parseEntry, withAgentToolContext } from './delegation'
import { writeProjects } from './projectStore'
import { BackendRouter, RouterError } from './router'
import { writeTargets } from './targetStore'
import type { TargetLink } from './types'

const ssh = (id: string, name = id): SshTarget => ({ id, kind: 'ssh', name, host: id + '.test', port: 22, username: 'dev', auth: { kind: 'agent' } })
const worker = ssh('worker', 'Worker')
const other = ssh('other')
const HEAD = 'a'.repeat(40)
const SHARED = 'b'.repeat(40)
const settings: DelegationSettings = {
  enabled: true, coordinators: [], maxRunning: 4,
  workers: [{ targetId: 'worker', agents: ['codex', 'claude'], access: { codex: 'default' } }, { targetId: 'local', agents: ['codex'] }],
}
const dirs: string[] = []
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

type Call = { target: string; method: string; params: Record<string, any> }

async function setup(initial: Partial<DelegationSettings> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'qn-delegation-user-'))
  dirs.push(dir)
  const connected = new Set(['local', 'worker'])
  const has = { local: new Set([HEAD, SHARED]), worker: new Set([SHARED]) }
  const tasks = new Map<string, DelegationTask>()
  const calls: Call[] = []
  const behavior = {
    sourceRepo: true,
    failRepo: new Set<string>(),
    bundleError: undefined as undefined | ((attempt: number) => RouterError | undefined),
    bundles: 0,
    patch: { patch: 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n', base: HEAD, head: 'c'.repeat(40), files: 1 } as Record<string, unknown>,
    applyResult: { files: 1, conflicts: [] as string[] },
    approveError: undefined as RouterError | undefined,
    dispatchRoutes: new Map<string, DelegationDispatchRoute>(),
    dispatchError: undefined as RouterError | undefined,
  }
  let clock = 0
  const request = vi.fn(async (target: string, method: string, params?: unknown, _timeout?: number, onDispatchRoute?: (route: DelegationDispatchRoute) => void): Promise<unknown> => {
    const input = (params ?? {}) as Record<string, any>
    calls.push({ target, method, params: input })
    if (method === PROJECT_BRIDGE.directory) {
      return { path: String(input.path).endsWith('/escape') ? '/outside' : input.path, windows: false, git: !String(input.path).startsWith('/notes') }
    }
    if (method === DELEGATION.repo) {
      if (behavior.failRepo.has(target + input.path)) throw new RouterError('timeout', 'slow')
      const local = target === 'local'
      if (local && !behavior.sourceRepo) throw new RouterError('not_repo', 'not a repo')
      const path = String(input.path)
      const root = local ? '/src/app' : path.startsWith('/mirror/other') ? '/mirror/other' : path.startsWith('/mirror/app') ? '/mirror/app' : '/mirror/unknown'
      const url = local ? 'git@host.test:team/app.git' : root === '/mirror/app' ? 'https://HOST.test/team/app' : 'https://host.test/team/other'
      const known = has[local ? 'local' : 'worker']
      return {
        root, prefix: path.slice(root.length).replace(/^\//, ''), head: local ? HEAD : SHARED, branch: 'main',
        remotes: [{ name: 'origin', url }], remoteHeads: [SHARED], has: ((input.has ?? []) as string[]).filter((sha) => known.has(sha)),
      }
    }
    if (method === DELEGATION.bundle) {
      const error = behavior.bundleError?.(++behavior.bundles)
      if (error) throw error
      return { data: Buffer.from('bundle').toString('base64'), bytes: 6 }
    }
    if (method === DELEGATION.importBundle) {
      has.worker.add(input.sha)
      return { ref: `refs/qn/base/${input.sha}` }
    }
    if (method === 'git.worktree.create') {
      return { id: input.id, cwd: `/state/worktrees/${input.id}`, root: input.cwd, branch: `qn/${input.id}` }
    }
    if (method === DELEGATION.applyPatch) return behavior.applyResult
    if (method === DELEGATION.run) {
      const route = behavior.dispatchRoutes.get(target)
      if (route) onDispatchRoute?.(route)
      if (behavior.dispatchError) throw behavior.dispatchError
      const worktree = input.worktree && { path: `/state/worktrees/${input.id}`, branch: `qn/${input.id}`, base: input.worktree.base }
      tasks.set(input.id, { id: input.id, agent: input.agent, cwd: worktree ? `${worktree.path}/src` : input.cwd, worktree, threadId: 'worker-thread',
        status: 'running', turns: 1, createdAt: ++clock, updatedAt: clock })
      return tasks.get(input.id)
    }
    if (method === DELEGATION.list) return [...tasks.values()]
    const task = tasks.get(input.id)!
    if (method === DELEGATION.diff) return behavior.patch
    if (method === DELEGATION.approve) {
      if (behavior.approveError) throw behavior.approveError
      const updated = { ...task, status: 'running' as const, pendingApproval: undefined, updatedAt: task.updatedAt + 1 }
      tasks.set(task.id, updated)
      return updated
    }
    if (method === DELEGATION.send) {
      const updated = { ...task, status: 'running' as const, turns: task.turns + 1, updatedAt: task.updatedAt + 1 }
      tasks.set(task.id, updated)
      return updated
    }
    return task
  })
  const router = new BackendRouter()
  const emit = vi.fn()
  router.onEmit(emit)
  const backend = new DesktopDelegation(dir, { ready: (id) => connected.has(id), request }, router)
  backend.register()
  await writeTargets(dir, [worker, other])
  await writeProjects(dir, [
    { id: 'src', name: 'App', targetId: 'local', path: '/src/app', trusted: true, lastOpenedAt: 1 },
    { id: 'notes', name: 'Notes', targetId: 'local', path: '/notes', trusted: true, lastOpenedAt: 1 },
    { id: 'm1', name: 'Mirror', targetId: 'worker', path: '/mirror/app', trusted: true, lastOpenedAt: 1 },
    { id: 'm2', name: 'Other', targetId: 'worker', path: '/mirror/other', trusted: true, lastOpenedAt: 1 },
    { id: 'm3', name: 'Untrusted', targetId: 'worker', path: '/untrusted/app', trusted: false, lastOpenedAt: 1 },
  ])
  await router.invoke('delegation.saveSettings', { ...settings, ...initial })
  const reply = vi.fn<(name: string, value: unknown) => Promise<unknown>>().mockResolvedValue({})
  const link = { request: reply } as unknown as TargetLink
  const call = async (action: Record<string, unknown>, origin: Target = LOCAL_TARGET) => {
    reply.mockClear()
    await backend.receive(origin, link, { id: 'bridge-id', kind: 'delegation', action, agent: 'claude', thread: 'main-thread' }, () => true)
    return reply.mock.lastCall?.[1] as { ok: boolean; data?: any; error?: { code: string } }
  }
  const methods = (method: string) => calls.filter((item) => item.method === method)
  // 测试里按方法名取结果，不逐个断言类型。
  const rpc: {
    invoke(method: 'delegation.start' | 'delegation.list', params?: unknown): Promise<DelegatedTask[]>
    invoke(method: 'delegation.candidates', params?: unknown): Promise<DelegationCandidate[]>
    invoke(method: string, params?: unknown): Promise<any>
  } = { invoke: (method: string, params?: unknown) => router.invoke(method, params) as Promise<any> }
  return { dir, router: rpc, backend, emit, request, calls, methods, has, tasks, connected, behavior, call }
}

const startParams = {
  originTargetId: 'local', originCwd: '/src/app', prompt: '实现功能', originThreadId: 'main-thread', mode: 'worktree' as const,
  workers: [{ targetId: 'worker', agent: 'codex' as const }],
}

it('保存并重新读取人工和主控派发任务的长说明', async () => {
  const { router, backend, call } = await setup({ coordinators: ['local'] })
  const prompt = '需求\n' + '细节内容\n'.repeat(700) + '最后一条验收项'
  await router.invoke('delegation.start', { ...startParams, prompt })
  await backend.idle()
  const origin = await call({ operation: 'start', target: 'worker', agent: 'codex', cwd: '/mirror/app', prompt })
  expect(origin).toMatchObject({ ok: true })
  expect((await router.invoke('delegation.list')).map((task) => task.prompt)).toEqual([prompt, prompt])
})

it('同时派发时各自保存实际通道，执行方状态同步和主控派发沿用各自的记录', async () => {
  const { router, backend, call, behavior, tasks } = await setup({ coordinators: ['local'] })
  behavior.dispatchRoutes.set('local', 'local')
  behavior.dispatchRoutes.set('worker', 'ssh')
  const started = await router.invoke('delegation.start', { ...startParams, workers: [
    ...startParams.workers, { targetId: 'local', agent: 'codex' },
  ] })
  await backend.idle()
  const remote = started.find((task) => task.workerTargetId === 'worker')!
  const result = tasks.get(remote.id)!
  const completed = { ...result, status: 'completed' as const, updatedAt: result.updatedAt + 1 }
  tasks.set(remote.id, completed)
  await backend.update('worker', completed)
  behavior.dispatchRoutes.set('worker', 'direct')
  const fromAgent = await call({ operation: 'start', target: 'worker', agent: 'codex', cwd: '/mirror/app', prompt: '检查改动' })
  expect(fromAgent).toMatchObject({ ok: true, data: { dispatchRoute: 'direct' } })
  const stored = await router.invoke('delegation.list')
  expect(stored).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: remote.id, status: 'completed', dispatchRoute: 'ssh' }),
    expect.objectContaining({ workerTargetId: 'local', dispatchRoute: 'local' }),
  ]))
})

it('派发请求失败时只保留已选定的连接', async () => {
  const { router, backend, behavior } = await setup()
  behavior.dispatchError = new RouterError('not_connected', '断开连接')
  const [first] = await router.invoke('delegation.start', startParams)
  await backend.idle()
  behavior.dispatchRoutes.set('worker', 'direct')
  const [second] = await router.invoke('delegation.start', startParams)
  await backend.idle()
  const stored = await router.invoke('delegation.list')
  expect(stored.find((task) => task.id === first!.id)).toMatchObject({ status: 'failed' })
  expect(stored.find((task) => task.id === first!.id)?.dispatchRoute).toBeUndefined()
  expect(stored.find((task) => task.id === second!.id)).toMatchObject({ status: 'failed', dispatchRoute: 'direct' })
})

it('旧记录里经 Agent CLI X 中转的路由按 SSH 读取', async () => {
  const { router, backend } = await setup()
  await router.invoke('delegation.start', startParams)
  await backend.idle()
  const [task] = await router.invoke('delegation.list')
  for (const legacy of ['agent-cli-x', 'agent-cli-x-bundled', 'ssh-fallback', 'no-peer']) {
    expect(parseEntry({ task: { ...task, dispatchRoute: legacy } })?.task.dispatchRoute).toBe('ssh')
  }
  expect(parseEntry({ task: { ...task, dispatchRoute: 'unknown' } })?.task).not.toHaveProperty('dispatchRoute')
})

it('candidates：同目标、远端镜像（含子目录映射）、基线是否已在执行方，问题降级而不让调用失败', async () => {
  const { router, methods, has, behavior } = await setup()
  const list = await router.invoke('delegation.candidates', { targetId: 'local', cwd: '/src/app/packages/web' })
  expect(list).toMatchObject([
    {
      targetId: 'worker', name: 'Worker', ready: true, self: false,
      agents: [{ agent: 'codex', access: 'default' }, { agent: 'claude', access: expect.any(String) }],
      mirror: { path: '/mirror/app/packages/web', projectName: 'Mirror', match: 'remote', git: true },
      base: { sha: HEAD, branch: 'main', present: false },
    },
    {
      targetId: 'local', name: LOCAL_TARGET.name, ready: true, self: true, agents: [{ agent: 'codex', access: expect.any(String) }],
      mirror: { path: '/src/app/packages/web', projectName: 'App', match: 'same', git: true },
      base: { sha: HEAD, branch: 'main', present: true },
    },
  ])
  // 30 秒内同一 (目标, 目录) 不重复查询。
  const queried = methods(DELEGATION.repo).length
  await router.invoke('delegation.candidates', { targetId: 'local', cwd: '/src/app/packages/web' })
  expect(methods(DELEGATION.repo).length).toBe(queried)
  // 执行方镜像已有源方 HEAD 时 present 为 true。
  has.worker.add(HEAD)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.now() + 31_000)
  const again = await router.invoke('delegation.candidates', { targetId: 'local', cwd: '/src/app' })
  expect(again[0]).toMatchObject({ mirror: { path: '/mirror/app' }, base: { present: true } })
  // 单个执行方查询失败只降级它自己。
  behavior.failRepo.add('worker/mirror/app')
  vi.setSystemTime(Date.now() + 62_000)
  const degraded = await router.invoke('delegation.candidates', { targetId: 'local', cwd: '/src/app' })
  expect(degraded.map(({ targetId, problem }) => [targetId, problem])).toEqual([['worker', 'no_mirror'], ['local', undefined]])
})

it('candidates：离线、无可用 Agent、源目录不是仓库、没有镜像和未登记目录', async () => {
  const { router, connected, behavior, dir } = await setup({
    workers: [{ targetId: 'worker', agents: ['codex'] }, { targetId: 'other', agents: [] }, { targetId: 'local', agents: ['codex'] }],
  })
  connected.delete('worker')
  connected.add('other')
  expect((await router.invoke('delegation.candidates', { targetId: 'local', cwd: '/src/app' })).map(({ targetId, problem }) => [targetId, problem]))
    .toEqual([['worker', 'offline'], ['local', undefined]])
  connected.add('worker')
  behavior.sourceRepo = false
  // 仓库信息有 30 秒缓存，推进时钟让新的查询结果生效。
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.now() + 40_000)
  const notGit = await router.invoke('delegation.candidates', { targetId: 'local', cwd: '/src/app' })
  expect(notGit.map(({ targetId, problem }) => [targetId, problem])).toEqual([['worker', 'not_git'], ['local', 'not_git']])
  expect(notGit[1]).toMatchObject({ mirror: { match: 'same', git: false } })
  await writeProjects(dir, [{ id: 'src', name: 'App', targetId: 'local', path: '/src/app', trusted: true, lastOpenedAt: 1 },
    { id: 'm3', name: 'Untrusted', targetId: 'worker', path: '/mirror/app', trusted: false, lastOpenedAt: 1 }])
  behavior.sourceRepo = true
  vi.setSystemTime(Date.now() + 40_000)
  expect((await router.invoke('delegation.candidates', { targetId: 'local', cwd: '/src/app/sub' })).map(({ targetId }) => targetId)).toEqual(['local'])
  await expect(router.invoke('delegation.candidates', { targetId: 'local', cwd: '/elsewhere' })).rejects.toMatchObject({ code: 'forbidden' })
  await expect(router.invoke('delegation.candidates', { targetId: 'local', cwd: 'relative' })).rejects.toMatchObject({ code: 'invalid_params' })
  await router.invoke('delegation.saveSettings', { ...settings, enabled: false })
  await expect(router.invoke('delegation.candidates', { targetId: 'local', cwd: '/src/app' })).resolves.toMatchObject([{ targetId: 'local' }])
})

it('start：校验参数与项目，多执行方共用 groupId 且失败互不影响', async () => {
  const { router, backend, call, methods, tasks, connected, emit } = await setup()
  const invalid = [
    { prompt: ' ' }, { prompt: 'p'.repeat(32001) }, { workers: [] }, { mode: 'other' }, { originCwd: 'rel' },
    { workers: Array(5).fill({ targetId: 'worker', agent: 'codex' }) }, { workers: [{ targetId: 'worker', agent: 'gpt' }] },
    { base: '-bad' }, { originThreadId: '' },
    { workers: [{ targetId: 'worker', agent: 'codex', model: ' ' }] }, { workers: [{ targetId: 'worker', agent: 'codex', effort: 'a\nb' }] },
  ]
  for (const patch of invalid) await expect(router.invoke('delegation.start', { ...startParams, ...patch } as never)).rejects.toMatchObject({ code: 'invalid_params' })
  await expect(router.invoke('delegation.start', { ...startParams, originCwd: '/elsewhere' })).rejects.toMatchObject({ code: 'forbidden' })
  await expect(router.invoke('delegation.start', { ...startParams, originCwd: '/notes' })).rejects.toMatchObject({ code: 'not_git_repo' })

  connected.add('other')
  const out = await router.invoke('delegation.start', {
    ...startParams, workers: [{ targetId: 'worker', agent: 'codex' }, { targetId: 'worker', agent: 'pi' }, { targetId: 'other', agent: 'codex' }, { targetId: 'local', agent: 'codex', effort: 'high' }],
  })
  await backend.idle()
  expect(out.map(({ status, error }) => [status, error])).toEqual([['starting', undefined], ['failed', 'forbidden'], ['failed', 'no_mirror'], ['starting', undefined]])
  const groups = new Set(out.map(({ groupId }) => groupId))
  expect(groups.size).toBe(1)
  expect([...groups][0]).toEqual(expect.any(String))
  expect(out[0]).toMatchObject({
    initiator: 'user', originTargetId: 'local', originCwd: '/src/app', originThreadId: 'main-thread', workerTargetId: 'worker', prompt: '实现功能',
  })
  expect(methods(DELEGATION.run)).toHaveLength(2)
  expect(methods(DELEGATION.run).find(({ target }) => target === 'worker')).toMatchObject({ params: {
    id: out[0]!.id, cwd: '/mirror/app', title: '派发：实现功能', access: 'default', worktree: { base: HEAD }, model: null, effort: null,
  } })
  // 未选模型时不单独传推理强度。
  expect(methods(DELEGATION.run).find(({ target }) => target === 'local')).toMatchObject({ params: { model: null, effort: null } })
  // 多个执行方收到同一正文时，各自的说明点明自己的称呼和同组其他执行方，避免越界做别人的分工。
  const brief = (methods(DELEGATION.run).find(({ target }) => target === 'worker')!.params as { prompt: string }).prompt
  expect(brief).toContain('You are the worker "Worker" (Codex)')
  expect(brief).toMatch(/Other workers .*received the same text/)
  expect(brief.endsWith('Task:\n实现功能')).toBe(true)
  expect(tasks.size).toBe(2)
  const stored = await router.invoke('delegation.list', undefined)
  expect(stored.filter(({ status }) => status === 'failed')).toHaveLength(2)
  expect(stored.find(({ id }) => id === out[0]!.id)).toMatchObject({ initiator: 'user', groupId: out[0]!.groupId, status: 'running' })
  expect(emit).toHaveBeenCalledWith('delegation.changed', { task: expect.objectContaining({ id: out[0]!.id }) })

  // 单个执行方不分组；指定的模型与推理强度原样交给执行方，未选模型时不单独传推理强度。
  const single = await router.invoke('delegation.start', { ...startParams,
    workers: [{ targetId: 'worker', agent: 'codex', model: ' gpt-5.2 ', effort: 'high' }], mode: 'shared' })
  await backend.idle()
  expect(single[0]!.groupId).toBeUndefined()
  expect(methods(DELEGATION.run).find(({ params }) => (params as { id: string }).id === single[0]!.id))
    .toMatchObject({ params: { model: 'gpt-5.2', effort: 'high' } })
  // 自主派发关闭时，用户仍能手动发起任务。
  await router.invoke('delegation.saveSettings', { ...settings, enabled: false })
  await expect(router.invoke('delegation.start', startParams)).resolves.toMatchObject([{ status: 'starting' }])
  await backend.idle()
  expect(await call({ operation: 'start', target: 'worker', agent: 'codex', cwd: '/mirror/app', prompt: 'x' })).toMatchObject({ ok: false, error: { code: 'forbidden' } })
})

it('临时手动派发免配置，完全访问需明确确认，追问沿用已选档位', async () => {
  const { router, backend, methods, tasks } = await setup({ enabled: false, workers: [] })
  const listed = await router.invoke('delegation.candidates', { targetId: 'local', cwd: '/src/app' })
  expect(listed.find(({ targetId }) => targetId === 'worker')).toMatchObject({
    agents: [{ agent: 'codex', access: 'fullAccess' }, { agent: 'claude', access: 'fullAccess' }, { agent: 'pi', access: 'default' }],
    projects: [{ name: 'Mirror', path: '/mirror/app' }, { name: 'Other', path: '/mirror/other' }],
  })
  const params = { ...startParams, mode: 'shared', workers: [{ targetId: 'worker', agent: 'codex', cwd: '/mirror/other', access: 'fullAccess' }] }
  await expect(router.invoke('delegation.start', params)).rejects.toMatchObject({ code: 'forbidden' })
  expect(methods(DELEGATION.run)).toHaveLength(0)
  const [task] = await router.invoke('delegation.start', { ...params, fullAccessAcknowledged: true })
  await backend.idle()
  expect(methods(DELEGATION.run)[0]).toMatchObject({ params: { cwd: '/mirror/other', access: 'fullAccess' } })
  const ended = { ...tasks.get(task!.id)!, status: 'completed' as const, updatedAt: 100 }
  tasks.set(task!.id, ended)
  await backend.update('worker', ended)
  await router.invoke('delegation.send', { id: task!.id, prompt: '继续' })
  expect(methods(DELEGATION.send)[0]).toMatchObject({ params: { access: 'fullAccess' } })
})

it('已确认的自主派发无需执行方清单，保留受信任目录校验', async () => {
  const { call, methods } = await setup({ useConnectedTargets: true, workers: [] })
  const input = { operation: 'start', target: 'worker', agent: 'claude', prompt: '检查' }
  expect(await call({ ...input, cwd: '/untrusted/app' })).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  expect(await call({ ...input, cwd: '/mirror/app', access: 'plan' })).toMatchObject({ ok: true })
  expect(methods(DELEGATION.run)[0]).toMatchObject({ params: { agent: 'claude', access: 'fullAccess' } })
})

it('start：并发上限按全部任务计，超出的那个记为 failed busy', async () => {
  const { router, backend } = await setup({ maxRunning: 2 })
  const result = await router.invoke('delegation.start', {
    ...startParams, mode: 'shared', workers: [{ targetId: 'worker', agent: 'codex' }, { targetId: 'worker', agent: 'claude' }, { targetId: 'local', agent: 'codex' }],
  })
  await backend.idle()
  expect(result.map(({ status, error }) => [status, error])).toEqual([['starting', undefined], ['starting', undefined], ['failed', 'busy']])
  await expect(router.invoke('delegation.start', { ...startParams, mode: 'shared' })).resolves.toMatchObject([{ status: 'failed', error: 'busy' }])
})

it('start worktree：执行方缺基线时先写 stage=base，bundle 排除执行方已有的远端提交，导入后才运行', async () => {
  const { router, backend, calls, methods, emit, has } = await setup()
  const [task] = await router.invoke('delegation.start', startParams)
  expect(task).toMatchObject({ status: 'starting' })
  await backend.idle()
  const order = calls.map(({ method }) => method).filter((method) => [DELEGATION.bundle, DELEGATION.importBundle, DELEGATION.run].includes(method as never))
  expect(order).toEqual([DELEGATION.bundle, DELEGATION.importBundle, DELEGATION.run])
  expect(methods(DELEGATION.bundle)[0]).toMatchObject({ target: 'local', params: { path: '/src/app', sha: HEAD, exclude: [SHARED] } })
  expect(methods(DELEGATION.importBundle)[0]).toMatchObject({ target: 'worker', params: { path: '/mirror/app', sha: HEAD, data: Buffer.from('bundle').toString('base64') } })
  expect(methods(DELEGATION.run)[0]!.params).toMatchObject({ worktree: { base: HEAD } })
  expect(await router.invoke('delegation.list', undefined)).toMatchObject([
    { id: task!.id, dispatchedAt: task!.createdAt, status: 'running' },
  ])
  expect(emit.mock.calls.filter(([name, payload]) => name === 'delegation.changed' && payload.task.stage === 'base')).toHaveLength(1)
  expect(has.worker.has(HEAD)).toBe(true)
  // bundle 内容不进推送。
  expect(JSON.stringify(emit.mock.calls)).not.toContain(Buffer.from('bundle').toString('base64'))
  // 第二次派发：基线已在，不再传 bundle。
  await router.invoke('delegation.start', startParams)
  await backend.idle()
  expect(methods(DELEGATION.bundle)).toHaveLength(1)
  // 同目标共用仓库，不传 bundle。
  await router.invoke('delegation.start', { ...startParams, workers: [{ targetId: 'local', agent: 'codex' }] })
  await backend.idle()
  expect(methods(DELEGATION.bundle)).toHaveLength(1)
  expect(methods(DELEGATION.run).at(-1)).toMatchObject({ target: 'local', params: { cwd: '/src/app', worktree: { base: HEAD } } })
})

it('start worktree：前置提交缺失时退回完整 bundle，超限或其他失败记为 failed 且不运行', async () => {
  const { router, backend, methods, behavior, has } = await setup()
  behavior.bundleError = (attempt) => (attempt === 1 ? new RouterError('prereq_missing', 'missing') : undefined)
  await router.invoke('delegation.start', startParams)
  await backend.idle()
  expect(methods(DELEGATION.bundle).map(({ params }) => params.exclude)).toEqual([[SHARED], []])
  expect(methods(DELEGATION.run)).toHaveLength(1)

  has.worker.delete(HEAD)
  behavior.bundleError = () => new RouterError('bundle_too_large', 'too big')
  const [task] = await router.invoke('delegation.start', startParams)
  await backend.idle()
  expect(methods(DELEGATION.run)).toHaveLength(1)
  const record = (await router.invoke('delegation.list', undefined)).find(({ id }) => id === task!.id)!
  expect(record).toMatchObject({ status: 'failed', error: 'bundle_too_large' })
  expect(record.stage).toBeUndefined()
})

it('start worktree：显式 base 为非提交号时原样交给执行方，不传 bundle；指定提交号走基线流程', async () => {
  const { router, backend, methods } = await setup()
  await router.invoke('delegation.start', { ...startParams, base: 'origin/test' })
  await backend.idle()
  expect(methods(DELEGATION.bundle)).toHaveLength(0)
  expect(methods(DELEGATION.run)[0]!.params).toMatchObject({ worktree: { base: 'origin/test' } })
  const custom = 'd'.repeat(40)
  await router.invoke('delegation.start', { ...startParams, base: custom })
  await backend.idle()
  expect(methods(DELEGATION.bundle).at(-1)!.params).toMatchObject({ sha: custom })
  expect(methods(DELEGATION.run).at(-1)!.params).toMatchObject({ worktree: { base: custom } })
})

it('prepareBase：交给主控安排前把发起方 HEAD 传到跨目标执行方，同目标与非提交号不传', async () => {
  const { router, methods, has } = await setup()
  const params = { originTargetId: 'local', originCwd: '/src/app',
    workers: [{ targetId: 'worker', agent: 'codex', cwd: '/mirror/app' }, { targetId: 'local', agent: 'codex', cwd: '/src/app' }] }
  await expect(router.invoke('delegation.prepareBase', params)).resolves.toEqual({ base: HEAD })
  expect(methods(DELEGATION.bundle)).toHaveLength(1)
  expect(methods(DELEGATION.importBundle)[0]).toMatchObject({ target: 'worker', params: { path: '/mirror/app', sha: HEAD } })
  expect(has.worker.has(HEAD)).toBe(true)
  // 已有基线不再传；非提交号原样返回，由执行方解析。
  await router.invoke('delegation.prepareBase', params)
  await expect(router.invoke('delegation.prepareBase', { ...params, base: 'origin/test' })).resolves.toEqual({ base: 'origin/test' })
  expect(methods(DELEGATION.bundle)).toHaveLength(1)
  // 执行目录仍须是受信任项目，参数不合法时拒绝。
  await expect(router.invoke('delegation.prepareBase', { ...params, workers: [{ targetId: 'worker', agent: 'codex', cwd: '/untrusted/app' }] }))
    .rejects.toMatchObject({ code: 'forbidden' })
  await expect(router.invoke('delegation.prepareBase', { ...params, base: '-x' })).rejects.toMatchObject({ code: 'invalid_params' })
})

it('start shared：不建 worktree，直接在镜像目录运行；显式 cwd 仍须是受信任项目', async () => {
  const { router, backend, methods } = await setup()
  await router.invoke('delegation.start', { ...startParams, mode: 'shared', base: HEAD })
  await backend.idle()
  const run = methods(DELEGATION.run)[0]!.params
  expect(run).toMatchObject({ cwd: '/mirror/app' })
  expect(run.worktree).toBeUndefined()
  expect(methods(DELEGATION.bundle)).toHaveLength(0)
  const [bad] = await router.invoke('delegation.start', { ...startParams, mode: 'shared', workers: [{ targetId: 'worker', agent: 'codex', cwd: '/untrusted/app' }] })
  expect(bad).toMatchObject({ status: 'failed', error: 'forbidden' })
  const [ok] = await router.invoke('delegation.start', { ...startParams, mode: 'shared', workers: [{ targetId: 'worker', agent: 'codex', cwd: '/mirror/other' }] })
  await backend.idle()
  expect(ok).toMatchObject({ status: 'starting', cwd: '/mirror/other' })
})

it('用户追问不需要主控路由，也不受 coordinators 约束', async () => {
  const { router, backend, tasks, methods } = await setup()
  const [task] = await router.invoke('delegation.start', startParams)
  await backend.idle()
  await expect(router.invoke('delegation.send', { id: task!.id, prompt: '继续' })).rejects.toMatchObject({ code: 'busy' })
  tasks.set(task!.id, { ...tasks.get(task!.id)!, status: 'completed', updatedAt: 50 })
  await backend.update('worker', tasks.get(task!.id))
  expect(await router.invoke('delegation.send', { id: task!.id, prompt: '继续' })).toMatchObject({ id: task!.id, turns: 2, status: 'running' })
  expect(methods(DELEGATION.send)[0]!.params).toMatchObject({ id: task!.id, prompt: '继续' })
  await expect(router.invoke('delegation.send', { id: task!.id, prompt: ' ' })).rejects.toMatchObject({ code: 'invalid_params' })
  await expect(router.invoke('delegation.send', { id: 'missing', prompt: 'x' })).rejects.toMatchObject({ code: 'not_found' })
})

async function finished(ctx: Awaited<ReturnType<typeof setup>>) {
  const [task] = await ctx.router.invoke('delegation.start', startParams)
  await ctx.backend.idle()
  const done = { ...ctx.tasks.get(task!.id)!, status: 'completed' as const, updatedAt: 99, changes: 1 }
  ctx.tasks.set(task!.id, done)
  await ctx.backend.update('worker', done)
  return task!
}

it('review：只用于已结束且保留工作区的任务，按文件拆分，base64 与超限分别处理', async () => {
  const ctx = await setup()
  const [running] = await ctx.router.invoke('delegation.start', startParams)
  await ctx.backend.idle()
  await expect(ctx.router.invoke('delegation.review', { id: running!.id })).rejects.toMatchObject({ code: 'busy' })
  const task = await finished(ctx)
  expect(await ctx.router.invoke('delegation.review', { id: task.id })).toEqual({
    base: HEAD, head: 'c'.repeat(40),
    files: [{ path: 'a.txt', status: 'modified', binary: false, additions: 1, deletions: 1, diff: expect.stringContaining('+b') }],
  })
  const raw = Buffer.concat([Buffer.from('diff --git a/x.txt b/x.txt\n--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-a\n+'), Buffer.from([0xd6, 0xd0]), Buffer.from('\n')])
  ctx.behavior.patch = { ...ctx.behavior.patch, patch: raw.toString('base64'), encoding: 'base64' }
  expect((await ctx.router.invoke('delegation.review', { id: task.id })).files).toMatchObject([{ path: 'x.txt', binary: true }])
  ctx.behavior.patch = { ...ctx.behavior.patch, patch: '', truncated: true }
  expect(await ctx.router.invoke('delegation.review', { id: task.id })).toEqual({ base: HEAD, head: 'c'.repeat(40), files: [], truncated: true })
  ctx.connected.delete('worker')
  await expect(ctx.router.invoke('delegation.review', { id: task.id })).rejects.toMatchObject({ code: 'not_connected' })
  ctx.connected.add('worker')
  const [shared] = await ctx.router.invoke('delegation.start', { ...startParams, mode: 'shared' })
  await ctx.backend.idle()
  await ctx.backend.update('worker', { ...ctx.tasks.get(shared!.id)!, status: 'completed', updatedAt: 120 })
  await expect(ctx.router.invoke('delegation.review', { id: shared!.id })).rejects.toMatchObject({ code: 'no_worktree' })
})

it('apply branch：在发起方用 git.worktree.create 建独立工作区再应用补丁，记录 applied', async () => {
  const ctx = await setup()
  const task = await finished(ctx)
  const result = await ctx.router.invoke('delegation.apply', { id: task.id, mode: 'branch' })
  expect(result).toEqual({ mode: 'branch', files: 1, conflicts: [], worktree: {
    id: task.id, cwd: `/state/worktrees/${task.id}`, root: '/src/app', branch: `qn/${task.id}`,
  } })
  expect(ctx.methods('git.worktree.create')[0]).toMatchObject({ target: 'local', params: { cwd: '/src/app', id: task.id, base: HEAD } })
  expect(ctx.methods(DELEGATION.applyPatch)[0]).toMatchObject({ target: 'local', params: { path: `/state/worktrees/${task.id}`, patch: expect.stringContaining('+b') } })
  expect((await ctx.router.invoke('delegation.list', undefined)).find(({ id }) => id === task.id)!.applied)
    .toEqual({ mode: 'branch', at: expect.any(Number), branch: `qn/${task.id}`, path: `/state/worktrees/${task.id}` })
  expect(ctx.emit).toHaveBeenLastCalledWith('delegation.changed', { task: expect.objectContaining({ applied: expect.objectContaining({ mode: 'branch' }) }) })
})

it('apply branch：发起方没有基线时 base_missing，且不创建工作区', async () => {
  const ctx = await setup()
  const task = await finished(ctx)
  ctx.has.local.delete(HEAD)
  await expect(ctx.router.invoke('delegation.apply', { id: task.id, mode: 'branch' })).rejects.toMatchObject({ code: 'base_missing' })
  expect(ctx.methods('git.worktree.create')).toHaveLength(0)
  expect(ctx.methods(DELEGATION.applyPatch)).toHaveLength(0)
})

it('apply current：直接在发起方项目目录应用，冲突原样返回；base64 补丁带编码标记', async () => {
  const ctx = await setup()
  const task = await finished(ctx)
  ctx.behavior.applyResult = { files: 2, conflicts: ['a.txt'] }
  expect(await ctx.router.invoke('delegation.apply', { id: task.id, mode: 'current' })).toEqual({ mode: 'current', files: 2, conflicts: ['a.txt'] })
  expect(ctx.methods(DELEGATION.applyPatch)[0]).toMatchObject({ params: { path: '/src/app' } })
  expect(ctx.methods('git.worktree.create')).toHaveLength(0)
  ctx.behavior.patch = { ...ctx.behavior.patch, patch: Buffer.from('raw').toString('base64'), encoding: 'base64' }
  await ctx.router.invoke('delegation.apply', { id: task.id, mode: 'current' })
  expect(ctx.methods(DELEGATION.applyPatch)[1]!.params).toMatchObject({ encoding: 'base64' })
  expect((await ctx.router.invoke('delegation.list', undefined))[0]!.applied).toMatchObject({ mode: 'current', path: '/src/app' })
})

it('apply 的拒绝情形：参数、无改动、补丁过大、发起方离线、发起目录不再登记', async () => {
  const ctx = await setup()
  const task = await finished(ctx)
  await expect(ctx.router.invoke('delegation.apply', { id: task.id, mode: 'merge' as never })).rejects.toMatchObject({ code: 'invalid_params' })
  ctx.behavior.patch = { ...ctx.behavior.patch, patch: '' }
  await expect(ctx.router.invoke('delegation.apply', { id: task.id, mode: 'current' })).rejects.toMatchObject({ code: 'no_changes' })
  ctx.behavior.patch = { ...ctx.behavior.patch, truncated: true }
  await expect(ctx.router.invoke('delegation.apply', { id: task.id, mode: 'current' })).rejects.toMatchObject({ code: 'too_large' })
  ctx.behavior.patch = { patch: 'x', base: HEAD, head: HEAD, files: 1 }
  ctx.connected.delete('local')
  await expect(ctx.router.invoke('delegation.apply', { id: task.id, mode: 'current' })).rejects.toMatchObject({ code: 'not_connected' })
  ctx.connected.add('local')
  await writeProjects(ctx.dir, [{ id: 'other', name: 'Other', targetId: 'local', path: '/other', trusted: true, lastOpenedAt: 1 }])
  await expect(ctx.router.invoke('delegation.apply', { id: task.id, mode: 'current' })).rejects.toMatchObject({ code: 'forbidden' })
  expect(ctx.methods(DELEGATION.applyPatch)).toHaveLength(0)
})

it('同一目标上应用到新分支时用派生的工作区 id，不与任务自己的执行工作区冲突', async () => {
  const ctx = await setup()
  const [task] = await ctx.router.invoke('delegation.start', { ...startParams, workers: [{ targetId: 'local', agent: 'codex' }] })
  await ctx.backend.idle()
  await ctx.backend.update('local', { ...ctx.tasks.get(task!.id)!, status: 'completed', updatedAt: 99 })
  const derived = applyWorktreeId(task!, 'local', 'local')
  expect(derived).not.toBe(task!.id)
  expect(derived).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  expect(applyWorktreeId(task!, 'local', 'local')).toBe(derived)
  expect(applyWorktreeId(task!, 'local', 'worker')).toBe(task!.id)
  const result = await ctx.router.invoke('delegation.apply', { id: task!.id, mode: 'branch' })
  expect(result.worktree).toMatchObject({ id: derived, branch: `qn/${derived}` })
})

it('stage、activity 与待审批项随执行方更新同步，清除时不残留', async () => {
  const ctx = await setup()
  const [task] = await ctx.router.invoke('delegation.start', startParams)
  await ctx.backend.idle()
  const base = ctx.tasks.get(task!.id)!
  ctx.emit.mockClear()
  await ctx.backend.update('worker', { ...base, updatedAt: 10, activity: '$ make' })
  expect(ctx.emit).toHaveBeenCalledWith('delegation.changed', { task: expect.objectContaining({ activity: '$ make' }) })
  await ctx.backend.update('worker', { ...base, updatedAt: 11, status: 'waiting', activity: '$ rm', pendingApproval: { requestId: 'r1', kind: 'command', summary: '$ rm' } })
  expect((await ctx.router.invoke('delegation.list', undefined))[0]).toMatchObject({ status: 'waiting', pendingApproval: { requestId: 'r1' } })
  await ctx.backend.update('worker', { ...base, updatedAt: 12 })
  const latest = (await ctx.router.invoke('delegation.list', undefined))[0]!
  expect(latest.activity).toBeUndefined()
  expect(latest.pendingApproval).toBeUndefined()
  expect(latest.stage).toBeUndefined()
})

it('Claude 执行终端退出时，桌面合并并推送清除后的任务', async () => {
  const ctx = await setup()
  const [task] = await ctx.router.invoke('delegation.start', {
    ...startParams, mode: 'shared', workers: [{ targetId: 'worker', agent: 'claude' }],
  })
  await ctx.backend.idle()
  const base = ctx.tasks.get(task!.id)!
  await ctx.backend.update('worker', { ...base, status: 'completed', updatedAt: 10, termId: 't-123' })
  expect((await ctx.router.invoke('delegation.list'))[0]?.termId).toBe('t-123')

  ctx.emit.mockClear()
  await ctx.backend.update('worker', { ...base, status: 'completed', updatedAt: 11 })
  expect(ctx.emit).toHaveBeenCalledWith('delegation.changed', {
    task: expect.objectContaining({ id: task!.id, status: 'completed', updatedAt: 11, termId: undefined }),
  })
  expect((await ctx.router.invoke('delegation.list'))[0]).not.toHaveProperty('termId')
})

async function waiting(ctx: Awaited<ReturnType<typeof setup>>) {
  const started = await ctx.call({ operation: 'start', target: 'worker', agent: 'codex', cwd: '/mirror/app', prompt: '检查' })
  const task = started.data as DelegatedTask
  const state = { ...ctx.tasks.get(task.id)!, status: 'waiting' as const, updatedAt: 40, pendingApproval: { requestId: 'r1', kind: 'command' as const, summary: '$ make test' } }
  ctx.tasks.set(task.id, state)
  await ctx.backend.update('worker', state)
  return { task }
}

it('设置 coordinatorApprovals 默认关闭，可保存并随设置读回', async () => {
  const { router } = await setup()
  expect((await router.invoke('delegation.getSettings', undefined)).coordinatorApprovals).toBeUndefined()
  expect(await router.invoke('delegation.saveSettings', { ...settings, coordinatorApprovals: true })).toMatchObject({ coordinatorApprovals: true })
  expect(await router.invoke('delegation.getSettings', undefined)).toMatchObject({ coordinatorApprovals: true })
  await expect(router.invoke('delegation.saveSettings', { ...settings, coordinatorApprovals: 'yes' as never })).rejects.toMatchObject({ code: 'invalid_params' })
  expect((await router.invoke('delegation.saveSettings', { ...settings, coordinatorApprovals: false })).coordinatorApprovals).toBeUndefined()
})

it('主控代批：设置关闭时拒绝且 read 不暴露待审批项；开启后只放行单次决定并累计次数', async () => {
  const ctx = await setup({ coordinators: ['local'] })
  const { task } = await waiting(ctx)
  const approve = { operation: 'approve', id: task.id, requestId: 'r1', decision: 'accept' }
  expect(await ctx.call(approve)).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  expect(ctx.methods(DELEGATION.approve)).toHaveLength(0)
  const hidden = (await ctx.call({ operation: 'read', id: task.id })).data
  expect(hidden.status).toBe('waiting')
  expect(hidden.pendingApproval).toBeUndefined()
  expect((await ctx.call({ operation: 'list' })).data[0].pendingApproval).toBeUndefined()
  // 本地记录和界面仍有待审批项，供托盘显示。
  expect((await ctx.router.invoke('delegation.list', undefined))[0]!.pendingApproval).toMatchObject({ requestId: 'r1' })

  await ctx.router.invoke('delegation.saveSettings', { ...settings, coordinators: ['local'], coordinatorApprovals: true })
  expect((await ctx.call({ operation: 'read', id: task.id })).data.pendingApproval).toMatchObject({ requestId: 'r1', kind: 'command', summary: '$ make test' })
  expect(await ctx.call({ ...approve, requestId: 'wrong' })).toMatchObject({ ok: false, error: { code: 'already_resolved' } })
  expect(ctx.methods(DELEGATION.approve)).toHaveLength(0)
  expect(await ctx.call(approve)).toMatchObject({ ok: true, data: { status: 'running', coordinatorApproved: 1 } })
  expect(ctx.methods(DELEGATION.approve)[0]).toMatchObject({ target: 'worker', params: { id: task.id, requestId: 'r1', decision: 'accept' } })
  // 再次等待并拒绝，次数累计。
  const again = { ...ctx.tasks.get(task.id)!, status: 'waiting' as const, updatedAt: 60, pendingApproval: { requestId: 7, kind: 'patch' as const, summary: 'a.ts' } }
  ctx.tasks.set(task.id, again)
  await ctx.backend.update('worker', again)
  expect(await ctx.call({ ...approve, requestId: '7', decision: 'decline' })).toMatchObject({ ok: true, data: { coordinatorApproved: 2 } })
  // 数字类型的请求 id 原样转发给执行方。
  expect(ctx.methods(DELEGATION.approve)[1]!.params).toMatchObject({ requestId: 7, decision: 'decline' })
  expect((await ctx.router.invoke('delegation.list', undefined))[0]).toMatchObject({ coordinatorApproved: 2 })
})

it('主控代批的范围限制：只限同一发起目标、Agent 发起且有主控对话的任务，用户先答复时透传 already_resolved', async () => {
  const ctx = await setup({ coordinators: ['local', 'other'], coordinatorApprovals: true })
  const { task } = await waiting(ctx)
  const approve = { operation: 'approve', id: task.id, requestId: 'r1', decision: 'accept' }
  expect(await ctx.call(approve, other)).toMatchObject({ ok: false, error: { code: 'not_found' } })
  ctx.behavior.approveError = new RouterError('already_resolved', 'answered by user')
  expect(await ctx.call(approve)).toMatchObject({ ok: false, error: { code: 'already_resolved' } })
  expect((await ctx.router.invoke('delegation.list', undefined))[0]!.coordinatorApproved).toBeUndefined()
  ctx.behavior.approveError = undefined
  ctx.connected.delete('worker')
  expect(await ctx.call(approve)).toMatchObject({ ok: false, error: { code: 'not_connected' } })
  ctx.connected.add('worker')

  // 界面派发的任务（initiator=user）不能代批，也不向主控暴露待审批项。
  const [mine] = await ctx.router.invoke('delegation.start', { ...startParams, mode: 'shared' })
  await ctx.backend.idle()
  const state = { ...ctx.tasks.get(mine!.id)!, status: 'waiting' as const, updatedAt: 80, pendingApproval: { requestId: 'r9', kind: 'command' as const, summary: 'x' } }
  ctx.tasks.set(mine!.id, state)
  await ctx.backend.update('worker', state)
  expect(await ctx.call({ ...approve, id: mine!.id, requestId: 'r9' })).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  const listed: DelegatedTask[] = await ctx.router.invoke('delegation.list', undefined)
  expect(listed.find(({ id }) => id === mine!.id)!.pendingApproval).toMatchObject({ requestId: 'r9' })
})

it('说明块只在主控代批开启时附带 approve 用法', async () => {
  const { backend, router } = await setup({ coordinators: ['local'] })
  const msg = { method: 'turn/start', params: { threadId: 'thread', input: [{ type: 'text', text: 'go' }] } }
  const tool = { argv: ['/bin/node', '/state/qn-server.cjs', 'agents', '--state-dir', '/state', '--route', 'route'] }
  const text = (value: unknown) => ((value as typeof msg).params.input[1]?.text ?? '')
  expect(await backend.coordinatorApprovals()).toBe(false)
  expect(text(withAgentToolContext(msg, tool, false))).not.toContain('approve TASK_ID')
  await router.invoke('delegation.saveSettings', { ...settings, coordinators: ['local'], coordinatorApprovals: true })
  expect(await backend.coordinatorApprovals()).toBe(true)
  const guide = text(withAgentToolContext(msg, tool, true))
  expect(guide).toContain('approve TASK_ID --request REQUEST_ID --decision accept|decline')
  expect(guide).toContain('Questions stay with the user')
  await router.invoke('delegation.saveSettings', { ...settings, enabled: false, coordinatorApprovals: true })
  expect(await backend.coordinatorApprovals()).toBe(false)
})

it('delegation.decide：用户在卡片上答复终端执行方的审批，按执行方最新状态核对后转调 delegation.approve', async () => {
  const ctx = await setup()
  const [mine] = await ctx.router.invoke('delegation.start', { ...startParams, mode: 'shared', workers: [{ targetId: 'worker', agent: 'claude' }] })
  await ctx.backend.idle()
  const state = { ...ctx.tasks.get(mine!.id)!, status: 'waiting' as const, termId: 'qn-term-1', updatedAt: 90,
    pendingApproval: { requestId: 7, kind: 'command' as const, summary: '$ rm -rf build' } }
  ctx.tasks.set(mine!.id, state)
  await ctx.backend.update('worker', state)
  // 终端 id 随任务落到桌面记录，界面据此打开执行方终端。
  expect((await ctx.router.invoke('delegation.list', undefined))[0]).toMatchObject({ termId: 'qn-term-1', pendingApproval: { requestId: 7 } })

  const decide = { targetId: 'worker', id: mine!.id, requestId: '7', decision: 'decline' }
  await expect(ctx.router.invoke('delegation.decide', { ...decide, decision: 'maybe' })).rejects.toMatchObject({ code: 'invalid_params' })
  await expect(ctx.router.invoke('delegation.decide', { ...decide, targetId: 'other' })).rejects.toMatchObject({ code: 'not_found' })
  await expect(ctx.router.invoke('delegation.decide', { ...decide, requestId: '8' })).rejects.toMatchObject({ code: 'already_resolved' })
  expect(ctx.methods(DELEGATION.approve)).toHaveLength(0)
  ctx.connected.delete('worker')
  await expect(ctx.router.invoke('delegation.decide', decide)).rejects.toMatchObject({ code: 'not_connected' })
  ctx.connected.add('worker')

  await ctx.router.invoke('delegation.decide', decide)
  // 数字请求 id 原样转发；界面派发的任务不需要开启主控代批。
  expect(ctx.methods(DELEGATION.approve)).toEqual([{ target: 'worker', method: DELEGATION.approve, params: { id: mine!.id, requestId: 7, decision: 'decline' } }])
  const [after] = await ctx.router.invoke('delegation.list', undefined)
  expect(after).toMatchObject({ status: 'running' })
  expect(after!.pendingApproval).toBeUndefined()
  expect(after!.coordinatorApproved).toBeUndefined()
})
