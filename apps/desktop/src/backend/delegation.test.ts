import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { DELEGATION, PROJECT_BRIDGE, type DelegationTask } from '@qn/protocol'
import { LOCAL_TARGET, type DelegatedTask, type DelegationSettings, type SshTarget, type Target } from '../shared/backendApi'
import { delegationAttentionKey } from '../shared/delegationAttention'
import { DesktopDelegation, terminalAgentToolGuide, withAgentToolContext } from './delegation'
import { writeProjects } from './projectStore'
import { BackendRouter, RouterError } from './router'
import { defaultAppSettings } from './settings/appSettings'
import { writeAppSettings } from './settings/settingsStore'
import { writeTargets } from './targetStore'
import type { TargetLink } from './types'

const ssh = (id: string, name = id): SshTarget => ({ id, kind: 'ssh', name, host: id + '.test', port: 22, username: 'dev', auth: { kind: 'agent' } })
const workerTarget = ssh('worker', 'Worker')
const other = ssh('other')
const settings: DelegationSettings = {
  enabled: true, coordinators: ['local', 'other'], workers: [{ targetId: 'worker', agents: ['codex'], access: { codex: 'default' } }], maxRunning: 1,
}
const start = { operation: 'start', target: 'Worker', agent: 'codex', cwd: '/projects/app/src', prompt: '检查改动' }
const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'qn-desktop-delegation-'))
  dirs.push(dir)
  const connected = new Set(['worker'])
  const tasks = new Map<string, DelegationTask>()
  let next = 0 // 执行机的时钟可以落后于电脑。
  const remote = {
    ready: (id: string) => connected.has(id),
    request: vi.fn(async (_id: string, method: string, params?: unknown): Promise<unknown> => {
      const input = params as { id: string; cwd: string; path: string; agent: DelegationTask['agent']; worktree?: { base?: string } }
      if (method === PROJECT_BRIDGE.directory) return {
        path: input.path.endsWith('/escape') ? '/outside' : input.path, windows: false, git: input.path.startsWith('/projects/'),
      }
      if (method === DELEGATION.list) return [...tasks.values()]
      if (method === DELEGATION.repo) return { root: input.path, prefix: '', head: 'a'.repeat(40), branch: 'main', remotes: [], remoteHeads: [], has: [] }
      if (method === DELEGATION.applyAtWorker) return { files: 1, conflicts: [] }
      if (method === DELEGATION.run) {
        const worktree = input.worktree && { path: `/state/worktrees/${input.id}`, branch: `qn/${input.id}`, base: 'a'.repeat(40) }
        const task: DelegationTask = { id: input.id, agent: input.agent, cwd: worktree ? `${worktree.path}/src` : input.cwd,
          worktree, threadId: 'worker-thread',
          status: 'running', turns: 1, createdAt: ++next, updatedAt: next }
        tasks.set(input.id, task)
      }
      const task = tasks.get(input.id)!
      if (method === DELEGATION.diff || method === DELEGATION.cleanup) {
        if (task.status === 'running') throw new RouterError('busy', 'busy')
        if (method === DELEGATION.diff) return { patch: 'patch', base: task.worktree?.base, head: 'b'.repeat(40), files: 2 }
        const updated = { ...task, updatedAt: task.updatedAt + 1, worktree: { ...task.worktree!, path: '' } }
        tasks.set(input.id, updated)
        return updated
      }
      if (method === DELEGATION.send || method === DELEGATION.stop) {
        const updated = { ...task, updatedAt: Math.max(++next, task.updatedAt + 1),
          status: method === DELEGATION.send ? 'running' as const : 'interrupted' as const,
          turns: task.turns + (method === DELEGATION.send ? 1 : 0) }
        tasks.set(input.id, updated)
      }
      return tasks.get(input.id)
    }),
  }
  const router = new BackendRouter()
  const emit = vi.fn()
  router.onEmit(emit)
  const backend = new DesktopDelegation(dir, remote, router)
  backend.register()
  const call = async (action: Record<string, unknown>, origin: Target = LOCAL_TARGET, online = true, sender: Record<string, unknown> = {}, receiver = backend) => {
    const reply = vi.fn<(name: string, value: unknown) => Promise<unknown>>().mockResolvedValue({})
    const link = { request: reply } as unknown as TargetLink
    await receiver.receive(origin, link, { id: 'bridge-id', kind: 'delegation', action, agent: 'claude', thread: 'main-thread', ...sender },
      vi.fn().mockReturnValueOnce(online).mockReturnValue(true))
    const result = reply.mock.lastCall?.[1] as { ok: boolean; data?: unknown; error?: { code: string } }
    return result
  }
  const save = (patch: Partial<DelegationSettings> = {}) => router.invoke('delegation.saveSettings', { ...settings, ...patch })
  await writeTargets(dir, [workerTarget, other])
  await writeProjects(dir, [
    { id: 'p', name: 'App', targetId: 'worker', path: '/projects/app', trusted: true, lastOpenedAt: 1 },
    { id: 'untrusted', name: 'Private', targetId: 'worker', path: '/private', trusted: false, lastOpenedAt: 2 },
  ])
  return { router, emit, backend, call, save, dir, remote, tasks, connected }
}

