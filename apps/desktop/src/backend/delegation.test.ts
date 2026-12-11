import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { DELEGATION, PROJECT_BRIDGE, type DelegationTask } from '@qn/protocol'
import { LOCAL_TARGET, type DelegatedTask, type DelegationSettings, type SshTarget, type Target } from '../shared/backendApi'
import { DesktopDelegation, withAgentToolContext } from './delegation'
import { writeProjects } from './projectStore'
import { BackendRouter } from './router'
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
      const input = params as { id: string; cwd: string; path: string }
      if (method === PROJECT_BRIDGE.directory) return { path: input.path.endsWith('/escape') ? '/outside' : input.path, windows: false }
      if (method === DELEGATION.list) return [...tasks.values()]
      if (method === DELEGATION.run) {
        const task: DelegationTask = { id: input.id, agent: 'codex', cwd: input.cwd, threadId: 'worker-thread',
          status: 'running', turns: 1, createdAt: ++next, updatedAt: next }
        tasks.set(input.id, task)
      }
      const task = tasks.get(input.id)!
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
  const reply = vi.fn<(name: string, value: unknown) => Promise<unknown>>().mockResolvedValue({})
  const link = { request: reply } as unknown as TargetLink
  const call = async (action: Record<string, unknown>, origin: Target = LOCAL_TARGET, online = true) => {
    reply.mockClear()
    await backend.receive(origin, link, { id: 'bridge-id', kind: 'delegation', action, agent: 'claude', thread: 'main-thread' },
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
  expect(await call({ ...start, target: 'worker', access: 'fullAccess' })).toMatchObject({ ok: true })
  expect(remote.request).toHaveBeenCalledWith('worker', DELEGATION.run, {
    id: expect.any(String), cwd: start.cwd, agent: 'codex', prompt: start.prompt,
    access: 'default', runtime: { codexPath: '/bin/codex', codexHome: '/profiles/codex' }, model: null, effort: null,
  }, expect.any(Number))
  expect(await call({ ...start, target: 'worker' })).toMatchObject({ ok: false, error: { code: 'busy' } })
})

it('仅同一发起目标能管理自己的任务，离线返回 stale，重连合并结果', async () => {
  const { backend, router, call, save, tasks, connected, emit } = await setup()
  await save()
  expect((await call({ operation: 'targets' })).data).toEqual([
    { id: 'worker', name: 'Worker', agents: ['codex'], projects: [{ name: 'App', path: '/projects/app' }] },
  ])
  const task = (await call({ ...start, prompt: 'a'.repeat(2001) })).data as DelegatedTask
  expect(task).toMatchObject({ originTargetId: 'local', originThreadId: 'main-thread', originAgent: 'claude',
    workerTargetId: 'worker', status: 'running', prompt: 'a'.repeat(2000) })
  for (const operation of ['read', 'send', 'stop']) {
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
  expect(msg.params.input).toHaveLength(1)
})
