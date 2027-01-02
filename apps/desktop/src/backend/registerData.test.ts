import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { backendConfig } from './config'
import { registerDataMethods } from './registerData'
import { BackendRouter, RouterError, type WirePort } from './router'
import { readProjects, writeProjects } from './projectStore'
import { enableCollaboration, scheduleProjectMutation, setSharedProjectCheck } from './scheduleProjects'
import { readAppSettings, writeAppSettings } from './settings/settingsStore'
import { readSecretStore } from './secretStore'
import { writeTargets } from './targetStore'

class FakePort implements WirePort {
  readonly messages: unknown[] = []
  private listener: ((e: { data: unknown }) => void) | null = null

  postMessage(message: unknown): void {
    this.messages.push(message)
  }

  on(_event: 'message', listener: (e: { data: unknown }) => void): void {
    this.listener = listener
  }

  start(): void { /* 无需真实 port */ }
  close(): void { /* 无需真实 port */ }

  send(data: unknown): void {
    this.listener?.({ data })
  }
}

let userData = ''
const originalUserData = backendConfig.userData

beforeAll(async () => {
  userData = await mkdtemp(join(tmpdir(), 'qn-register-data-'))
  backendConfig.userData = userData
  await writeTargets(userData, ['ssh-test', 'ssh-remove'].map((id) => ({
    id, kind: 'ssh', name: id, host: 'host.invalid', port: 22, username: 'dev', auth: { kind: 'agent' },
  })))
})