it('跨机发起成功但回执丢失，桌面重启后按原操作 ID 查询和重发只保留一个执行会话', async () => {
  const { call, save, dir, remote, tasks, connected } = await setup()
  await save()
  const tracked = { ...start, operation: 'startTracked', operationId: 'acceptance-1', expectPatch: true, worktree: { delivery: 'worker' } }
  const lookup = { operation: 'receipt', operationId: tracked.operationId }
  const request = remote.request.getMockImplementation()!
  remote.request.mockImplementation(async (...args) => {
    const result = await request(...args)
    if (args[1] === DELEGATION.run) throw new RouterError('closed', '回执丢失')
    return result
  })
  const first = await call(tracked)
  expect(first).toMatchObject({ ok: true, data: { status: 'starting', receipt: { operationId: tracked.operationId, delivery: 'unconfirmed' } } })
  const id = (first.data as DelegatedTask).id
  expect(tasks.size).toBe(1)
  const restarted = new DesktopDelegation(dir, remote, new BackendRouter())
  connected.clear()
  expect(await call(lookup, LOCAL_TARGET, true, {}, restarted)).toMatchObject({ ok: true, data: { id, stale: true, receipt: { delivery: 'unconfirmed' } } })
  connected.add('worker')
  const sender = { thread: 'main-thread' }
  const [receipt, replay] = await Promise.all([
    call(lookup, LOCAL_TARGET, true, sender, restarted), call(tracked, LOCAL_TARGET, true, sender, restarted),
  ])
  for (const reply of [receipt, replay]) expect(reply).toMatchObject({ ok: true, data: { id, status: 'running',
    worktree: { path: `/state/worktrees/${id}` }, receipt: { delivery: 'confirmed' } } })
  expect(await call({ ...tracked, prompt: '另一项工作' }, LOCAL_TARGET, true, sender, restarted))
    .toMatchObject({ ok: false, error: { code: 'operation_conflict' } })
  expect(await call(lookup, LOCAL_TARGET, true, { thread: 'another-thread' }, restarted))
    .toMatchObject({ ok: false, error: { code: 'not_found' } })
  expect(remote.request.mock.calls.filter(([, method]) => method === DELEGATION.run)).toHaveLength(1)
})

it('同一主控并发提交相同操作只启动一次，并保留执行机的交付报告', async () => {
  const { call, save, remote, tasks } = await setup()
  await save()
  const tracked = { ...start, operation: 'startTracked', operationId: 'parallel-1', expectPatch: true, worktree: {} }
  const [first, second] = await Promise.all([call(tracked), call(tracked)])
  const id = (first.data as DelegatedTask).id
  expect(second).toMatchObject({ ok: true, data: { id } })
  expect(remote.request.mock.calls.filter(([, method]) => method === DELEGATION.run)).toHaveLength(1)
  const task = tasks.get(id)!
  const completion = { verification: 'failed', patch: { status: 'missing' } } as const
  tasks.set(id, { ...task, status: 'completed', completion, changes: 0, updatedAt: task.updatedAt + 1 })
  expect(await call({ operation: 'receipt', operationId: tracked.operationId })).toMatchObject({
    ok: true, data: { id, status: 'completed', expectPatch: true, completion, receipt: { delivery: 'confirmed' } },
  })
})

