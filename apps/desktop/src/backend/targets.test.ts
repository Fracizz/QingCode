import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LOCAL_TARGET, type SshTarget } from '../shared/backendApi'
import { describe, expect, it, vi } from 'vitest'
import { RouterError } from './router'
import { ServerClientError } from './serverClient'
import type { connectSshPreview } from './sshPreview'
import { TargetManager, retryDelay, type TargetManagerOptions } from './targets'
import type { DirectLinkContext, LinkHooks, LocalLinkContext, OpenSshPreview, SshLinkContext, TargetLink } from './types'

vi.mock('./sshTarget', () => ({ connectSshTarget: vi.fn(), runRemoteServerCommands: vi.fn(), testSshTarget: vi.fn() }))

class FakeLink implements TargetLink {
  readonly requests: Array<{ method: string; params?: unknown }> = []
  readonly sent: unknown[] = []
  closed = false

  async request(method: string, params?: unknown): Promise<unknown> {
    this.requests.push({ method, params })
    return { method, params }
  }

  codexSend(msg: unknown): void {
    this.sent.push(msg)
  }

  close(): void {
    this.closed = true
  }
}

interface Harness {
  manager: TargetManager
  links: FakeLink[]
  hooks: LinkHooks[]
  emitted: Array<{ name: string; payload: unknown }>
  responded: Array<[string, boolean]>
}

function harness(createLink = () => new FakeLink(), extra: Partial<TargetManagerOptions> = {}): Harness {
  const links: FakeLink[] = []
  const hooks: LinkHooks[] = []
  const emitted: Array<{ name: string; payload: unknown }> = []
  const responded: Array<[string, boolean]> = []
  const local = async (ctx: LocalLinkContext): Promise<TargetLink> => {
    hooks.push(ctx.hooks)
    const link = createLink()
    links.push(link)
    return link
  }
  const ssh = async (ctx: SshLinkContext): Promise<TargetLink> => {
    hooks.push(ctx.hooks)
    const link = createLink()
    links.push(link)
    return link
  }
  const manager = new TargetManager({
    userData: '',
    resourcesPath: '',
    electronPath: '',
    appVersion: '9.9.9',
    emit: (name, payload) => emitted.push({ name, payload }),
    createLocal: local,
    createSsh: ssh,
    gate: {
      verify: async () => true,
      respond: (promptId, accept) => {
        responded.push([promptId, accept])
        return true
      },
      close: () => {},
    },
    ...extra,
  })
  return { manager, links, hooks, emitted, responded }
}

describe('retryDelay', () => {
  it('1s 起指数退避并封顶 30s', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map(retryDelay)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000])
  })
})