afterAll(async () => {
  backendConfig.userData = originalUserData
  await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

// handler 里有多次文件 IO，一个 setImmediate 不足以等到回包。
async function call(port: FakePort, router: BackendRouter, id: number, method: string, params?: unknown) {
  const before = port.messages.length
  port.send({ t: 'req', id, method, params })
  for (let i = 0; i < 100 && port.messages.length === before; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return port.messages[port.messages.length - 1]
}

describe('registerDataMethods', () => {
  it('批量添加本机目录：跳过失效目录，已保存的项目不改信任和名称', async () => {
    const router = new BackendRouter()
    registerDataMethods(router)
    const [saved, fresh] = await Promise.all(['saved', 'fresh'].map((name) => mkdtemp(join(userData, `${name}-`))))
    const existing = await router.invoke('projects.save', { targetId: 'local', path: saved!, name: '原名', trusted: false })
    const result = await router.invoke('projects.addLocal', {
      projects: [{ path: fresh!, name: '新项目', lastUsedAt: 7 }, { path: saved!, name: '改名' }, { path: join(userData, 'gone') }],
      trusted: true,
    })
    await writeProjects(userData, [])
    expect(result).toEqual([
      expect.objectContaining({ targetId: 'local', path: fresh, name: '新项目', lastOpenedAt: 7, trusted: true }),
      existing,
    ])
    await expect(router.invoke('projects.addLocal', { projects: [{ path: 'relative' }], trusted: true })).rejects.toBeInstanceOf(RouterError)
  })

  it('注册项目方法且不被占位覆盖', async () => {
    const port = new FakePort()
    const router = new BackendRouter()
    registerDataMethods(router)
    router.registerNotImplemented(['projects.list', 'projects.save', 'projects.remove', 'legacy.detect', 'legacy.import', 'target.forgetSecret'])
    router.attachPort(port)

    expect(await call(port, router, 1, 'projects.save', { targetId: 'local', path: 'C:\\work\\demo\\' }))
      .toMatchObject({ ok: true, result: { targetId: 'local', name: 'demo', path: 'C:\\work\\demo' } })
    const saved = port.messages[0] as { result: { id: string } }
    expect(await call(port, router, 2, 'projects.list', { targetId: 'local' }))
      .toMatchObject({ ok: true, result: [{ id: saved.result.id }] })
    expect(await call(port, router, 3, 'projects.save', { targetId: 'local', path: 'C:\\work\\demo' }))
      .toMatchObject({ ok: true, result: { id: saved.result.id } })
    expect(await call(port, router, 4, 'projects.remove', { id: saved.result.id }))
      .toMatchObject({ ok: true })
    expect(await call(port, router, 5, 'projects.list', {}))
      .toMatchObject({ ok: true, result: [] })
  })

  it('手机隐藏保留信任，恢复后移除复用暂停任务逻辑，过期的项目操作不影响新项目', async () => {
    const router = new BackendRouter()
    registerDataMethods(router)
    const targetId = 'ssh-test'
    const path = '/demo'
    const { id } = await router.invoke('projects.save', { targetId, path, trusted: true }) as { id: string }
    const events = vi.fn()
    router.onEmit(events)
    const pause = vi.fn(async () => ({ paused: 1 }))
    router.register('server.req', pause)
    const manage = (action: 'hide' | 'remove', changes = {}) =>
      router.invoke('mobile.projects.manage', { targetId, id, path, action, ...changes })
    await expect(manage('remove', { targetId: 'local' })).rejects.toMatchObject({ code: 'not_found' })
    await expect(manage('hide', { path: '/other' })).rejects.toMatchObject({ code: 'not_found' })
    await manage('hide', { trusted: false, name: 'renamed' })
    await expect(manage('remove')).rejects.toMatchObject({ code: 'not_found' })
    expect(await router.invoke('projects.list', { targetId })).toMatchObject([{ id, hidden: true, trusted: true, name: 'demo' }])
    expect(pause).not.toHaveBeenCalled()
    expect(await router.invoke('projects.save', { targetId, path, hidden: false })).toMatchObject({ id, trusted: true })
    await manage('remove')
    expect(pause).toHaveBeenCalledWith({ targetId, method: 'schedule.pauseProject', params: { cwd: path } })
    expect(events.mock.calls).toEqual(Array(3).fill(['projects.changed', { targetId }]))
    const fresh = await router.invoke('projects.save', { targetId, path })
    expect(fresh).toMatchObject({ trusted: false })
    await expect(manage('remove')).rejects.toMatchObject({ code: 'not_found' })
    expect(await router.invoke('projects.list', { targetId })).toEqual([fresh])
    await writeProjects(userData, [])
  })

  it('手机添加项目后通知电脑，重复添加和恢复隐藏项目时沿用保存的信任状态', async () => {
    const router = new BackendRouter()
    registerDataMethods(router)
    const targetId = 'ssh-test'
    const events = vi.fn()
    router.onEmit(events)
    const add = (path: string, trusted: boolean) => router.invoke('mobile.projects.add', { targetId, path, trusted })
    try {
      const saved = await add('/work/trusted', true) as { id: string }
      expect(saved).toMatchObject({ trusted: true })
      await expect(add('/work/trusted/', false)).resolves.toEqual(saved)
      await router.invoke('mobile.projects.manage', { targetId, id: saved.id, path: '/work/trusted', action: 'hide' })
      await expect(add('/work/trusted/', false)).resolves.toMatchObject({ id: saved.id, trusted: true })
      const untrusted = await add('D:\\Work\\Repo', false)
      await expect(add('d:\\work\\repo\\', true)).resolves.toEqual(untrusted)
      expect(await router.invoke('projects.list', { targetId })).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: saved.id, trusted: true }), expect.objectContaining({ path: 'D:\\Work\\Repo', trusted: false }),
      ]))
      expect(events.mock.calls).toEqual(Array(4).fill(['projects.changed', { targetId }]))
    } finally {
      await writeProjects(userData, [])
    }
  })

  it('手机可确认信任旧项目，只修改当前路径与 id 对应的可见记录', async () => {
    const router = new BackendRouter()
    registerDataMethods(router)
    const targetId = 'ssh-test'
    const path = '/work/legacy-phone'
    const project = await router.invoke('projects.save', { targetId, path }) as { id: string; trusted: boolean }
    const scope = { targetId, path, id: project.id }
    try {
      expect(project.trusted).toBe(false)
      await expect(router.invoke('mobile.projects.manage', { ...scope, id: 'stale', action: 'trust' })).rejects.toMatchObject({ code: 'not_found' })
      await router.invoke('mobile.projects.manage', { ...scope, action: 'trust', name: '改名', extraDirs: ['/elsewhere'] })
      expect(await router.invoke('projects.list', { targetId })).toEqual([{ ...project, trusted: true }])
    } finally {
      await writeProjects(userData, [])
    }
  })

  it('导入项目组并可把成员移出项目组', async () => {
    const port = new FakePort()
    const router = new BackendRouter()
    registerDataMethods(router)
    router.attachPort(port)

    const imported = await call(port, router, 1, 'projects.importGroup', {
      // 不信任的项目移除时无需连接目标暂停定时任务，便于测试结束后清理。
      targetId: 'ssh-test', path: '/srv/work', trusted: false, memberPaths: ['/srv/work/api', '/srv/work/web'],
    }) as { ok: boolean; result: { group: { id: string }; members: { id: string; path: string; groupId: string }[] } }
    expect(imported).toMatchObject({ ok: true, result: { group: { path: '/srv/work', group: true, trusted: false } } })
    const { group, members } = imported.result
    expect(members.map(({ groupId }) => groupId)).toEqual([group.id, group.id])

    const ungrouped = await call(port, router, 2, 'projects.save', { id: members[0]!.id, targetId: 'ssh-test', path: members[0]!.path, groupId: null })
    expect(ungrouped).toMatchObject({ ok: true, result: { id: members[0]!.id } })
    expect((ungrouped as { result: object }).result).not.toHaveProperty('groupId')
    expect(await call(port, router, 3, 'projects.importGroup', {
      targetId: 'ssh-test', path: '/srv/work', trusted: true, memberPaths: ['/etc'],
    })).toMatchObject({ ok: false, error: { code: 'invalid_params' } })
    expect(await call(port, router, 4, 'projects.importGroup', {
      targetId: 'ssh-test', path: '/srv/work', memberPaths: ['/srv/work/api'],
    })).toMatchObject({ ok: false, error: { code: 'invalid_params' } })

    for (const [index, id] of [group.id, ...members.map((member) => member.id)].entries()) {
      expect(await call(port, router, 10 + index, 'projects.remove', { id })).toMatchObject({ ok: true })
    }
  })

  it('Claude 单次发送和限额续发只按电脑为目标保存的驱动授权', async () => {
    const router = new BackendRouter()
    registerDataMethods(router)
    const targetId = 'ssh-test'
    const cwd = '/workspace/sdk'
    const settings = await readAppSettings(userData)
    const args = { cwd, agent: 'claude', cadence: { frequency: 'once' } }
    await router.invoke('projects.save', { targetId, path: cwd, trusted: true })
    const forward = vi.fn(async (params: unknown) => params)
    try {
      await expect(scheduleProjectMutation(targetId, 'schedule.upsert', args, forward)).resolves.toMatchObject({ claudeSdk: true })
      for (const terminalView of ['chat', 'terminal'] as const) {
        await writeAppSettings(userData, { ...settings, agents: { [targetId]: { claude: { enabled: true, terminalView } } } })
        await expect(scheduleProjectMutation(targetId, 'schedule.upsert', { ...args, claudeSdk: true }, forward))
          .rejects.toMatchObject({ code: 'forbidden' })
        await expect(scheduleProjectMutation(targetId, 'schedule.continuation.enable', { cwd, agent: 'claude' }, forward))
          .rejects.toMatchObject({ code: 'forbidden' })
      }
      expect(forward).toHaveBeenCalledOnce()
    } finally {
      await writeAppSettings(userData, settings)
      await writeProjects(userData, [])
    }
  })

  it('lets only chats in trusted projects start others, with the Agents and configuration of this target', async () => {
    registerDataMethods(new BackendRouter())
    const targetId = 'ssh-test'
    const settings = await readAppSettings(userData)
    const forward = vi.fn(async (params: unknown) => params)
    const project = { id: 'p', targetId, path: '/workspace/app', name: 'app', trusted: true, lastOpenedAt: 1 }
    const args = { agent: 'codex', threadId: 't', cwd: project.path, enabled: true, runtimes: { codex: { codexPath: '/from/renderer' } } }
    try {
      await writeProjects(userData, [{ ...project, trusted: false }])
      await expect(enableCollaboration(targetId, args, forward)).rejects.toMatchObject({ code: 'forbidden' })
      await expect(enableCollaboration(targetId, { ...args, cwd: '/elsewhere' }, forward)).rejects.toMatchObject({ code: 'forbidden' })
      expect(forward).not.toHaveBeenCalled()

      await writeProjects(userData, [project])
      await writeAppSettings(userData, { ...settings, agents: { [targetId]: {
        codex: { enabled: true, configDir: '/work/.codex' }, claude: { enabled: true, terminalView: 'terminal' },
      } } })
      await enableCollaboration(targetId, args, forward)
      const sent = forward.mock.lastCall![0] as { runtimes: object }
      // Claude runs in the terminal on this target, so chats cannot be started with its SDK.
      expect(sent.runtimes).toEqual({ codex: { codexPath: undefined, codexHome: '/work/.codex' } })
      // Trust can then only be withdrawn while the target is reachable.
      expect((await readProjects(userData))[0]).toMatchObject({ hasSchedules: true })
    } finally {
      await writeAppSettings(userData, settings)
      await writeProjects(userData, [])
    }
  })

  it('撤销信任前暂停已配置的定时任务，目标离线时保留项目和信任状态', async () => {
    const router = new BackendRouter()
    registerDataMethods(router)
    const project = await router.invoke('projects.save', {
      targetId: 'ssh-test', path: '/workspace/demo', trusted: true,
    }) as { id: string }
    const calls: unknown[] = []
    let online = false
    router.register('server.req', (params) => {
      if (!online) throw new RouterError('not_connected', 'Target disconnected')
      calls.push(params)
      return { paused: 1 }
    })
    await scheduleProjectMutation('ssh-test', 'schedule.upsert', {
      cwd: '/workspace/demo', agent: 'codex', runtime: { codexPath: '/untrusted' },
    }, async (params) => {
      expect(params).toMatchObject({ runtime: { codexPath: undefined } })
    })

    const revoke = () => router.invoke('projects.save', {
      id: project.id, targetId: 'ssh-test', path: '/workspace/demo', trusted: false,
    })
    await expect(revoke()).rejects.toMatchObject({ code: 'not_connected' })
    expect(await router.invoke('projects.list', { targetId: 'ssh-test' })).toMatchObject([
      { id: project.id, trusted: true, hasSchedules: true },
    ])
    online = true
    await revoke()
    expect(calls).toEqual([{
      targetId: 'ssh-test', method: 'schedule.pauseProject', params: { cwd: '/workspace/demo' },
    }])
    expect(await router.invoke('projects.list', { targetId: 'ssh-test' })).toMatchObject([
      { id: project.id, trusted: false },
    ])
  })

  it.each([['local', 'C:\\work\\trusted'], ['ssh-remove', '/work/trusted']])(
    '%s 移除项目时暂停定时任务，重新添加时不继承信任', async (targetId, path) => {
      const router = new BackendRouter()
      registerDataMethods(router)
      const { id } = await router.invoke('projects.save', { targetId, path, trusted: true }) as { id: string }
      const remove = () => router.invoke('projects.remove', { id })
      await scheduleProjectMutation(targetId, 'schedule.upsert', { cwd: path, agent: 'codex' }, async () => ({}))
      let online = targetId === 'local'
      router.register('server.req', async (params) => {
        if (!online) throw new RouterError('not_connected', 'Target disconnected')
        expect(params).toEqual({ targetId, method: 'schedule.pauseProject', params: { cwd: path } })
        expect(await router.invoke('projects.list', { targetId })).toMatchObject([{ id, trusted: true }])
        return { paused: 1 }
      })
      if (!online) {
        await expect(remove()).rejects.toMatchObject({ code: 'not_connected' })
        expect(await router.invoke('projects.list', { targetId })).toMatchObject([{ id, trusted: true }])
        online = true
      }

      await remove()
      expect(await router.invoke('projects.list', { targetId })).toEqual([])
      const readded = await router.invoke('projects.save', { targetId, path }) as { id: string; trusted: boolean }
      expect(readded.id).not.toBe(id)
      expect(readded.trusted).toBe(false)
      await router.invoke('projects.remove', { id: readded.id })
    },
  )

  it('账户里别的电脑也在用时，移除项目不停掉那边的定时任务，离线也能移除', async () => {
    const router = new BackendRouter()
    registerDataMethods(router)
    const request = vi.fn(async () => { throw new RouterError('not_connected', 'Target disconnected') })
    const { id } = await router.invoke('projects.save', { targetId: 'ssh-remove', path: '/work/shared', trusted: true }) as { id: string }
    await scheduleProjectMutation('ssh-remove', 'schedule.upsert', { cwd: '/work/shared', agent: 'codex' }, async () => ({}))
    router.register('server.req', request)
    setSharedProjectCheck(async (_userData, targetId) => targetId === 'ssh-remove')
    try {
      await router.invoke('projects.remove', { id })
    } finally {
      setSharedProjectCheck(undefined)
    }
    expect(request).not.toHaveBeenCalled()
    expect(await router.invoke('projects.list', { targetId: 'ssh-remove' })).toEqual([])
  })

  it('参数校验与旧库缺失给出结构化错误', async () => {
    const port = new FakePort()
    const router = new BackendRouter()
    registerDataMethods(router)
    router.attachPort(port)

    expect(await call(port, router, 1, 'projects.save', { targetId: '', path: '' }))
      .toMatchObject({ ok: false, error: { code: 'invalid_params' } })
    expect(await call(port, router, 2, 'projects.remove', {}))
      .toMatchObject({ ok: false, error: { code: 'invalid_params' } })
    expect(await call(port, router, 3, 'legacy.detect', { path: join(userData, 'nope.db') }))
      .toMatchObject({ ok: true, result: { found: false } })
    expect(await call(port, router, 4, 'legacy.import', { path: join(userData, 'nope.db'), includeSecrets: false }))
      .toMatchObject({ ok: false })
  })

  it('target.forgetSecret 删除已保存凭据', async () => {
    await writeFile(join(userData, 'secrets.json'), JSON.stringify({ 'ssh-1': 'YQ==' }), 'utf8')
    const port = new FakePort()
    const router = new BackendRouter()
    registerDataMethods(router)
    router.attachPort(port)
    expect(await call(port, router, 1, 'target.forgetSecret', { id: 'ssh-1' })).toMatchObject({ ok: true })
    expect(await readSecretStore(userData)).toEqual({})
    expect(JSON.parse(await readFile(join(userData, 'secrets.json'), 'utf8'))).toEqual({})
  })
})