it('任务历史淘汰后，同一个操作 ID 仍不能重新派发', async () => {
  const { call, save, dir, remote } = await setup()
  await save()
  const tracked = { ...start, operation: 'startTracked', operationId: 'old-operation' }
  const result = await call(tracked)
  await call({ operation: 'stop', id: (result.data as DelegatedTask).id })
  const file = join(dir, 'delegation.json')
  const saved = JSON.parse(await readFile(file, 'utf8'))
  const original = saved.tasks[0]
  saved.tasks.push(...Array.from({ length: 199 }, (_, i) => ({ task: {
    ...original.task, id: `recent-${i}`, createdAt: original.task.createdAt + i + 1,
  }, confirmed: true })))
  await writeFile(file, JSON.stringify(saved))
  expect(await call({ ...tracked, operationId: 'new-operation' })).toMatchObject({ ok: true })
  const restarted = new DesktopDelegation(dir, remote, new BackendRouter())
  for (const action of [tracked, { operation: 'receipt', operationId: tracked.operationId }]) {
    expect(await call(action, LOCAL_TARGET, true, {}, restarted)).toMatchObject({ ok: false, error: { code: 'receipt_expired' } })
  }
  expect(remote.request.mock.calls.filter(([, method]) => method === DELEGATION.run)).toHaveLength(2)
})

it('逐项校验授权、执行目标、Agent、目录与并发', async () => {
  const { router, call, save, dir, remote, connected } = await setup()
  expect(await router.invoke('delegation.getSettings', undefined)).toEqual({ enabled: false, coordinators: [], workers: [], maxRunning: 4 })
  await expect(save({ maxRunning: 9 })).rejects.toMatchObject({ code: 'invalid_params' })
  expect(await call(start)).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  await save({ coordinators: ['other'] })
  expect(await call(start)).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  await save()
  await writeTargets(dir, [workerTarget, other, ssh('duplicate', 'Worker')])
  expect(await call(start)).toMatchObject({ ok: false, error: { code: 'ambiguous_target' } })
  expect(await call({ ...start, target: 'other' })).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  connected.clear()
  expect(await call({ ...start, target: 'worker' })).toMatchObject({ ok: false, error: { code: 'not_connected' } })
  connected.add('worker')
  expect(await call({ ...start, target: 'worker', agent: 'pi' })).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  for (const cwd of ['/private', '/projects/app-sibling', '/projects/app/../other', '/projects/app/escape']) {
    expect(await call({ ...start, target: 'worker', cwd })).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  }
  const prefs = defaultAppSettings()
  await writeAppSettings(dir, { ...prefs, agents: { worker: { codex: { enabled: false } } } })
  expect(await call({ ...start, target: 'worker' })).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  expect(remote.request.mock.calls.filter(([, method]) => method === DELEGATION.run)).toHaveLength(0)
  await writeAppSettings(dir, { ...prefs, agents: { worker: { codex: { enabled: true, path: '/bin/codex', configDir: '/profiles/codex' } } } })
  // Agent 给出的短任务名用作执行方会话名并随任务记录返回，不必从说明正文里推。
  expect(await call({ ...start, target: 'worker', access: 'fullAccess', title: '检查改动摘要' })).toMatchObject({ ok: true, data: { title: '检查改动摘要' } })
  expect(remote.request).toHaveBeenCalledWith('worker', DELEGATION.run, {
    id: expect.any(String), cwd: start.cwd, agent: 'codex', prompt: expect.stringMatching(/^\[QingCode delegated task\][\s\S]*\nTask:\n/),
    title: '派发：检查改动摘要', access: 'default', runtime: { codexPath: '/bin/codex', codexHome: '/profiles/codex' }, model: null, effort: null,
  }, expect.any(Number), expect.any(Function))
  const sent = remote.request.mock.calls.find(([, method]) => method === DELEGATION.run)![2] as { prompt: string }
  expect(sent.prompt.endsWith(`Task:\n${start.prompt}`)).toBe(true)
  expect(await call({ ...start, target: 'worker' })).toMatchObject({ ok: false, error: { code: 'busy' } })
})