describe('TargetManager', () => {
  it.each(['tls', 'hub'])('%s 连接就绪后自动发送签名清单，不需要 SSH', async (route) => {
    const resourcesPath = await mkdtemp(join(tmpdir(), 'qn-direct-update-'))
    const dir = join(resourcesPath, 'server')
    await mkdir(dir)
    const info = { version: '1.1.0', runtimeVersion: '1.1.0+abcdef012345', sha256: 'a'.repeat(64) }
    const manifest = JSON.stringify({ payload: JSON.stringify(info), signature: 'test' })
    await writeFile(join(dir, 'qn-server.json'), JSON.stringify(info))
    await writeFile(join(dir, 'qn-server-update.json'), manifest)
    const direct = Object.assign(new FakeLink(), { viaDirect: true as const, server: { pid: 1, version: '1.0.0' } })
    const request = vi.spyOn(direct, 'request').mockResolvedValue({ status: 'queued' })
    const createSsh = vi.fn()
    const { manager } = harness(undefined, {
      resourcesPath, createSsh, createDirect: async () => direct, nodeAuth: async () => 'login',
    })
    try {
      await manager.connect({
        kind: 'direct', id: route, name: route, host: 'localhost', port: 1234, fingerprint: 'a'.repeat(64),
        ...(route === 'hub' ? { node: { memberId: 'test' } } : {}),
      }, route === 'tls' ? { token: 'test' } : {})
      await vi.waitFor(() => expect(request).toHaveBeenCalledWith('server.update', { manifest }, expect.any(Number)))
      expect(manager.getState(route)).toBe('ready')
      expect(createSsh).not.toHaveBeenCalled()
    } finally {
      manager.shutdown()
      await rm(resourcesPath, { recursive: true, force: true })
    }
  })

  it('使用目标的 SSH 连接打开预览，主动关闭与断线都会释放转发', async () => {
    const openBrowserPreview = vi.fn<OpenSshPreview>().mockResolvedValue(12000)
    const { manager, hooks, emitted } = harness(() => Object.assign(new FakeLink(), { openBrowserPreview }))
    const target: SshTarget = { kind: 'ssh', id: 'remote', name: '远程', host: 'example.test', port: 22, username: 'dev', auth: { kind: 'agent' } }
    try {
      await manager.connect(target, {})
      const first = await manager.forwardBrowserPreview(target.id, { host: '::1', port: 3000 })
      expect(first.port).toBe(12000)
      const route = openBrowserPreview.mock.calls[0]?.[0]
      expect(route).toEqual({ host: '::1', port: 3000, localPort: expect.any(Number) })
      manager.closeBrowserPreview(first.id)
      expect(openBrowserPreview.mock.calls[0]?.[1].aborted).toBe(true)
      expect(emitted).not.toContainEqual({ name: 'browserPreview.closed', payload: { id: first.id } })

      const second = await manager.forwardBrowserPreview(target.id, { host: '::1', port: 3000 })
      expect(openBrowserPreview.mock.calls[1]?.[0]).toEqual(route)
      hooks[0]?.onClose(new Error('Disconnected'))
      expect(openBrowserPreview.mock.calls[1]?.[1].aborted).toBe(true)
      expect(emitted).toContainEqual({ name: 'browserPreview.closed', payload: { id: second.id } })
    } finally {
      manager.shutdown()
    }
  })

  it('启用直连加速的 SSH 目标使用独立的预览连接', async () => {
    const directLink = Object.assign(new FakeLink(), { viaDirect: true } as const)
    const openSshPreview = vi.fn<typeof connectSshPreview>().mockResolvedValue(12000)
    const gate = { verify: vi.fn(async () => true), respond: vi.fn(() => true), close: vi.fn() }
    const manager = new TargetManager({
      userData: '', resourcesPath: '', electronPath: '', appVersion: '9.9.9',
      emit: vi.fn(), gate, loadSecret: async () => null, createDirect: async () => directLink, openSshPreview,
    })
    const target: SshTarget = {
      kind: 'ssh', id: 'remote', name: '远程', host: 'example.test', port: 22, username: 'dev', auth: { kind: 'password' },
      direct: { host: 'example.test', port: 47390, fingerprint: 'ab'.repeat(32), grantId: 'grant' },
    }
    const credentials = { directToken: 'token', password: 'password' }
    try {
      await manager.connect(target, credentials)
      const preview = await manager.forwardBrowserPreview(target.id, { port: 3000 })
      expect(preview.port).toBe(12000)
      expect(openSshPreview).toHaveBeenCalledWith(expect.objectContaining({ target, credentials, gate }),
        { port: 3000, localPort: expect.any(Number) }, expect.any(AbortSignal), expect.any(Function))
      manager.closeBrowserPreviews()
      expect(openSshPreview.mock.calls[0]?.[2].aborted).toBe(true)
      expect(directLink.closed).toBe(false)
    } finally {
      manager.shutdown()
    }
  })

  it('手机读取当前连接上匹配配置的检测结果，重连后清除', async () => {
    const { manager, links } = harness()
    try {
      await manager.connect(LOCAL_TARGET, {})
      const request = vi.spyOn(links[0]!, 'request').mockResolvedValue({ status: 'configured', extra: 'discard' })
      await manager.probeAgentAuth('local', { agent: 'pi', piPath: '/bin/pi', provider: 'demo' }, true)
      const prefs = { pi: { enabled: true, path: '/bin/pi' } }
      expect(manager.lastAgentAuth('local', prefs)).toEqual({ pi: { status: 'configured', provider: 'demo' } })
      expect(manager.lastAgentAuth('local')).toEqual({})
      expect(manager.lastAgentAuth('local', { pi: { ...prefs.pi, enabled: false } })).toEqual({})
      expect(request).toHaveBeenCalledOnce()
      manager.disconnect('local')
      await manager.connect(LOCAL_TARGET, {})
      expect(manager.lastAgentAuth('local', prefs)).toEqual({})
    } finally {
      manager.shutdown()
    }
  })

  it('同一目标的并发连接共用请求，断开后可以重新连接', async () => {
    const { manager, links } = harness()
    try {
      const first = manager.connect(LOCAL_TARGET, {})
      const second = manager.connect({ ...LOCAL_TARGET }, {})
      expect(second).toBe(first)
      await second
      expect(links).toHaveLength(1)
      expect(links[0]?.closed).toBe(false)

      manager.disconnect(LOCAL_TARGET.id)
      await manager.connect(LOCAL_TARGET, {})
      expect(links).toHaveLength(2)
    } finally {
      manager.shutdown()
    }
  })

  it.each([false, true])('收到空闲通知即尝试更新，断开则取消（断开 %s）', async (disconnect) => {
    vi.useFakeTimers()
    let idle!: (result: object) => void
    const waiting = new Promise<object>((resolve) => { idle = resolve })
    const retryUpgrade = vi.fn(async () => {
      hooks[0]?.onClose()
      return true
    })
    const stale = Object.assign(new FakeLink(), { retryUpgrade })
    const useLink = vi.spyOn(stale, 'request').mockImplementationOnce(() => waiting)
    const { manager, hooks, links, emitted } = harness(() => links.length ? new FakeLink() : stale)
    try {
      await manager.connect(LOCAL_TARGET, {})
      expect(useLink.mock.calls.map(([method]) => method)).toEqual(['server.awaitIdle'])
      await vi.advanceTimersByTimeAsync(120_000)
      expect(useLink).toHaveBeenCalledOnce()
      expect(retryUpgrade).not.toHaveBeenCalled()
      expect(links).toHaveLength(1)
      if (disconnect) manager.disconnect('local')
      idle({})
      await vi.advanceTimersByTimeAsync(0)
      expect(retryUpgrade).toHaveBeenCalledTimes(disconnect ? 0 : 1)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(links).toHaveLength(disconnect ? 1 : 2)
      expect(emitted.at(-1)).toMatchObject({ payload: { state: disconnect ? 'idle' : 'ready' } })
    } finally {
      manager.shutdown()
      vi.useRealTimers()
    }
  })

  it.each(['完成', '失败', '手动断开'] as const)('旧 Server 断开后等待替换命令%s再处理重连', async (outcome) => {
    vi.useFakeTimers()
    let finish!: (updated: boolean) => void
    let replacementSignal: AbortSignal | undefined
    const replacement = new Promise<boolean>((resolve) => { finish = resolve })
    const stale = Object.assign(new FakeLink(), {
      retryUpgrade: vi.fn((signal: AbortSignal) => {
        replacementSignal = signal
        return replacement
      }),
    })
    const { manager, hooks, links } = harness(() => links.length ? new FakeLink() : stale)
    try {
      await manager.connect(LOCAL_TARGET, {})
      expect(stale.retryUpgrade).toHaveBeenCalledOnce()
      hooks[0]?.onClose(new ServerClientError('server_restart', '旧 Server 正在重启'))
      await vi.advanceTimersByTimeAsync(2_000)
      await manager.checkAfterResume()
      expect(replacementSignal?.aborted).toBe(false)
      expect(links).toHaveLength(1)

      if (outcome === '手动断开') {
        manager.disconnect('local')
        expect(replacementSignal?.aborted).toBe(true)
      }
      finish(outcome === '完成')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(links).toHaveLength(outcome === '手动断开' ? 1 : 2)
      expect(manager.getState('local')).toBe(outcome === '手动断开' ? 'idle' : 'ready')
    } finally {
      manager.shutdown()
      vi.useRealTimers()
    }
  })

  it('旧版每分钟检查一次，有终端时保持旧版，终端结束后更新', async () => {
    vi.useFakeTimers()
    const link = Object.assign(new FakeLink(), { retryUpgrade: vi.fn(async () => true) })
    let terminalAlive = true
    const request = vi.spyOn(link, 'request').mockImplementation(async (method) => {
      if (method === 'server.awaitIdle') throw new ServerClientError('method', 'unknown')
      if (method === 'term.list') return { terminals: [{ alive: terminalAlive }] }
      if (method === 'run.list') return { runs: [] }
      if (method === 'schedule.list') return []
      return { activeTurns: 0 }
    })
    const { manager } = harness(() => link)
    try {
      await manager.connect(LOCAL_TARGET, {})
      await vi.advanceTimersByTimeAsync(0)
      expect(request.mock.calls.map(([method]) => method)).toEqual([
        'server.awaitIdle', 'codex.status', 'codex.status', 'codex.status', 'term.list', 'run.list', 'schedule.list',
      ])
      expect(link.retryUpgrade).not.toHaveBeenCalled()
      terminalAlive = false
      await vi.advanceTimersByTimeAsync(59_999)
      expect(link.retryUpgrade).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(link.retryUpgrade).toHaveBeenCalledOnce()
    } finally {
      manager.shutdown()
      vi.useRealTimers()
    }
  })

  it.each(['plugins.rgRemove', 'plugins.ccusageInstall', 'agent.restart', 'codex.mcpReload', 'codex.accountSync'] as const)('SSH 加速目标的 %s 使用临时 SSH 通道，保留现有直连链路', async (method) => {
    const direct = Object.assign(new FakeLink(), { viaDirect: true as const })
    const ssh = new FakeLink()
    const createSsh = vi.fn(async (_context: SshLinkContext) => ssh)
    const manager = new TargetManager({
      userData: '', resourcesPath: '', electronPath: '', appVersion: 'test', emit: vi.fn(),
      createDirect: async () => direct, createSsh,
      loadSecret: async () => ({ directToken: 'tls-token' }),
    })
    const target = {
      id: 'remote', kind: 'ssh', name: '远程', host: 'host', port: 22, username: 'user', auth: { kind: 'password' },
      direct: { host: 'host', port: 47390, fingerprint: 'ab'.repeat(32), grantId: 'grant' },
    } as const
    try {
      await manager.connect(target, { password: 'session-password' })
      const action = {
        'plugins.rgRemove': () => manager.manageToolPlugin(target.id, 'plugins.rgRemove'),
        'plugins.ccusageInstall': () => manager.manageToolPlugin(target.id, 'plugins.ccusageInstall'),
        'agent.restart': () => manager.restartAgent(target.id, { agent: 'pi' }),
        'codex.accountSync': () => manager.syncCodexAccount(target.id, {}),
        'codex.mcpReload': () => manager.reloadMcp(target.id, { codexHome: '/target/codex' }),
      }[method]
      const result = action()
      await expect(result).resolves.toMatchObject({ method })
      if (method === 'codex.mcpReload') expect(ssh.requests).toEqual([{ method, params: { codexHome: '/target/codex' } }])
      expect(createSsh).toHaveBeenCalledOnce()
      expect(createSsh.mock.calls[0]?.[0].credentials.password).toBe('session-password')
      expect(ssh.closed).toBe(true)
      expect(direct.closed).toBe(false)
      expect(direct.requests).toEqual([])
      expect(manager.getState(target.id)).toBe('ready')
    } finally {
      manager.shutdown()
    }
  })

  it('强制更新使用 SSH 和当前凭据，切到新 daemon 时从头回放', async () => {
    const resourcesPath = await mkdtemp(join(tmpdir(), 'qn-target-update-'))
    const expected = '1.0.0+abcdef012345'
    const old = '1.0.0+012345abcdef'
    await mkdir(join(resourcesPath, 'server'))
    await writeFile(join(resourcesPath, 'server', 'qn-server.json'), JSON.stringify({
      version: '1.0.0', runtimeVersion: expected, sha256: 'a'.repeat(64),
    }))
    const direct = new FakeLink()
    const updated = new FakeLink()
    const events = vi.fn()
    const createDirect = vi.fn(async (_context: DirectLinkContext) => Object.assign(direct, { server: { pid: 1, version: old } }))
    const createSsh = vi.fn(async (_context: SshLinkContext) => Object.assign(updated, { server: { pid: 2, version: expected } }))
    const gate = { verify: vi.fn(async () => true), respond: vi.fn(), close: vi.fn() }
    const manager = new TargetManager({
      userData: '', resourcesPath, electronPath: '', appVersion: 'test', emit: events,
      createDirect, createSsh, gate, loadSecret: async () => ({ directToken: 'direct-token' }),
    })
    const target = {
      id: 'remote', kind: 'ssh', name: '远程', host: 'host', port: 22, username: 'user', auth: { kind: 'password' },
      direct: { host: 'host', port: 47390, fingerprint: 'ab'.repeat(32), grantId: 'grant' },
    } as const
    try {
      await manager.connect(target, { password: 'session-password' })
      expect(manager.getStateSnapshot(target.id)).toEqual({ id: target.id, state: 'ready', serverUpToDate: false })
      await manager.request(target.id, 'codex.open')
      createDirect.mock.calls[0]?.[0].hooks.onCodexRecv(9, { method: 'turn/started' }, 'codex')
      const pending = manager.forceUpdate(target.id)
      await expect(manager.forceUpdate(target.id)).rejects.toMatchObject({ code: 'target_busy' })
      await expect(pending).resolves.toEqual({ version: expected, updated: true })
      expect(createDirect).toHaveBeenCalledOnce()
      expect(direct.closed).toBe(true)
      expect(createSsh).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        target, gate, forceReplace: true, credentials: { password: 'session-password', directToken: 'direct-token' },
      }))
      expect(events).toHaveBeenCalledWith('server.evt', { targetId: target.id, name: 'server.restarted', payload: {} })
      expect(updated.requests).toEqual([{ method: 'codex.attach', params: { sinceSeq: 0 } }])
      expect(events).toHaveBeenCalledWith('target.state', { id: target.id, state: 'ready', serverUpToDate: true })
      await expect(manager.forceUpdate(target.id)).resolves.toEqual({ version: expected, updated: false })
      expect(createSsh).toHaveBeenCalledOnce()
      expect(updated.closed).toBe(false)
    } finally {
      manager.shutdown()
      await rm(resourcesPath, { recursive: true, force: true })
    }
  })

  it('强制更新尚未重新连接时断开目标，返回取消结果', async () => {
    const { manager, links } = harness()
    try {
      await manager.connect(LOCAL_TARGET, {})
      const pending = manager.forceUpdate('local')
      manager.disconnect('local')
      await expect(pending).rejects.toMatchObject({ code: 'update_cancelled' })
      expect(links.at(-1)?.closed).toBe(true)
      expect(manager.getState('local')).toBe('idle')
    } finally {
      manager.shutdown()
    }
  })

  it('连接本机、透传 req/codex.send、给事件加 targetId、断开后不重连', async () => {
    const { manager, links, hooks, emitted } = harness()
    await manager.connect(LOCAL_TARGET, {})
    expect(manager.getState('local')).toBe('ready')
    await manager.waitUntilReady('local', 100)
    const link = links[0]
    expect(link).toBeDefined()
    expect(await manager.request('local', 'ping')).toEqual({ method: 'ping', params: undefined })
    manager.codexSend('local', { id: 1, method: 'thread/list' })
    expect(link?.requests).toEqual([{ method: 'ping', params: undefined }])
    expect(link?.sent).toEqual([{ id: 1, method: 'thread/list' }])

    hooks[0]?.onEvent('codex.exited', { code: 1 })
    hooks[0]?.onCodexRecv(5, { method: 'turn/started' }, 'codex')
    expect(emitted).toContainEqual({
      name: 'server.evt',
      payload: { targetId: 'local', name: 'codex.exited', payload: { code: 1 } },
    })
    expect(emitted).toContainEqual({
      name: 'codex.recv',
      payload: { targetId: 'local', agent: 'codex', seq: 5, msg: { method: 'turn/started' } },
    })
    expect(emitted).toContainEqual({ name: 'target.state', payload: { id: 'local', state: 'ready' } })

    manager.disconnect('local')
    expect(manager.getState('local')).toBe('idle')
    expect(link?.closed).toBe(true)
    expect(links).toHaveLength(1)
    manager.shutdown()
  })

  it('重连并行接回各 Agent，等待最慢的回放结束再就绪', async () => {
    vi.useFakeTimers()
    const restored = new FakeLink()
    let release!: () => void
    const request = vi.spyOn(restored, 'request')
      .mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve }))
      .mockRejectedValueOnce(new Error('unavailable'))
    const { manager, hooks } = harness(vi.fn(() => restored).mockReturnValueOnce(new FakeLink()))
    try {
      await manager.connect(LOCAL_TARGET, {})
      for (const agent of ['codex', 'claude', 'pi'] as const) await manager.request('local', 'codex.open', { agent })
      hooks[0]?.onCodexRecv(9, {}, 'pi')
      hooks[0]?.onClose(new Error('连接中断'))
      await vi.advanceTimersByTimeAsync(1000)
      expect(request.mock.calls).toEqual([
        ['codex.attach', { sinceSeq: 0 }],
        ['codex.attach', { agent: 'claude', sinceSeq: 0 }],
        ['codex.attach', { agent: 'pi', sinceSeq: 9 }],
      ])
      expect(manager.getState('local')).toBe('connecting')
      release()
      await vi.advanceTimersByTimeAsync(0)
      expect(manager.getState('local')).toBe('ready')
    } finally {
      manager.shutdown()
      vi.useRealTimers()
    }
  })

  it('codex.open 过的目标重连后自动 codex.attach{sinceSeq:lastSeq}', async () => {
    vi.useFakeTimers()
    const { manager, links, hooks, emitted } = harness()
    try {
      await manager.connect(LOCAL_TARGET, {})
      await manager.request('local', 'codex.open', {})
      hooks[0]?.onCodexRecv(7, { method: 'turn/completed' }, 'codex')
      hooks[0]?.onClose(new Error('连接中断'))
      expect(manager.getState('local')).toBe('connecting')
      expect(emitted.at(-1)).toEqual({
        name: 'target.state',
        payload: { id: 'local', state: 'connecting', detail: '重新连接（第 1 次，上次断开：连接中断）' },
      })

      await vi.advanceTimersByTimeAsync(1000)
      expect(links).toHaveLength(2)
      expect(links[1]?.requests[0]).toEqual({ method: 'codex.attach', params: { sinceSeq: 7 } })
      expect(manager.getState('local')).toBe('ready')
      expect(emitted.filter((e) => e.name === 'target.state').map((e) => e.payload)).toEqual([
        { id: 'local', state: 'ready' },
        { id: 'local', state: 'connecting', detail: '重新连接（第 1 次，上次断开：连接中断）' },
        { id: 'local', state: 'ready' },
      ])
    } finally {
      manager.shutdown()
      vi.useRealTimers()
    }
  })

  it('断线重连提示与诊断带上对端给出的原因，普通断线只显示次数', async () => {
    vi.useFakeTimers()
    const retries: Array<[number, string]> = []
    const { manager, hooks, emitted } = harness(undefined, {
      onRetry: (_id, attempt, _delay, reason) => retries.push([attempt, reason]),
    })
    try {
      await manager.connect(LOCAL_TARGET, {})
      hooks[0]?.onClose()
      expect(emitted.at(-1)?.payload).toEqual({ id: 'local', state: 'connecting', detail: '重新连接（第 1 次）' })
      await vi.advanceTimersByTimeAsync(1000)
      hooks[1]?.onClose(new ServerClientError('server_restart', '目标机 Server 正在从 v1 切换到 v2'))
      expect(emitted.at(-1)?.payload).toEqual({
        id: 'local', state: 'connecting', detail: '重新连接（第 2 次，上次断开：目标机 Server 正在从 v1 切换到 v2）',
      })
      expect(retries).toEqual([[1, 'closed'], [2, 'server_restart']])
    } finally {
      manager.shutdown()
      vi.useRealTimers()
    }
  })

  it('未 open 过 codex 的目标重连不 attach；disconnect 会取消退避', async () => {
    vi.useFakeTimers()
    const { manager, links, hooks } = harness()
    try {
      await manager.connect(LOCAL_TARGET, {})
      hooks[0]?.onClose()
      await vi.advanceTimersByTimeAsync(1000)
      expect(links).toHaveLength(2)
      expect(links[1]?.requests).toEqual([])

      hooks[1]?.onClose()
      manager.disconnect('local')
      await vi.advanceTimersByTimeAsync(60_000)
      expect(links).toHaveLength(2)
      expect(manager.getState('local')).toBe('idle')
    } finally {
      manager.shutdown()
      vi.useRealTimers()
    }
  })

  describe('checkAfterResume', () => {
    class SilentLink extends FakeLink {
      // 模拟真实连接：对端无响应时由请求超时兜底。
      override async request(method: string, params?: unknown, timeoutMs = 30_000): Promise<unknown> {
        this.requests.push({ method, params })
        return await new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new ServerClientError('timeout', `等待 ${method} 响应超时`)), timeoutMs)
        })
      }
    }

    it('唤醒后 ping 正常则保持连接', async () => {
      vi.useFakeTimers()
      const { manager, links } = harness()
      try {
        await manager.connect(LOCAL_TARGET, {})
        await manager.checkAfterResume()
        expect(links).toHaveLength(1)
        expect(links[0]?.requests).toEqual([{ method: 'ping', params: undefined }])
        expect(links[0]?.closed).toBe(false)
        expect(manager.getState('local')).toBe('ready')
      } finally {
        manager.shutdown()
        vi.useRealTimers()
      }
    })

    it('ping 超时按断线处理，立即重连而不等退避', async () => {
      vi.useFakeTimers()
      let created = 0
      const retries: number[] = []
      const { manager, links, emitted } = harness(() => (created++ === 0 ? new SilentLink() : new FakeLink()), {
        onRetry: (_id, _attempt, delay) => retries.push(delay),
      })
      try {
        await manager.connect(LOCAL_TARGET, {})
        const check = manager.checkAfterResume(5000)
        await vi.advanceTimersByTimeAsync(5000)
        await check
        expect(links[0]?.closed).toBe(true)
        expect(emitted.at(-1)?.payload).toMatchObject({ state: 'connecting' })
        // 延迟为 0：只需让定时器队列跑一轮，而不是等 1s 起步的退避。
        await vi.advanceTimersByTimeAsync(1)
        expect(retries).toEqual([0])
        expect(links).toHaveLength(2)
        expect(manager.getState('local')).toBe('ready')
      } finally {
        manager.shutdown()
        vi.useRealTimers()
      }
    })

    it('ping 收到业务错误说明连接仍然活着', async () => {
      vi.useFakeTimers()
      class BusyLink extends FakeLink {
        override async request(): Promise<unknown> {
          throw new ServerClientError('server_busy', 'daemon 正在退出')
        }
      }
      const { manager, links } = harness(() => new BusyLink())
      try {
        await manager.connect(LOCAL_TARGET, {})
        await manager.checkAfterResume()
        expect(links[0]?.closed).toBe(false)
        expect(links).toHaveLength(1)
      } finally {
        manager.shutdown()
        vi.useRealTimers()
      }
    })

    it('重连退避等待中会跳过剩余等待立即重试', async () => {
      vi.useFakeTimers()
      const { manager, links, hooks } = harness()
      try {
        await manager.connect(LOCAL_TARGET, {})
        hooks[0]?.onClose()
        await vi.advanceTimersByTimeAsync(1000)
        hooks[1]?.onClose()
        // 第二次退避为 2s，唤醒后不必等。
        expect(links).toHaveLength(2)
        await manager.checkAfterResume()
        await vi.advanceTimersByTimeAsync(0)
        expect(links).toHaveLength(3)
        expect(manager.getState('local')).toBe('ready')
        await vi.advanceTimersByTimeAsync(10_000)
        expect(links).toHaveLength(3)
      } finally {
        manager.shutdown()
        vi.useRealTimers()
      }
    })

    it('未连接或已断开的目标不受影响', async () => {
      const { manager, links } = harness()
      await manager.checkAfterResume()
      await manager.connect(LOCAL_TARGET, {})
      manager.disconnect('local')
      await manager.checkAfterResume()
      expect(links).toHaveLength(1)
      expect(manager.getState('local')).toBe('idle')
      manager.shutdown()
    })
  })

  it('未连接时请求报 not_connected，hostKey.respond 转给 gate', async () => {
    const { manager, responded } = harness()
    await expect(manager.request('missing', 'ping')).rejects.toMatchObject({ code: 'not_connected' })
    expect(() => manager.codexSend('missing', null)).toThrow(RouterError)
    manager.respondHostKey('p1', true)
    expect(responded).toEqual([['p1', true]])
    manager.shutdown()
  })

  it('首次连接失败停在 error，不自动重试（避免拒绝主机指纹后反复弹窗）', async () => {
    vi.useFakeTimers()
    const links: FakeLink[] = []
    const emitted: Array<{ name: string; payload: unknown }> = []
    const manager = new TargetManager({
      userData: '',
      resourcesPath: '',
      electronPath: '',
      appVersion: '',
      emit: (name, payload) => emitted.push({ name, payload }),
      createLocal: async () => {
        throw new Error('本机 daemon 未就绪')
      },
    })
    try {
      await manager.connect(LOCAL_TARGET, {})
      expect(manager.getState('local')).toBe('error')
      expect(emitted.some((e) => e.name === 'target.state' &&
        (e.payload as { detail?: string }).detail === '本机 daemon 未就绪')).toBe(true)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(links).toHaveLength(0)
    } finally {
      manager.shutdown()
      vi.useRealTimers()
    }
  })

  it('SSH 自动重连失败后保留错误提示，后续部署进度不会覆盖它', async () => {
    vi.useFakeTimers()
    const emit = vi.fn()
    const first = new FakeLink()
    const restored = new FakeLink()
    let finish!: (link: TargetLink) => void
    const pending = new Promise<TargetLink>((resolve) => { finish = resolve })
    const createSsh = vi.fn<(context: SshLinkContext) => Promise<TargetLink>>()
      .mockResolvedValueOnce(first)
      .mockImplementationOnce(async ({ hooks }) => {
        hooks.onState('connecting', 'SSH 转发连接 daemon')
        throw new ServerClientError('closed', 'server 连接已关闭')
      })
      .mockImplementationOnce(({ hooks }) => {
        hooks.onState('deploying', '正在检查 Server 版本')
        return pending
      })
    const target: SshTarget = { kind: 'ssh', id: 'remote', name: '远程', host: 'example.test', port: 22,
      username: 'dev', auth: { kind: 'agent' }, autoConnectOnStartup: false }
    const manager = new TargetManager({
      userData: '', resourcesPath: '', electronPath: '', appVersion: '', emit, createSsh,
    })
    try {
      await manager.connect(target, {})
      const reconnectStartedAt = Date.now()
      createSsh.mock.calls[0]?.[0].hooks.onClose(new Error('连接中断'))
      expect(manager.getState(target.id)).toBe('connecting')
      await vi.advanceTimersByTimeAsync(1000)
      expect(emit).toHaveBeenLastCalledWith('target.state', {
        id: target.id, state: 'error', detail: 'server 连接已关闭', reconnectStartedAt,
      })

      emit.mockClear()
      await vi.advanceTimersByTimeAsync(2000)
      expect(createSsh).toHaveBeenCalledTimes(3)
      expect(manager.getState(target.id)).toBe('error')
      expect(emit).not.toHaveBeenCalled()
      await expect(manager.forceUpdate(target.id)).rejects.toMatchObject({ code: 'target_busy' })
      const ready = manager.waitUntilReady(target.id)
      finish(restored)
      await expect(ready).resolves.toBeUndefined()
      expect(manager.getState(target.id)).toBe('ready')
    } finally {
      manager.shutdown()
      vi.useRealTimers()
    }
  })

  it('短时间反复断线时继续增加退避，稳定连接 30 秒后恢复 1 秒', async () => {
    vi.useFakeTimers()
    const { manager, links, hooks } = harness()
    try {
      await manager.connect(LOCAL_TARGET, {})
      hooks[0]?.onClose()
      await vi.advanceTimersByTimeAsync(1000)
      expect(links).toHaveLength(2)

      hooks[1]?.onClose()
      await vi.advanceTimersByTimeAsync(1999)
      expect(links).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(links).toHaveLength(3)

      await vi.advanceTimersByTimeAsync(30_000)
      hooks[2]?.onClose()
      await vi.advanceTimersByTimeAsync(1000)
      expect(links).toHaveLength(4)
    } finally {
      manager.shutdown()
      vi.useRealTimers()
    }
  })
})

