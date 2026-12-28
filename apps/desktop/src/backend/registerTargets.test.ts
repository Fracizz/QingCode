import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encodeDirectCode, PROJECT_BRIDGE } from '@qn/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { SavedSecret, SshTarget } from '../shared/backendApi'
import { accountTargetAccess } from './account/targetAccess'
import { connectLocalTarget } from './localTarget'
import { backendConfig } from './config'
import { connectDirectTarget } from './directTarget'
import { registerDataMethods } from './registerData'
import { registerTargetMethods } from './registerTargets'
import { BackendRouter, type WirePort } from './router'
import { loadSecret, updateSecret } from './secretStore'
import { connectSshTarget, runRemoteServerCommands } from './sshTarget'
import { readTargets, writeTargets } from './targetStore'
import type { LinkHooks } from './types'

vi.mock('./sshTarget', () => ({ connectSshTarget: vi.fn(), runRemoteServerCommands: vi.fn(), testSshTarget: vi.fn() }))
vi.mock('./localTarget', () => ({ connectLocalTarget: vi.fn() }))
vi.mock('./directTarget', () => ({ connectDirectTarget: vi.fn() }))
vi.mock('./secretStore', async (importOriginal) => ({
  ...await importOriginal<typeof import('./secretStore')>(), loadSecret: vi.fn(), updateSecret: vi.fn(),
}))

class FakePort implements WirePort {
  readonly messages: unknown[] = []
  on(): void {}
  start(): void {}
  close(): void {}
  postMessage(message: unknown): void {
    this.messages.push(message)
  }
}

async function call(router: BackendRouter, port: FakePort, method: string, params?: unknown): Promise<unknown> {
  await router.handleMessage({ t: 'req', id: 1, method, params }, port)
  return port.messages[port.messages.length - 1]
}