it('在执行机完成：用执行方基线，保存应用状态，补丁不回写发起方', async () => {
  const { call, save, remote, router, tasks } = await setup()
  await save()
  const result = await call({ ...start, worktree: { delivery: 'worker' } })
  expect(result).toMatchObject({ ok: true, data: { workerBranch: 'main' } })
  const { id } = result.data as DelegatedTask
  expect(remote.request).toHaveBeenCalledWith('worker', DELEGATION.run, expect.objectContaining({ worktree: { base: 'a'.repeat(40) } }), expect.any(Number), expect.any(Function))
  const task = tasks.get(id)!
  tasks.set(id, { ...task, status: 'completed', updatedAt: task.updatedAt + 1, changes: 1 })
  expect(await call({ operation: 'read', id })).toMatchObject({ ok: true })
  const { revision } = await router.invoke('delegation.review', { id }) as { revision: string }
  expect(revision).toMatch(/^[a-f0-9]{64}$/)
  await expect(router.invoke('delegation.apply', { id, mode: 'current' })).rejects.toMatchObject({ code: 'forbidden' })
  expect(await router.invoke('delegation.apply', { id, mode: 'worker', revision })).toEqual({ mode: 'worker', files: 1, conflicts: [] })
  expect(remote.request).toHaveBeenCalledWith('worker', DELEGATION.applyAtWorker, { id, path: start.cwd, branch: 'main', revision }, expect.any(Number))
  await expect(router.invoke('delegation.apply', { id, mode: 'worker', revision })).rejects.toMatchObject({ code: 'already_applied' })
  expect(remote.request.mock.calls.some(([, method]) => [DELEGATION.bundle, DELEGATION.importBundle, DELEGATION.applyPatch].some((entry) => entry === method))).toBe(false)
})

it('主控派发：用户在对话框确认的档位按次取用，否则按设置，未设置时「替我批准」', async () => {
  const { router, call, save, remote, dir } = await setup()
  const prefs = defaultAppSettings()
  await writeAppSettings(dir, { ...prefs, agents: { worker: { codex: { enabled: true } } } })
  await save({ workers: [{ targetId: 'worker', agents: ['codex'] }], maxRunning: 4 })
  const runAccess = () => (remote.request.mock.calls.filter(([, method]) => method === DELEGATION.run).at(-1)![2] as { access?: string }).access
  await expect(router.invoke('delegation.grantAccess', { originTargetId: 'local', originThreadId: 'main-thread', workers: [{ targetId: 'worker', agent: 'codex', access: 'fullAccess' }] }))
    .rejects.toMatchObject({ code: 'forbidden' })
  await expect(router.invoke('delegation.grantAccess', { originTargetId: 'local', originThreadId: 'main-thread', workers: [{ targetId: 'worker', agent: 'codex', access: 'plan' }] }))
    .rejects.toMatchObject({ code: 'invalid_params' })
  // 档位要绑定发起会话：对话和终端二选一。
  await expect(router.invoke('delegation.grantAccess', { originTargetId: 'local', workers: [{ targetId: 'worker', agent: 'codex', access: 'auto' }] }))
    .rejects.toMatchObject({ code: 'invalid_params' })
  const grant = {
    originTargetId: 'local', originThreadId: 'main-thread', workers: [{ targetId: 'worker', agent: 'codex', access: 'fullAccess' }], fullAccessAcknowledged: true,
  }
  await router.invoke('delegation.grantAccess', grant)
  // 别的发起方、同一连接上的其他对话或终端都拿不到这份确认。
  expect(await call({ ...start, target: 'worker' }, other)).toMatchObject({ ok: true })
  expect(runAccess()).toBe('auto')
  expect(await call({ ...start, target: 'worker' }, LOCAL_TARGET, true, { thread: 'another-thread' })).toMatchObject({ ok: true })
  expect(runAccess()).toBe('auto')
  // 并发已满时不消耗确认。
  await save({ workers: [{ targetId: 'worker', agents: ['codex'] }], maxRunning: 2 })
  expect(await call({ ...start, target: 'worker' })).toMatchObject({ ok: false, error: { code: 'busy' } })
  await save({ workers: [{ targetId: 'worker', agents: ['codex'] }], maxRunning: 8 })
  expect(await call({ ...start, target: 'worker' })).toMatchObject({ ok: true })
  expect(runAccess()).toBe('fullAccess')
  // 确认只用一次，之后回到缺省档位。
  expect(await call({ ...start, target: 'worker' })).toMatchObject({ ok: true })
  expect(runAccess()).toBe('auto')
  // 安排没送达时撤回，主控随后派发拿不到。
  await router.invoke('delegation.grantAccess', grant)
  await router.invoke('delegation.revokeAccess', grant)
  expect(await call({ ...start, target: 'worker' })).toMatchObject({ ok: true })
  expect(runAccess()).toBe('auto')
})