describe('TargetManager.test', () => {
  const target = { id: 'ssh-1', kind: 'ssh' as const, name: 'w', host: 'h', port: 22, username: 'u', auth: { kind: 'password' as const } }

  it('已保存的凭据打底，表单里新填的覆盖它，且不建立会话', async () => {
    const seen: unknown[] = []
    const manager = new TargetManager({
      userData: '',
      resourcesPath: '',
      electronPath: '',
      appVersion: '1',
      emit: () => {},
      loadSecret: async () => ({ password: 'saved' }),
      testSsh: async (context) => {
        seen.push(context.credentials)
        return { os: 'Windows', nodeVersion: 'v24.0.0' }
      },
    })
    await manager.test(target, {})
    await manager.test(target, { password: 'typed' })
    // 尚未保存的新连接没有 id，不能读到别的目标的凭据。
    await manager.test({ ...target, id: '' }, {})
    expect(seen).toEqual([{ password: 'saved' }, { password: 'typed' }, {}])
    expect(manager.getState('ssh-1')).toBe('idle')
    manager.shutdown()
  })
})

describe('TargetManager 直连加速', () => {
  const direct = { host: '10.0.0.5', port: 47390, fingerprint: 'f'.repeat(64), grantId: 'g1' }
  const target = {
    id: 'ssh-d',
    kind: 'ssh' as const,
    name: 'w',
    host: 'h',
    port: 22,
    username: 'u',
    auth: { kind: 'password' as const },
    direct,
  }

  function make(directOk: boolean, saved: Record<string, string>, sshOk = true) {
    const used: string[] = []
    const directSeen: unknown[] = []
    const verify = vi.fn(async () => true)
    const emit = vi.fn()
    const manager = new TargetManager({
      userData: '',
      resourcesPath: '',
      electronPath: '',
      appVersion: '1',
      emit,
      loadSecret: async () => saved,
      createDirect: async (ctx) => {
        directSeen.push({ host: ctx.target.host, port: ctx.target.port, token: ctx.token, timeout: ctx.connectTimeoutMs })
        if (!directOk) throw new Error('ECONNREFUSED')
        used.push('direct')
        return new FakeLink()
      },
      createSsh: async ({ gate }) => {
        used.push('ssh')
        await gate.verify(target.host, target.port, 'SHA256:known')
        if (!sshOk) throw new Error('SSH 不可用')
        return new FakeLink()
      },
      gate: { verify, respond: () => true, close: () => {} },
    })
    return { manager, used, directSeen, verify, emit }
  }

  it('有直连配置和 token 时先走直连', async () => {
    const { manager, used, directSeen } = make(true, { directToken: 't'.repeat(64) })
    await manager.connect(target, {})
    expect(used).toEqual(['direct'])
    expect(directSeen).toEqual([{ host: '10.0.0.5', port: 47390, token: 't'.repeat(64), timeout: 5000 }])
    expect(manager.getState('ssh-d')).toBe('ready')
    manager.shutdown()
  })

  it('直连失败回退 SSH', async () => {
    const { manager, used } = make(false, { directToken: 't'.repeat(64) })
    await manager.connect(target, {})
    expect(used).toEqual(['ssh'])
    expect(manager.getState('ssh-d')).toBe('ready')
    manager.shutdown()
  })

  it('没有 token 时不试直连', async () => {
    const { manager, used, directSeen } = make(true, {})
    await manager.connect(target, {})
    expect(directSeen).toEqual([])
    expect(used).toEqual(['ssh'])
    manager.shutdown()
  })

  it('启动时已有直连可用，立即恢复目标', async () => {
    const { manager, used, verify } = make(true, { directToken: 'token' })
    await manager.connect(target, {}, false, true)
    expect(used).toEqual(['direct'])
    expect(verify).not.toHaveBeenCalled()
    expect(manager.getState(target.id)).toBe('ready')
    manager.shutdown()
  })

  it('启动时直连不可用则回退 SSH，指纹验证使用后台模式', async () => {
    const { manager, used, verify, emit } = make(false, { directToken: 'token' })
    await manager.connect(target, {}, false, true)
    expect(used).toEqual(['ssh'])
    expect(verify).toHaveBeenCalledWith(target.host, target.port, 'SHA256:known', false)
    expect(await manager.request(target.id, 'ping')).toEqual({ method: 'ping', params: undefined })
    expect(emit).toHaveBeenCalledWith('target.state', {
      id: target.id, state: 'connecting', detail: '直连不可用（ECONNREFUSED），改用 SSH',
    })
    manager.shutdown()
  })

  it('启动时 SSH 和直连均失败，状态保留两种失败原因', async () => {
    const { manager, emit } = make(false, { directToken: 'token' }, false)
    await manager.connect(target, {}, false, true)
    expect(emit).toHaveBeenLastCalledWith('target.state', {
      id: target.id, state: 'error', detail: '直连不可用（ECONNREFUSED），SSH 也失败（SSH 不可用）',
    })
    manager.shutdown()
  })

  it('直连恢复后在后台普通更新旧版服务器，断开会取消更新并关闭迟到的 SSH 通道', async () => {
    const resourcesPath = await mkdtemp(join(tmpdir(), 'qn-target-startup-update-'))
    await mkdir(join(resourcesPath, 'server'))
    await writeFile(join(resourcesPath, 'server', 'qn-server.json'), JSON.stringify({
      version: '1.0.0', runtimeVersion: '1.0.0+abcdef012345', sha256: 'a'.repeat(64),
    }))
    const emit = vi.fn()
    const sshLink = new FakeLink()
    const direct = Object.assign(new FakeLink(), { viaDirect: true as const, server: { pid: 1, version: '1.0.0+012345abcdef' } })
    let finish!: (link: TargetLink) => void
    const pending = new Promise<TargetLink>((resolve) => { finish = resolve })
    const order: string[] = []
    const createSsh = vi.fn((_context: SshLinkContext) => {
      order.push('ssh')
      return pending
    })
    const createDirect = vi.fn(async () => direct)
    const verify = vi.fn(async () => true)
    const manager = new TargetManager({
      userData: '', resourcesPath, electronPath: '', appVersion: '1',
      emit: (name, payload) => {
        emit(name, payload)
        if (name === 'target.state' && (payload as { state?: string }).state === 'ready') order.push('ready')
      },
      gate: { verify, respond: vi.fn(), close: vi.fn() }, createSsh, createDirect,
      loadSecret: async () => ({ directToken: 'token' }),
    })
    try {
      await manager.connect(target, {}, false, true)
      expect(order).toEqual(['ready', 'ssh'])
      expect(createDirect).toHaveBeenCalledOnce()
      expect(await manager.request(target.id, 'ping')).toEqual({ method: 'ping', params: undefined })
      const ssh = createSsh.mock.calls[0]?.[0]
      expect(ssh?.forceReplace).toBeUndefined()
      await ssh?.gate.verify(target.host, target.port, 'SHA256:known')
      expect(verify).toHaveBeenCalledWith(target.host, target.port, 'SHA256:known', false)
      expect(emit).toHaveBeenLastCalledWith('target.state', {
        id: target.id, state: 'ready', serverUpToDate: false,
      })

      manager.disconnect(target.id)
      expect(ssh?.signal?.aborted).toBe(true)
      ssh?.hooks.onState('deploying', '迟到的上传进度')
      finish(sshLink)
      await pending
      expect(sshLink.closed).toBe(true)
      expect(direct.closed).toBe(true)
      expect(manager.getState(target.id)).toBe('idle')
    } finally {
      manager.shutdown()
      await rm(resourcesPath, { recursive: true, force: true })
    }
  })

  it('SSH 部署超时后本机仍可用，手动重试成功后忽略迟到的结果', async () => {
    vi.useFakeTimers()
    const emit = vi.fn()
    const staleLink = new FakeLink()
    const liveLink = new FakeLink()
    let finish!: (link: TargetLink) => void
    const pending = new Promise<TargetLink>((resolve) => { finish = resolve })
    const createSsh = vi.fn<(ctx: SshLinkContext) => Promise<TargetLink>>()
      .mockImplementationOnce(({ hooks }) => {
        hooks.onState('deploying', '正在上传 server')
        return pending
      })
      .mockResolvedValueOnce(liveLink)
    const manager = new TargetManager({
      userData: '', resourcesPath: '', electronPath: '', appVersion: '1', emit, createSsh,
      loadSecret: async () => ({ password: 'saved' }),
      createLocal: async () => new FakeLink(),
    })
    const sshTarget = { ...target, direct: undefined }
    try {
      const startup = manager.connect(sshTarget, {}, false, true)
      await vi.advanceTimersByTimeAsync(0)
      const context = createSsh.mock.calls[0]?.[0]
      expect(context?.credentials).toEqual({ password: 'saved' })
      expect(manager.getState(target.id)).toBe('deploying')
      await manager.connect(LOCAL_TARGET, {})
      expect(manager.getState('local')).toBe('ready')

      await vi.advanceTimersByTimeAsync(60_000)
      await startup
      expect(context?.signal?.aborted).toBe(true)
      expect(emit).toHaveBeenLastCalledWith('target.state', {
        id: target.id, state: 'error', detail: expect.stringContaining('超时'),
      })

      await manager.connect(sshTarget, {})
      finish(staleLink)
      context?.hooks.onState('deploying', '迟到的进度')
      await vi.advanceTimersByTimeAsync(60_000)
      expect(staleLink.closed).toBe(true)
      expect(liveLink.closed).toBe(false)
      expect(manager.getState(target.id)).toBe('ready')
      expect(createSsh).toHaveBeenCalledTimes(2)
    } finally {
      manager.shutdown()
      vi.useRealTimers()
    }
  })

  it('SSH 部署只要还有进度就不超时，停滞后才报错', async () => {
    vi.useFakeTimers()
    const createSsh = vi.fn((_context: SshLinkContext) => new Promise<TargetLink>(() => {}))
    const manager = new TargetManager({
      userData: '', resourcesPath: '', electronPath: '', appVersion: '1', emit: vi.fn(), createSsh,
      loadSecret: async () => ({ password: 'saved' }),
    })
    try {
      const startup = manager.connect({ ...target, direct: undefined }, {}, false, true)
      await vi.advanceTimersByTimeAsync(0)
      const context = createSsh.mock.calls[0]![0]
      for (let percent = 10; percent <= 90; percent += 10) {
        context.hooks.onState('deploying', `上传 server（0.8 MB，${percent}%）`)
        await vi.advanceTimersByTimeAsync(50_000)
      }
      expect(manager.getState(target.id)).toBe('deploying')
      await vi.advanceTimersByTimeAsync(10_000)
      await startup
      expect(manager.getState(target.id)).toBe('error')
      expect(context.signal?.aborted).toBe(true)
    } finally {
      manager.shutdown()
      vi.useRealTimers()
    }
  })

  it('手动 SSH 连接超时后释放拨号，下一次连接忽略旧通道的迟到结果', async () => {
    vi.useFakeTimers()
    const emit = vi.fn()
    const stale = new FakeLink()
    const live = new FakeLink()
    let finish!: (link: TargetLink) => void
    const createSsh = vi.fn<(context: SshLinkContext) => Promise<TargetLink>>()
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
      .mockResolvedValueOnce(live)
    const manager = new TargetManager({
      userData: '', resourcesPath: '', electronPath: '', appVersion: '1', emit, createSsh,
      loadSecret: async () => ({ password: 'saved' }),
    })
    const ssh = { ...target, direct: undefined }
    try {
      const connecting = manager.connect(ssh, {})
      await vi.advanceTimersByTimeAsync(120_000)
      expect(manager.getState(ssh.id)).toBe('connecting')

      await vi.advanceTimersByTimeAsync(60_000)
      await connecting
      expect(createSsh.mock.calls[0]?.[0].signal?.aborted).toBe(true)
      expect(emit).toHaveBeenLastCalledWith('target.state', {
        id: ssh.id, state: 'error', detail: '目标连接或 Server 更新超时，请重试',
      })

      await manager.connect(ssh, {})
      finish(stale)
      await vi.advanceTimersByTimeAsync(0)
      expect(stale.closed).toBe(true)
      expect(live.closed).toBe(false)
      expect(manager.getState(ssh.id)).toBe('ready')
    } finally {
      manager.shutdown()
      vi.useRealTimers()
    }
  })

  it('SSH 重连时回放未返回，超时后关闭通道并继续退避重试', async () => {
    vi.useFakeTimers()
    const emit = vi.fn()
    const waiting = new FakeLink()
    vi.spyOn(waiting, 'request').mockImplementation(() => new Promise(() => {}))
    const createSsh = vi.fn<(context: SshLinkContext) => Promise<TargetLink>>()
      .mockResolvedValueOnce(new FakeLink())
      .mockResolvedValueOnce(waiting)
      .mockResolvedValueOnce(new FakeLink())
    const manager = new TargetManager({
      userData: '', resourcesPath: '', electronPath: '', appVersion: '1', emit, createSsh,
      loadSecret: async () => null,
    })
    const ssh = { ...target, direct: undefined }
    try {
      await manager.connect(ssh, {})
      await manager.request(ssh.id, 'codex.open', { agent: 'pi' })
      const reconnectStartedAt = Date.now()
      createSsh.mock.calls[0]?.[0].hooks.onClose(new Error('连接已断开'))
      await vi.advanceTimersByTimeAsync(1_000)
      expect(waiting.request).toHaveBeenCalledWith('codex.attach', { agent: 'pi', sinceSeq: 0 })
      expect(manager.getState(ssh.id)).toBe('connecting')

      await vi.advanceTimersByTimeAsync(180_000)
      expect(waiting.closed).toBe(true)
      expect(emit).toHaveBeenLastCalledWith('target.state', {
        id: ssh.id, state: 'error', detail: '目标连接或 Server 更新超时，请重试', reconnectStartedAt,
      })

      await vi.advanceTimersByTimeAsync(2_000)
      expect(createSsh).toHaveBeenCalledTimes(3)
      expect(manager.getState(ssh.id)).toBe('ready')
    } finally {
      manager.shutdown()
      vi.useRealTimers()
    }
  })

  it.each([false, true])('SSH 初次部署推迟或失败后保留直连，空闲时重试（部署失败 %s）', async (deploymentFails) => {
    const resourcesPath = await mkdtemp(join(tmpdir(), 'qn-target-idle-update-'))
    const current = { pid: 2, version: '1.0.0+abcdef012345' }
    const previous = { pid: 1, version: '1.0.0+012345abcdef' }
    await mkdir(join(resourcesPath, 'server'))
    await writeFile(join(resourcesPath, 'server', 'qn-server.json'), JSON.stringify({
      version: '1.0.0', runtimeVersion: current.version, sha256: 'a'.repeat(64),
    }))
    const direct = Object.assign(new FakeLink(), { viaDirect: true as const, server: previous })
    const waitingSsh = Object.assign(new FakeLink(), { server: previous, retryUpgrade: vi.fn() })
    const updatedSsh = Object.assign(new FakeLink(), { server: current })
    let idle!: (result: object) => void
    const waiting = new Promise<object>((resolve) => { idle = resolve })
    const request = vi.spyOn(direct, 'request').mockImplementationOnce(() => waiting)
    const createSsh = vi.fn<(context: SshLinkContext) => Promise<TargetLink>>().mockResolvedValue(updatedSsh)
    if (deploymentFails) createSsh.mockRejectedValueOnce(new Error('SSH 连接暂时不可用'))
    else createSsh.mockResolvedValueOnce(waitingSsh)
    const manager = new TargetManager({
      userData: '', resourcesPath, electronPath: '', appVersion: '1', emit: vi.fn(),
      createDirect: async () => direct, createSsh, loadSecret: async () => ({ directToken: 'token' }),
    })
    try {
      await manager.connect(target, {}, false, true)
      expect(waitingSsh.closed).toBe(!deploymentFails)
      expect(manager.getState(target.id)).toBe('ready')
      expect(createSsh).toHaveBeenCalledOnce()
      expect(request.mock.calls.map(([method]) => method)).toEqual(['server.awaitIdle'])
      idle({})
      await vi.waitFor(() => expect(updatedSsh.closed).toBe(true))
      expect(direct.closed).toBe(false)
      expect(createSsh).toHaveBeenCalledTimes(2)
      expect(createSsh.mock.calls[1]?.[0].forceReplace).toBeUndefined()
      expect(createSsh.mock.calls[1]?.[0].replaceWhenIdle).toBe(true)
    } finally {
      manager.shutdown()
      await rm(resourcesPath, { recursive: true, force: true })
    }
  })

  it.each([true, false])('读取 SSH 凭据时取消，迟到的数据不会恢复连接（启动自动连接 %s）', async (startup) => {
    let finish!: (credentials: { password: string }) => void
    const pending = new Promise<{ password: string }>((resolve) => { finish = resolve })
    const createSsh = vi.fn(async () => new FakeLink())
    const manager = new TargetManager({
      userData: '', resourcesPath: '', electronPath: '', appVersion: '1', emit: vi.fn(),
      loadSecret: () => pending,
      createSsh,
    })
    const connecting = manager.connect(target, {}, false, startup)
    manager.disconnect(target.id)
    await connecting
    finish({ password: 'saved' })
    await pending
    expect(createSsh).not.toHaveBeenCalled()
    expect(manager.getState(target.id)).toBe('idle')
    manager.shutdown()
  })

  it('remoteServer 合并已保存凭据，setDirectToken 只改 directToken', async () => {
    const saved: Record<string, string> = { password: 'p' }
    const runs: unknown[] = []
    const manager = new TargetManager({
      userData: '',
      resourcesPath: '/res',
      electronPath: '',
      appVersion: '1',
      emit: () => {},
      loadSecret: async () => ({ ...saved }),
      saveSecret: async (_id, creds) => {
        for (const key of Object.keys(saved)) delete saved[key]
        Object.assign(saved, creds)
      },
      runRemote: async (ctx, commands) => {
        runs.push({ creds: ctx.credentials, res: ctx.resourcesPath, commands })
        return [{ ok: true }]
      },
      gate: { verify: async () => true, respond: () => true, close: () => {} },
    })
    expect(await manager.remoteServer(target, { passphrase: 'x' }, [['direct', 'status']])).toEqual([{ ok: true }])
    expect(runs).toEqual([{ creds: { password: 'p', passphrase: 'x' }, res: '/res', commands: [['direct', 'status']] }])
    await manager.setDirectToken('ssh-d', 'tok')
    expect(saved).toEqual({ password: 'p', directToken: 'tok' })
    await manager.setDirectToken('ssh-d', undefined)
    expect(saved).toEqual({ password: 'p' })
    manager.shutdown()
  })
})