describe('registerTargetMethods', () => {
  it('迁移代码涉及仓库的步骤只接受已信任的项目', async () => {
    const userData = await mkdtemp(join(tmpdir(), 'qn-handoff-trust-'))
    const originalUserData = backendConfig.userData
    backendConfig.userData = userData
    const router = new BackendRouter()
    registerTargetMethods(router)
    registerDataMethods(router)
    const request = (method: string, cwd: string) => router.invoke('server.req', { targetId: 'local', method, params: { cwd } })
    try {
      await router.invoke('projects.save', { targetId: 'local', path: '/repo/trusted', trusted: true })
      await router.invoke('projects.save', { targetId: 'local', path: '/repo/untrusted', trusted: false })
      for (const method of ['git.handoff.refs', 'git.handoff.export', 'git.handoff.import']) {
        await expect(request(method, '/repo/untrusted')).rejects.toMatchObject({ code: 'forbidden' })
        await expect(request(method, '/repo/unknown')).rejects.toMatchObject({ code: 'forbidden' })
        // 通过信任校验后才会因目标未连接而失败。
        await expect(request(method, '/repo/trusted')).rejects.toMatchObject({ code: 'not_connected' })
      }
    } finally {
      backendConfig.userData = originalUserData
      await rm(userData, { recursive: true, force: true })
    }
  })

  it('禁用本机只断开工作区，账户 IPC 不会使工作区恢复就绪或影响 SSH', async () => {
    const userData = await mkdtemp(join(tmpdir(), 'qn-local-disabled-'))
    const previous = backendConfig.userData
    backendConfig.userData = userData
    const router = new BackendRouter()
    const workspace = registerTargetMethods(router)
    const events = vi.fn()
    const account = accountTargetAccess(workspace, events, vi.fn())
    const local = vi.mocked(connectLocalTarget)
    const ssh = vi.mocked(connectSshTarget)
    const close = vi.fn()
    const remoteClose = vi.fn()
    local.mockImplementation(async () => ({ request: vi.fn(), codexSend: vi.fn(), close }))
    ssh.mockResolvedValue({ request: vi.fn(), codexSend: vi.fn(), close: remoteClose })
    const id = 'local'
    try {
      await writeTargets(userData, [{ id: 'remote', name: '远程', kind: 'ssh', host: 'host', port: 22,
        username: 'user', auth: { kind: 'agent' } }])
      await router.invoke('target.connect', { id: 'remote' })
      await router.invoke('target.connect', { id })
      const disabling = router.invoke('target.setEnabled', { id, enabled: false })
      await expect(router.invoke('target.connect', { id, startup: true })).rejects.toMatchObject({ code: 'target_disabled' })
      await disabling
      expect(close).toHaveBeenCalledOnce()
      expect(local).toHaveBeenCalledOnce()
      await account.connectLocal()
      expect(events).toHaveBeenCalledWith('target.state', expect.objectContaining({ id, state: 'ready' }))
      expect(account.connectionOrigin(id)).toBe('ipc')
      expect(workspace.connectionOrigin(id)).toBeNull()
      expect(await router.invoke('targets.list', undefined)).toContainEqual({
        id, kind: 'local', name: '本机', enabled: false, connectionState: 'idle',
      })
      await expect(router.invoke('target.connect', { id })).rejects.toMatchObject({ code: 'target_disabled' })
      expect(workspace.getState('remote')).toBe('ready')
      expect(remoteClose).not.toHaveBeenCalled()
      await router.invoke('target.setEnabled', { id, enabled: true })
      account.closeInternal()
      await router.invoke('target.connect', { id })
      expect(workspace.getState(id)).toBe('ready')
      expect(account.connectionOrigin(id)).toBe('ipc')
    } finally {
      account.closeInternal()
      workspace.shutdown()
      local.mockReset()
      ssh.mockReset()
      backendConfig.userData = previous
      await rm(userData, { recursive: true, force: true })
    }
  })

  it('禁用切断当前连接，取消已排队的重连并拒绝新的连接，启用后可手动连接', async () => {
    const userData = await mkdtemp(join(tmpdir(), 'qn-disabled-target-'))
    const originalUserData = backendConfig.userData
    backendConfig.userData = userData
    const target: SshTarget = { id: 'remote', name: '远程', kind: 'ssh', host: 'host', port: 22,
      username: 'user', auth: { kind: 'agent' }, autoConnectOnStartup: true }
    const direct = { id: 'direct', name: '直连', kind: 'direct', host: 'host', port: 47390, fingerprint: 'a'.repeat(64) } as const
    const ssh = vi.mocked(connectSshTarget)
    const close = vi.fn()
    ssh.mockResolvedValue({ request: vi.fn(), codexSend: vi.fn(), close })
    const router = new BackendRouter()
    registerTargetMethods(router)
    const id = target.id
    try {
      await writeTargets(userData, [target, direct])
      await router.invoke('target.connect', { id })
      const disabling = router.invoke('target.setEnabled', { id, enabled: false })
      await expect(router.invoke('target.connect', { id, startup: true })).rejects.toMatchObject({ code: 'target_disabled' })
      await disabling
      expect(close).toHaveBeenCalledOnce()
      expect(await readTargets(userData)).toContainEqual({ ...target, enabled: false })
      expect(await router.invoke('targets.list', undefined)).toContainEqual({ ...target, enabled: false, connectionState: 'idle' })
      await expect(router.invoke('target.connect', { id })).rejects.toMatchObject({ code: 'target_disabled' })
      await expect(router.invoke('target.test', target)).rejects.toMatchObject({ code: 'target_disabled' })
      expect(ssh).toHaveBeenCalledOnce()

      await router.invoke('target.setEnabled', { id: direct.id, enabled: false })
      await expect(router.invoke('target.connect', { id: direct.id })).rejects.toMatchObject({ code: 'target_disabled' })
      await router.invoke('target.setEnabled', { id, enabled: true })
      expect(ssh).toHaveBeenCalledOnce()
      await router.invoke('target.connect', { id })
      expect(ssh).toHaveBeenCalledTimes(2)

      vi.useFakeTimers()
      ssh.mock.calls[1]![0].hooks.onClose(new Error('连接中断'))
      await router.invoke('target.setEnabled', { id, enabled: false })
      await vi.advanceTimersByTimeAsync(30_000)
      expect(ssh).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
      await router.invoke('target.disconnect', { id })
      ssh.mockReset()
      backendConfig.userData = originalUserData
      await rm(userData, { recursive: true, force: true })
    }
  })

  it('禁用时中止手动拨号，迟到的连接不能恢复为就绪', async () => {
    const userData = await mkdtemp(join(tmpdir(), 'qn-disable-dial-'))
    const originalUserData = backendConfig.userData
    backendConfig.userData = userData
    const target: SshTarget = { id: 'remote', name: '远程', kind: 'ssh', host: 'host', port: 22,
      username: 'user', auth: { kind: 'agent' } }
    const ssh = vi.mocked(connectSshTarget)
    const close = vi.fn()
    let finish!: () => void
    ssh.mockImplementation(() => new Promise((resolve) => {
      finish = () => resolve({ request: vi.fn(), codexSend: vi.fn(), close })
    }))
    const router = new BackendRouter()
    registerTargetMethods(router)
    try {
      await writeTargets(userData, [target])
      const connecting = router.invoke('target.connect', { id: target.id })
      await vi.waitFor(() => expect(ssh).toHaveBeenCalledOnce())
      await router.invoke('target.setEnabled', { id: target.id, enabled: false })
      expect(ssh.mock.calls[0]?.[0].signal?.aborted).toBe(true)
      finish()
      await connecting
      expect(close).toHaveBeenCalledOnce()
      expect(await router.invoke('targets.list', undefined)).toContainEqual({ ...target, enabled: false, connectionState: 'idle' })
    } finally {
      await router.invoke('target.disconnect', { id: target.id })
      ssh.mockReset()
      backendConfig.userData = originalUserData
      await rm(userData, { recursive: true, force: true })
    }
  })

  it('三种 Agent 共用项目 CLI，电脑项目登记和移除仅作用于授权的连接', async () => {
    const userData = await mkdtemp(join(tmpdir(), 'qn-agent-projects-'))
    const originalUserData = backendConfig.userData
    backendConfig.userData = userData
    const target: SshTarget = { id: 'ssh-a', name: 'A', kind: 'ssh', host: 'host', port: 22,
      username: 'user', auth: { kind: 'agent' }, agentProjects: { enabled: true, trustRoot: '/work' } }
    const ssh = vi.mocked(connectSshTarget)
    const codexSend = vi.fn()
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === PROJECT_BRIDGE.installSkill) return { status: 'updated', path: '/skills/qingcode-cli/SKILL.md' }
      if (method === PROJECT_BRIDGE.open) return { argv: ['node', '/bin/qn-server.cjs', 'projects', '--state-dir', '/state', '--route', 'route'], shell: 'posix' }
      if (method === PROJECT_BRIDGE.directory) {
        const { path } = params as { path: string }
        return { path, windows: false, withinTrustRoot: path.startsWith('/work/') }
      }
      return {}
    })
    let hooks!: LinkHooks
    ssh.mockImplementation(async (context) => {
      hooks = context.hooks
      return { request, codexSend, close: vi.fn() }
    })
    const router = new BackendRouter()
    registerTargetMethods(router)
    registerDataMethods(router)
    let next = 0
    const projectCall = async (action: unknown) => {
      const id = String(++next)
      hooks.onEvent(PROJECT_BRIDGE.event, { id, action })
      return await vi.waitFor(() => {
        const reply = request.mock.calls.find(([method, params]) =>
          method === PROJECT_BRIDGE.reply && (params as { id: string }).id === id)
        expect(reply).toBeDefined()
        return reply![1]
      })
    }
    try {
      await writeTargets(userData, [target, { ...target, id: 'ssh-b' }])
      await router.invoke('target.connect', { id: target.id })
      for (const agent of ['codex', 'claude', 'pi']) {
        const before = request.mock.calls.length
        await router.invoke('server.req', { targetId: target.id, method: 'codex.open', params: { agent } })
        expect(request.mock.calls.slice(before).map(([method]) => method)).toEqual([PROJECT_BRIDGE.installSkill, 'codex.open'])
        const msg = { id: agent, method: 'turn/start', params: { input: [{ type: 'text', text: '把当前目录加到 QingCode' }] } }
        await router.invoke('codex.send', { targetId: target.id, agent, msg })
        expect(codexSend).toHaveBeenLastCalledWith(expect.objectContaining({
          params: { input: [msg.params.input[0], expect.objectContaining({ text: expect.stringContaining('append `skill` to the qingcode-cli command prefix') })] },
        }), agent)
      }
      expect(request.mock.calls.filter(([method]) => method === PROJECT_BRIDGE.installSkill)).toHaveLength(3)
      expect(request.mock.calls.filter(([method]) => method === PROJECT_BRIDGE.open)).toHaveLength(1)
      await expect(router.invoke('server.req', { targetId: target.id, method: PROJECT_BRIDGE.call }))
        .rejects.toMatchObject({ code: 'forbidden' })
      await expect(router.invoke('server.req', { targetId: target.id, method: PROJECT_BRIDGE.installSkill }))
        .rejects.toMatchObject({ code: 'forbidden' })
      const added = await projectCall({ operation: 'add', path: '/work/demo', targetId: 'ssh-b' }) as { data: { id: string } }
      expect(added).toMatchObject({ ok: true, data: { targetId: target.id, path: '/work/demo', trusted: true } })
      const id = added.data.id
      await router.invoke('projects.save', { targetId: target.id, path: '/work/demo', id, trusted: false })
      expect(await projectCall({ operation: 'add', path: '/work/demo' }))
        .toMatchObject({ ok: true, data: { id, trusted: false } })
      expect(await projectCall({ operation: 'add', path: '/work-outside/demo', trusted: true }))
        .toMatchObject({ ok: true, data: { trusted: false } })
      const another = await router.invoke('projects.save', { targetId: 'ssh-b', path: '/work/b' }) as { id: string }
      expect(await projectCall({ operation: 'remove', id: another.id })).toMatchObject({ ok: true, data: { removed: false } })
      expect(await projectCall({ operation: 'remove', id })).toMatchObject({ ok: true, data: { removed: true } })
      expect(await router.invoke('projects.list', {})).toEqual(expect.arrayContaining([
        expect.objectContaining({ targetId: target.id, path: '/work-outside/demo' }),
        expect.objectContaining({ id: another.id }),
      ]))
      expect(await router.invoke('projects.list', { targetId: target.id })).toHaveLength(1)
      await writeTargets(userData, [{ ...target, agentProjects: { enabled: false } }])
      expect(await projectCall({ operation: 'list' })).toMatchObject({ ok: false, error: { code: 'forbidden' } })
    } finally {
      await router.invoke('target.disconnect', { id: target.id })
      ssh.mockReset()
      backendConfig.userData = originalUserData
      await rm(userData, { recursive: true, force: true })
    }
  })

  it('注册了 T5 的全部方法（不再返回 not_implemented）', async () => {
    const router = new BackendRouter()
    const port = new FakePort()
    registerTargetMethods(router)
    router.attachPort(port)

    expect(await call(router, port, 'target.disconnect', { id: 'unknown' })).toEqual({
      t: 'res', id: 1, ok: true, result: undefined,
    })
    expect(await call(router, port, 'server.req', { targetId: 'local', method: 'ping' })).toMatchObject({
      t: 'res', ok: false, error: { code: 'not_connected' },
    })
    expect(await call(router, port, 'codex.send', { targetId: 'local', msg: null })).toMatchObject({
      t: 'res', ok: false, error: { code: 'invalid_params' },
    })
  })

  it('参数校验与目标查找', async () => {
    const router = new BackendRouter()
    const port = new FakePort()
    registerTargetMethods(router)
    router.attachPort(port)

    expect(await call(router, port, 'server.req', {})).toMatchObject({
      ok: false, error: { code: 'invalid_params' },
    })
    expect(await call(router, port, 'hostKey.respond', { promptId: 'x' })).toMatchObject({
      ok: false, error: { code: 'invalid_params' },
    })
    expect(await call(router, port, 'target.connect', { id: 'no-such-target' })).toMatchObject({
      ok: false, error: { code: 'not_found' },
    })
    expect(await call(router, port, 'target.forceUpdate', { id: 'local' })).toMatchObject({
      ok: false, error: { code: 'not_connected' },
    })
  })

  it('查看已保存凭据时只返回当前认证方式对应的一项', async () => {
    const userData = await mkdtemp(join(tmpdir(), 'qn-reveal-secret-'))
    const originalUserData = backendConfig.userData
    backendConfig.userData = userData
    const base = { name: '远程', kind: 'ssh', host: 'host', port: 22, username: 'user' } as const
    const router = new BackendRouter()
    registerTargetMethods(router)
    const reveal = (id: string) => router.invoke('target.revealSecret', { id })
    try {
      await writeTargets(userData, [
        { ...base, id: 'password', auth: { kind: 'password' } },
        { ...base, id: 'key', auth: { kind: 'key', keyPath: '/key' } },
        { ...base, id: 'agent', auth: { kind: 'agent' } },
        { ...base, id: 'disabled', auth: { kind: 'password' }, enabled: false },
      ])
      vi.mocked(loadSecret).mockResolvedValue({ password: 'pw', passphrase: 'phrase', directToken: 'token' })
      expect(await reveal('password')).toBe('pw')
      expect(await reveal('key')).toBe('phrase')
      await expect(reveal('agent')).rejects.toMatchObject({ code: 'not_found' })
      await expect(reveal('disabled')).rejects.toMatchObject({ code: 'target_disabled' })
      vi.mocked(loadSecret).mockResolvedValue({ directToken: 'token' })
      await expect(reveal('password')).rejects.toMatchObject({ code: 'not_found' })
    } finally {
      vi.mocked(loadSecret).mockReset()
      backendConfig.userData = originalUserData
      await rm(userData, { recursive: true, force: true })
    }
  })

  it('预览转发仅接受单个合法回环端口', async () => {
    const router = new BackendRouter()
    registerTargetMethods(router)
    const request = (port: number, host?: string) => router.invoke('browserPreview.forward', { targetId: 'missing', port, host })
    await expect(request(3000, 'example.test')).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(request(65536, '127.0.0.1')).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(request(3000, '::1')).rejects.toMatchObject({ code: 'not_connected' })
  })

  it('启动标记传给远程连接，手动断开可取消正在读取的目标', async () => {
    const userData = await mkdtemp(join(tmpdir(), 'qn-startup-target-'))
    const previousUserData = backendConfig.userData
    backendConfig.userData = userData
    const target: SshTarget = { id: 'remote', name: '远程', kind: 'ssh', host: 'host', port: 22, username: 'user', auth: { kind: 'agent' } }
    const ssh = vi.mocked(connectSshTarget)
    ssh.mockResolvedValue({ request: vi.fn(), codexSend: vi.fn(), close: vi.fn() })
    const router = new BackendRouter()
    registerTargetMethods(router)
    try {
      await writeTargets(userData, [target])
      const pending = router.invoke('target.connect', { id: target.id, startup: true })
      await router.invoke('target.disconnect', { id: target.id })
      await pending
      expect(ssh).not.toHaveBeenCalled()

      await router.invoke('target.connect', { id: target.id, startup: true })
      expect(ssh.mock.calls[0]?.[0]).toMatchObject({ target, signal: expect.any(AbortSignal) })
      await router.invoke('target.disconnect', { id: target.id })
    } finally {
      ssh.mockReset()
      backendConfig.userData = previousUserData
      await rm(userData, { recursive: true, force: true })
    }
  })

  it.each([
    { enabled: false, port: 47390 },
    { enabled: true, port: 48000 },
  ])('SSH 就绪后配置直连（已有监听 $enabled），下次连接优先直连', async ({ enabled, port }) => {
    const userData = await mkdtemp(join(tmpdir(), 'qn-direct-target-'))
    const previousUserData = backendConfig.userData
    backendConfig.userData = userData
    const target: SshTarget = { id: 'remote', name: '远程', kind: 'ssh', host: 'host', port: 22, username: 'user', auth: { kind: 'password' } }
    const status = { enabled, listening: enabled, ...(enabled ? { listen: String(port), allowPublic: true } : {}) }
    const token = 't'.repeat(43)
    const fingerprint = 'ab'.repeat(32)
    const code = encodeDirectCode({ v: 1, hosts: [target.host], port, token, fingerprint })
    const executed: Array<readonly string[]> = []
    const remote = vi.mocked(runRemoteServerCommands)
    const direct = vi.mocked(connectDirectTarget)
    const ssh = vi.mocked(connectSshTarget)
    const sshClose = vi.fn()
    const load = vi.mocked(loadSecret)
    const save = vi.mocked(updateSecret)
    let saved: SavedSecret = { password: 'saved-password' }
    load.mockImplementation(async () => saved)
    save.mockImplementation(async (_id, update) => {
      const previous = saved
      saved = update(previous) ?? {}
      return previous
    })
    remote.mockImplementation(async (_context, commands) => {
      const results: Array<Record<string, unknown>> = []
      for (const command of commands) {
        const args = typeof command === 'function' ? command(results.at(-1)) : command
        if (!args) continue
        executed.push(args)
        results.push(args[1] === 'grant' ? { code, grantId: 'grant' } : status)
      }
      return results
    })
    ssh.mockResolvedValue({ request: vi.fn(), codexSend: vi.fn(), close: sshClose })
    direct.mockResolvedValue({ request: vi.fn(), codexSend: vi.fn(), close: vi.fn() })
    const router = new BackendRouter()
    registerTargetMethods(router)
    try {
      await writeTargets(userData, [target])
      await router.invoke('target.connect', { id: target.id })
      expect(ssh).toHaveBeenCalledOnce()
      expect(direct).not.toHaveBeenCalled()
      const updated = await router.invoke('target.enableDirect', { id: target.id, reuseListener: true })
      expect(sshClose).not.toHaveBeenCalled()
      expect(updated).toMatchObject({ direct: { host: target.host, port, fingerprint, grantId: 'grant' } })
      expect(remote).toHaveBeenCalledOnce()
      expect(executed).toEqual([
        ['direct', 'status'],
        ...(!enabled ? [['direct', 'enable', '--listen', '47390']] : []),
        ['direct', 'grant', '--name', expect.any(String), '--host', target.host],
      ])
      expect(await readTargets(userData)).toContainEqual(updated)
      expect(saved).toEqual({ password: 'saved-password', directToken: token })

      await router.invoke('target.disconnect', { id: target.id })
      await router.invoke('target.connect', { id: target.id })
      expect(direct).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        target: expect.objectContaining({ host: target.host, port, fingerprint }), token,
      }))
      expect(ssh).toHaveBeenCalledOnce()
    } finally {
      await router.invoke('target.disconnect', { id: target.id })
      for (const mock of [remote, direct, ssh, load, save]) mock.mockReset()
      backendConfig.userData = previousUserData
      await rm(userData, { recursive: true, force: true })
    }
  })

  it('配置期间主机地址改变时撤销旧主机的直连授权', async () => {
    const userData = await mkdtemp(join(tmpdir(), 'qn-direct-target-'))
    const previousUserData = backendConfig.userData
    backendConfig.userData = userData
    const target: SshTarget = { id: 'remote', name: '远程', kind: 'ssh', host: 'old', port: 22, username: 'user', auth: { kind: 'agent' } }
    const changed = { ...target, host: 'new' }
    const code = encodeDirectCode({ v: 1, hosts: [target.host], port: 47390, token: 't'.repeat(43), fingerprint: 'ab'.repeat(32) })
    const remote = vi.mocked(runRemoteServerCommands)
    remote.mockImplementationOnce(async () => {
      await writeTargets(userData, [changed])
      return [{ code, grantId: 'old-host-grant' }]
    }).mockResolvedValueOnce([])
    const router = new BackendRouter()
    registerTargetMethods(router)
    try {
      await writeTargets(userData, [target])
      await expect(router.invoke('target.enableDirect', { id: target.id, reuseListener: true }))
        .rejects.toThrow('SSH 连接配置已更改')
      expect((await readTargets(userData)).find(({ id }) => id === target.id)).toEqual(changed)
      expect(updateSecret).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(remote).toHaveBeenLastCalledWith(
        expect.objectContaining({ target }),
        [['direct', 'revoke', '--id', 'old-host-grant']],
      ))
    } finally {
      remote.mockReset()
      backendConfig.userData = previousUserData
      await rm(userData, { recursive: true, force: true })
    }
  })
})