it('终端派发记录归属本次 CLI，任务回传不串到同目录的终端或普通对话', async () => {
  const { backend, router, call, save, dir, remote, tasks, emit } = await setup()
  const terminal = { id: 'term-1', scope: 'first-run', cwd: '/origin/app' }
  const sender = { terminal }
  await save()
  const task = (await call(start, LOCAL_TARGET, true, sender)).data as DelegatedTask
  expect(task).toMatchObject({
    originTerminalId: terminal.id, originThreadId: 'main-thread', originCwd: '/origin/app', status: 'running',
  })
  expect(task).not.toHaveProperty('terminalScope')
  const restarted = new DesktopDelegation(dir, remote, new BackendRouter())
  expect(await backend.terminalOwner(LOCAL_TARGET)).toMatch(/^[a-f0-9]{64}$/)
  expect(await restarted.terminalOwner(LOCAL_TARGET)).toBe(await backend.terminalOwner(LOCAL_TARGET))
  expect(await restarted.terminalOwner(other)).not.toBe(await backend.terminalOwner(LOCAL_TARGET))
  for (const otherSender of [{}, { terminal: { ...terminal, id: 'term-2' } },
    { terminal: { ...terminal, scope: 'reopened' } }, { terminal, thread: 'different-thread' }]) {
    expect(await call({ operation: 'list' }, LOCAL_TARGET, true, otherSender)).toMatchObject({ ok: true, data: [] })
    for (const operation of ['read', 'send', 'stop', 'diff']) {
      expect(await call({ operation, id: task.id, prompt: 'again' }, LOCAL_TARGET, true, otherSender))
        .toMatchObject({ ok: false, error: { code: 'not_found' } })
    }
  }
  const interrupted = { ...tasks.get(task.id)!, status: 'interrupted' as const, updatedAt: 10 }
  await backend.update('worker', interrupted)
  const resumed = { ...interrupted, status: 'running' as const, turns: 2, updatedAt: 11 }
  tasks.set(task.id, resumed)
  await backend.update('worker', resumed)
  expect(emit).toHaveBeenCalledWith('delegation.changed', {
    task: expect.objectContaining({ id: task.id, originTerminalId: terminal.id, turns: 2, status: 'running' }),
  })
  expect(await call({ operation: 'read', id: task.id }, LOCAL_TARGET, true, sender))
    .toMatchObject({ ok: true, data: { status: 'running', turns: 2 } })
  const completed = { ...resumed, status: 'completed' as const, updatedAt: 12, result: 'done' }
  tasks.set(task.id, completed)
  await backend.update('worker', completed)
  expect(await call({ operation: 'read', id: task.id }, LOCAL_TARGET, true, sender))
    .toMatchObject({ ok: true, data: { status: 'completed', result: 'done' } })
  await save({ enabled: false })
  expect(await restarted.terminalOwner(LOCAL_TARGET)).toBeUndefined()
  expect(await call({ operation: 'read', id: task.id }, LOCAL_TARGET, true, sender))
    .toMatchObject({ ok: false, error: { code: 'forbidden' } })
  expect(await router.invoke('delegation.list', undefined)).toMatchObject([{ id: task.id, result: 'done' }])
})

it('终端派发说明通过当前进程取身份，命令中无需会话 id 或授权值', () => {
  const text = terminalAgentToolGuide({
    argv: ['/path with spaces/node', '/opt/qn-server.cjs', 'agents', '--state-dir', '/state/qn', '--current-terminal'],
    shell: 'posix',
  }, false)
  expect(text).toContain("'/path with spaces/node' '/opt/qn-server.cjs' 'agents' '--state-dir' '/state/qn' '--current-terminal'")
  expect(text).not.toMatch(/--route|--thread|approve TASK_ID/)
})

it('仅同一发起目标能管理自己的任务，离线返回 stale，重连合并结果', async () => {
  const { backend, router, call, save, tasks, connected, emit } = await setup()
  await save()
  expect((await call({ operation: 'targets' })).data).toEqual([
    { id: 'worker', name: 'Worker', agents: ['codex'], projects: [{ name: 'App', path: '/projects/app', git: true }] },
  ])
  const task = (await call({ ...start, prompt: 'a'.repeat(2001) })).data as DelegatedTask
  expect(task).toMatchObject({ originTargetId: 'local', originThreadId: 'main-thread', originAgent: 'claude',
    workerTargetId: 'worker', status: 'running', prompt: 'a'.repeat(2001) })
  for (const operation of ['read', 'send', 'stop', 'diff']) {
    expect(await call({ operation, id: task.id, prompt: 'again' }, other)).toMatchObject({ ok: false, error: { code: 'not_found' } })
  }
  expect((await call({ operation: 'list' }, other)).data).toEqual([])
  connected.clear()
  expect((await call({ operation: 'read', id: task.id })).data).toMatchObject({ stale: true, status: 'running' })
  expect((await call({ operation: 'targets' })).data).toEqual([])
  const complete = { ...tasks.get(task.id)!, updatedAt: 10, status: 'completed' as const, result: 'done' }
  tasks.set(task.id, complete)
  await backend.update('other', complete)
  expect(await router.invoke('delegation.list', undefined)).toMatchObject([{ status: 'running' }])
  connected.add('worker')
  router.emit('target.state', { id: 'worker', state: 'ready' })
  await vi.waitFor(() => expect(emit).toHaveBeenCalledWith('delegation.changed', {
    task: expect.objectContaining({ id: task.id, status: 'completed', result: 'done' }),
  }))
  await backend.update('worker', task)
  expect(await router.invoke('delegation.list', undefined)).toMatchObject([{ status: 'completed' }])
  expect((await call({ operation: 'send', id: task.id, prompt: 'again' })).data).toMatchObject({ turns: 2, status: 'running' })
  await router.invoke('delegation.stop', { id: task.id })
  expect(await router.invoke('delegation.list', undefined)).toMatchObject([{ status: 'interrupted' }])
})