it('makes SSH chat available during upload and ignores a late prepare after disconnect', async () => {
  const resourcesPath = await mkdtemp(join(tmpdir(), 'qn-live-deploy-'))
  const target: SshTarget = { id: 'remote', kind: 'ssh', name: 'test', host: 'h', port: 22, username: 'u', auth: { kind: 'agent' } }
  await mkdir(join(resourcesPath, 'server'))
  await writeFile(join(resourcesPath, 'server/qn-server.json'), JSON.stringify({
    version: '1.1.0', runtimeVersion: '1.1.0+abcdef012345', sha256: 'b'.repeat(64),
  }))
  let finish!: () => void
  const retryUpgrade = vi.fn(async () => true)
  const prepareUpgrade = vi.fn((signal: AbortSignal) => new Promise<{ retryUpgrade: typeof retryUpgrade }>(resolve => {
    finish = () => resolve({ retryUpgrade })
  }))
  const link = Object.assign(new FakeLink(), { server: { version: '1.0.0', pid: 11 }, prepareUpgrade })
  const { manager } = harness(() => link, { resourcesPath })
  try {
    await manager.connect(target, {})
    expect(manager.getState(target.id)).toBe('ready')
    expect(prepareUpgrade).toHaveBeenCalledOnce()
    const message = { method: 'thread/start', id: 1, params: {} }
    await manager.codexSend(target.id, message)
    expect(link.sent).toEqual([message])
    manager.disconnect(target.id)
    expect(prepareUpgrade.mock.calls[0]![0].aborted).toBe(true)
    finish()
    await Promise.resolve()
    expect(retryUpgrade).not.toHaveBeenCalled()
    expect(manager.getState(target.id)).toBe('idle')
  } finally {
    manager.shutdown()
    await rm(resourcesPath, { recursive: true, force: true })
  }
})