it('允许同目标同种 Agent 派发，标注本机与 Git 项目，追问重新核对源目录', async () => {
  const { backend, call, connected, dir, save, remote, tasks, router } = await setup()
  connected.add('local')
  await save({ workers: [{ targetId: 'local', agents: ['codex', 'claude', 'pi'] }] })
  const project = { id: 'p', name: 'App', targetId: 'local', path: '/projects/app', trusted: true, lastOpenedAt: 2 }
  const notes = { ...project, id: 'notes', name: 'Notes', path: '/notes', lastOpenedAt: 1 }
  await writeProjects(dir, [project, notes])
  expect((await call({ operation: 'targets' })).data).toEqual([{
    id: 'local', name: LOCAL_TARGET.name, self: true, agents: ['codex', 'claude', 'pi'],
    projects: [{ name: 'App', path: project.path, git: true }, { name: 'Notes', path: notes.path, git: false }],
  }])
  const worktree = { base: 'origin/test' }
  const action = { ...start, agent: 'claude', target: 'local', worktree }
  expect(await call({ ...action, cwd: '/notes' })).toMatchObject({ ok: false, error: { code: 'not_git_repo' } })
  expect(await call({ ...action, cwd: '/projects/app/escape' })).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  const task = (await call(action)).data as DelegatedTask
  expect(task).toMatchObject({ originTargetId: 'local', workerTargetId: 'local', originAgent: 'claude', agent: 'claude',
    cwd: `/state/worktrees/${task.id}/src`, worktree: { path: `/state/worktrees/${task.id}`, branch: `qn/${task.id}` } })
  expect(remote.request).toHaveBeenCalledWith('local', DELEGATION.run,
    expect.objectContaining({ cwd: start.cwd, worktree }), expect.any(Number), expect.any(Function))
  expect(await backend.enabled(LOCAL_TARGET, 'claude', 'main-thread')).toBe(true)
  expect(await backend.enabled(LOCAL_TARGET, 'claude', 'worker-thread')).toBe(false)
  await expect(router.invoke('delegation.cleanup', { id: task.id })).rejects.toMatchObject({ code: 'busy' })

  const completed = { ...tasks.get(task.id)!, status: 'completed' as const, updatedAt: 10, changes: 2 }
  tasks.set(task.id, completed)
  await backend.update('local', completed)
  expect(await call({ operation: 'diff', id: task.id }, other)).toMatchObject({ ok: false, error: { code: 'not_found' } })
  expect(await call({ operation: 'diff', id: task.id })).toMatchObject({ ok: true, data: { patch: 'patch', files: 2 } })

  await writeProjects(dir, [{ ...project, trusted: false }])
  const send = { operation: 'send', id: task.id, prompt: 'again' }
  expect(await call(send)).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  await writeProjects(dir, [project])
  expect(await call(send)).toMatchObject({ ok: true, data: { turns: 2 } })
  // 看板「关闭」只对已结束的任务生效，只改桌面记录。
  await expect(router.invoke('delegation.dismiss', { id: task.id, dismissed: true })).rejects.toMatchObject({ code: 'busy' })
  await router.invoke('delegation.stop', { id: task.id })
  expect(await router.invoke('delegation.cleanup', { id: task.id })).toBeUndefined()
  expect(await router.invoke('delegation.list', undefined)).toMatchObject([{ worktree: { path: '', branch: `qn/${task.id}` }, changes: 2 }])
  expect(await router.invoke('delegation.dismiss', { id: task.id, dismissed: true })).toMatchObject({ dismissed: expect.any(Number) })
  expect(await router.invoke('delegation.list', undefined)).toMatchObject([{ dismissed: expect.any(Number), changes: 2 }])
  expect(await router.invoke('delegation.dismiss', { id: task.id, dismissed: false })).not.toHaveProperty('dismissed')
})

it('只忽略当前提醒，保存后可恢复，新审批重新提醒', async () => {
  const { backend, call, save, router, emit, remote, tasks } = await setup()
  await save()
  const { id } = (await call(start)).data as DelegatedTask
  const waiting: DelegationTask = {
    ...tasks.get(id)!, status: 'waiting', updatedAt: 10,
    pendingApproval: { requestId: 1, kind: 'command', summary: 'pnpm test' },
  }
  await backend.update('worker', waiting)
  const [task] = await router.invoke('delegation.list', undefined) as DelegatedTask[]
  const ignore = { id, attention: delegationAttentionKey(task!)!, ignored: true }
  remote.request.mockClear()
  emit.mockClear()
  expect(await router.invoke('delegation.ignoreAttention', ignore))
    .toMatchObject({ status: 'waiting', pendingApproval: waiting.pendingApproval, attentionIgnored: true })
  expect(emit).toHaveBeenCalledWith('delegation.changed', { task: expect.objectContaining({ id, attentionIgnored: true }) })
  expect(remote.request).not.toHaveBeenCalled()

  await backend.update('worker', { ...waiting, updatedAt: 11 })
  expect(await router.invoke('delegation.list', undefined)).toMatchObject([{ updatedAt: 11, attentionIgnored: true }])
  expect(await router.invoke('delegation.ignoreAttention', { ...ignore, ignored: false })).not.toHaveProperty('attentionIgnored')
  await router.invoke('delegation.ignoreAttention', ignore)

  const nextApproval = { ...waiting.pendingApproval!, requestId: 2 }
  await backend.update('worker', { ...waiting, updatedAt: 12, pendingApproval: nextApproval })
  const updated = await router.invoke('delegation.ignoreAttention', ignore) as DelegatedTask
  expect(updated).toMatchObject({ status: 'waiting', pendingApproval: nextApproval })
  expect(updated).not.toHaveProperty('attentionIgnored')

  await router.invoke('delegation.ignoreAttention', { ...ignore, attention: delegationAttentionKey(updated)! })
  await backend.update('worker', { ...waiting, updatedAt: 13, turns: 2, pendingApproval: nextApproval })
  const [current] = await router.invoke('delegation.list', undefined) as DelegatedTask[]
  expect(current).toMatchObject({ turns: 2, pendingApproval: nextApproval })
  expect(current).not.toHaveProperty('attentionIgnored')
})

it('重复状态只同步时间戳，顺序保护仍生效', async () => {
  const { backend, call, save, router, emit, tasks } = await setup()
  await save()
  const { id, dispatchedAt } = (await call(start)).data as DelegatedTask
  const running = tasks.get(id)!
  expect(dispatchedAt).toBeGreaterThan(running.createdAt)
  expect(emit).toHaveBeenCalledWith('delegation.changed', {
    task: expect.objectContaining({ id, status: 'starting', createdAt: dispatchedAt, dispatchedAt }),
  })
  emit.mockClear()
  await backend.update('worker', running)
  await backend.update('worker', { ...running, updatedAt: 10 })
  await backend.update('worker', { ...running, status: 'waiting', updatedAt: 9 })
  expect(emit).not.toHaveBeenCalled()
  expect(await router.invoke('delegation.list', undefined)).toMatchObject([
    { status: 'running', dispatchedAt, createdAt: running.createdAt, updatedAt: 10 },
  ])
  const completed = { ...running, status: 'completed', result: 'done', changes: 1, updatedAt: 11 }
  await backend.update('worker', completed)
  await backend.update('worker', { ...completed, updatedAt: 12 })
  expect(emit).toHaveBeenCalledExactlyOnceWith('delegation.changed', { task: expect.objectContaining({ status: 'completed', changes: 1 }) })
})

it('对本机 Electron 和 Windows shell 生成带主控会话的命令前缀', () => {
  const msg = { method: 'turn/start', params: { threadId: "thread'id", input: [{ type: 'text', text: 'delegate it' }] } }
  const argv = ['C:\\Qing Code\\QingCode.exe', 'C:\\Qing Code\\qn-server.cjs', 'agents', '--state-dir', 'C:\\State Dir', '--route', 'route']
  const updated = withAgentToolContext(msg, { argv, electronAsNode: true, shell: 'powershell' }) as typeof msg
  const text = updated.params.input[1]?.text
  expect(text).toContain('<qingcode-agent-tool>\n')
  expect(text).toContain("$env:ELECTRON_RUN_AS_NODE='1'; & 'C:\\Qing Code\\QingCode.exe'")
  expect(text).toContain("'--route' 'route' '--thread' 'thread''id'")
  // Git Bash 不改写 /home/... 一类的 Linux 目标路径（实机发现会变成 C:/Program Files/Git/home/...）。
  expect(text).toContain("For Git Bash on Windows, use: MSYS_NO_PATHCONV=1 ELECTRON_RUN_AS_NODE=1 'C:/Qing Code/QingCode.exe'")
  expect(text).toMatch(/\nstart --wait .*\nread TASK_ID\nsend TASK_ID .*\ndiff TASK_ID --out PATCH_FILE\n/)
  expect(msg.params.input).toHaveLength(1)
})

it('主控远程命令：开关、目标、信任目录与归属逐项校验，复用执行机运行配置', async () => {
  const { call, save, remote, dir } = await setup()
  const fallback = remote.request.getMockImplementation()!
  const runs = new Map<string, { running: boolean }>()
  remote.request.mockImplementation(async (id: string, method: string, params?: unknown) => {
    const input = (params ?? {}) as Record<string, unknown>
    if (method === 'run.start') {
      runs.set('run-1', { running: true })
      return { runId: 'run-1', pid: 9 }
    }
    if (method === 'run.output') return { runId: input.runId, chunks: [{ seq: 1, stream: 'stdout', data: 'ok\n' }], truncated: false, lastSeq: 1, running: runs.get('run-1')!.running }
    if (method === 'run.list') return { platform: 'linux', runs: [{ runId: 'run-1', exitCode: 3, signal: null }] }
    if (method === 'run.stop') {
      runs.set('run-1', { running: false })
      return {}
    }
    return fallback(id, method, params)
  })
  const exec = { operation: 'exec', target: 'Worker', cwd: '/projects/app/src', command: 'make test' }
  await save()
  expect(await call(exec)).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  await save({ remoteExec: true })
  expect(await call({ ...exec, cwd: '/private' })).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  expect(await call({ ...exec, command: 'a\u0007b' })).toMatchObject({ ok: false, error: { code: 'invalid_params' } })
  await writeTargets(dir, [workerTarget, other])
  expect(await call({ ...exec, target: 'other' }, other)).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  expect(await call({ ...exec, target: 'other' })).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  expect(remote.request.mock.calls.filter(([, method]) => method === 'run.start')).toHaveLength(0)

  expect(await call(exec)).toMatchObject({ ok: true, data: { id: 'run-1', target: 'worker', running: true, chunks: [{ data: 'ok\n' }] } })
  expect(remote.request).toHaveBeenCalledWith('worker', 'run.start', {
    cwd: '/projects/app/src', task: { type: 'command', target: 'make test' }, label: 'exec: make test', key: 'qn-exec/local',
  }, expect.any(Number))
  // 其他主控对话读不到这条命令。
  expect(await call({ operation: 'output', id: 'run-1' }, LOCAL_TARGET, true, { thread: 'another' })).toMatchObject({ ok: false, error: { code: 'not_found' } })
  expect(await call({ operation: 'kill', id: 'run-1' })).toMatchObject({ ok: true })
  expect(await call({ operation: 'output', id: 'run-1', since: 1 })).toMatchObject({ ok: true, data: { running: false, exitCode: 3 } })
  expect(remote.request).toHaveBeenCalledWith('worker', 'run.output', { runId: 'run-1', sinceSeq: 1 }, expect.any(Number))
  await save({ remoteExec: false })
  expect(await call({ operation: 'output', id: 'run-1' })).toMatchObject({ ok: false, error: { code: 'forbidden' } })
})

it('说明块按开关附带远程命令用法', () => {
  const tool = { argv: ['node', '/opt/qn-server.cjs', 'agents', '--state-dir', '/state', '--current-terminal'], shell: 'posix' }
  expect(terminalAgentToolGuide(tool, false)).not.toContain('exec --target')
  expect(terminalAgentToolGuide(tool, false, true)).toContain('exec --target TARGET --cwd WORKER_PATH')
})
