import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { accountLoginMessage, type AccountStatement, type NodeEnableParams, type NodeProject, type NodeStatus } from '@qn/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import {
  accountIdOf, decodeRecoveryCode, verifyAccountSignature,
} from '../../../../../packages/server/src/account/crypto'
import { applyProjectOps } from '../../../../../packages/server/src/account/projects'
import type { DirectTarget, HubDevice, Project, SshTarget, Target } from '../../shared/backendApi'
import { portableTargets } from '../configTransfer/configFile'
import { createProjectId, readProjects, upsertProject, writeProjects } from '../projectStore'
import { BackendRouter, RouterError } from '../router'
import { loadSecret, removeSecret, type SecretCipher } from '../secretStore'
import { readTargets, removeTarget, withTargetMutation, writeTargets } from '../targetStore'
import type { AccountHubAccess, AccountTargets } from './core'
import { NodeRequestError, type NodeHttp } from './nodeClient'
import { mergeAccount } from './roster'
import { DEFAULT_MOBILE_SETTINGS, mobileDirectory, writeSettings } from '../mobile/settings'
import { AccountService } from './service'

// 密文与明文不同即可，同时核对账户密钥要求安全存储。
const cipher: SecretCipher = {
  async encrypt(text, options) {
    if (text.includes('privateKey') && !options?.requireSecureStorage) throw new Error('insecure')
    return `enc:${Buffer.from(text).toString('base64')}`
  },
  async decrypt(value) { return Buffer.from(value.slice(4), 'base64').toString() },
}

let fingerprintSeed = 0
let clock = 1_700_000_000_000

/** 一台机器上的 daemon 与节点网关。 */
class Machine {
  readonly fingerprint = (++fingerprintSeed).toString(16).padStart(64, '0')
  config: NodeEnableParams | null = null
  statements: AccountStatement[] = []
  projects: NodeProject[] = []
  prefs: unknown
  online = true
  failEnable = false
  autostart = false
  listener: ((payload: unknown) => void) | undefined
  readonly enrollReplies = new Map<string, (value: Record<string, unknown>) => void>()
  readonly calls: string[] = []
  readonly tokens = new Set<string>()
  logins = 0

  constructor(readonly hostname: string) {}

  status(): NodeStatus {
    const config = this.config
    return {
      enabled: config !== null, running: config !== null, hub: config ? 'online' : 'disabled',
      ...(config ? {
        accountId: accountIdOf(config.accountPublicKey), memberId: config.memberId, name: config.name,
        fingerprint: this.fingerprint,
      } : {}),
      autostart: this.autostart, autostartSupported: true, lan: config ? ['192.168.1.2:47391'] : [],
    }
  }

  merge(incoming: AccountStatement[]): AccountStatement[] {
    const config = this.config
    if (!config) throw new RouterError('node_disabled', 'disabled')
    const merged = mergeAccount(config.accountPublicKey, this.statements, incoming)
    this.statements = merged.statements
    if (merged.roster.revoked.includes(config.memberId)) this.config = null
    return this.statements
  }

  async handle(method: string, params: any, origin: 'ipc' | 'direct'): Promise<unknown> {
    this.calls.push(method)
    if (origin === 'direct' && !['node.status', 'node.projects.list', 'node.projects.apply'].includes(method)) {
      throw new RouterError('forbidden', 'ipc only')
    }
    switch (method) {
      case 'node.status': return this.status()
      case 'node.prepare': return { fingerprint: this.fingerprint, hostname: this.hostname, platform: 'linux' }
      case 'node.enable':
        if (this.failEnable) throw new RouterError('unavailable', 'enable failed')
        this.config = params
        this.statements = params.statements
        this.autostart = params.autostart
        return this.status()
      case 'node.disable':
        this.config = null
        this.statements = []
        return this.status()
      case 'node.autostart':
        this.autostart = params.enabled
        return this.status()
      case 'node.roster.merge': return { statements: this.merge(params.statements) }
      case 'node.prefs.put': this.prefs = params.settings; return { ok: true }
      case 'node.projects.list': return { projects: this.projects }
      case 'node.projects.apply':
        this.projects = applyProjectOps(this.projects, params.ops, origin === 'direct')
        return { projects: this.projects }
      case 'node.enroll.listen': return { ok: true }
      case 'node.enroll.reply': this.enrollReplies.get(params.id)?.(params); return { ok: true }
      default: throw new RouterError('method', method)
    }
  }
}

class Hub {
  readonly devicesById = new Map<string, HubDevice>()
  private next = 0
  failRegister = false

  access(): AccountHubAccess {
    return {
      status: () => ({ endpoint: 'hub.example.com:16003' }),
      accountHub: () => ({ host: 'hub.example.com', port: 16003, fingerprint: 'f'.repeat(64) }),
      registerNode: async ({ name, fingerprint }) => {
        if (this.failRegister) throw new Error('register failed')
        const id = `dev${++this.next}`
        const device: HubDevice = {
          id, name, fingerprint, host: `${id}.203.0.113.9.qnhub.invalid`, port: 16003,
          online: true, lastSeenAt: 0, bytes: 0,
        }
        this.devicesById.set(id, device)
        return { device, secret: randomBytes(32).toString('base64url') }
      },
      revoke: async (id) => { this.devicesById.delete(id) },
      devices: async () => [...this.devicesById.values()],
    }
  }
}

class World {
  readonly hub = new Hub()
  readonly machines: Machine[] = []
  private readonly nonces = new Set<string>()

  machine(name: string): Machine {
    const machine = new Machine(name)
    this.machines.push(machine)
    return machine
  }

  readonly http: NodeHttp = async (endpoint, call) => {
    const machine = this.machines.find((item) => item.fingerprint === endpoint.fingerprint)
    if (!machine?.online || !machine.config) throw new NodeRequestError('unreachable', 'unreachable')
    const config = machine.config
    const body = call.body as any
    const forbidden = () => new NodeRequestError('forbidden', 'forbidden', 403)
    switch (call.path) {
      case '/probe': return { account: accountIdOf(config.accountPublicKey), memberId: config.memberId }
      case '/account/challenge': {
        const nonce = randomBytes(16).toString('hex')
        this.nonces.add(nonce)
        return { nonce }
      }
      case '/account/login': {
        const merged = mergeAccount(config.accountPublicKey, machine.statements, body.statements ?? [])
        machine.merge(body.statements ?? [])
        const member = merged.roster.members.find((item) => item.id === body.memberId)
        if (merged.roster.revoked.includes(body.memberId)) {
          throw new NodeRequestError('revoked', 'account_revoked', 401)
        }
        if (!this.nonces.delete(body.nonce) || !member?.publicKey || !verifyAccountSignature(member.publicKey, accountLoginMessage({
          accountId: accountIdOf(config.accountPublicKey), fingerprint: machine.fingerprint,
          memberId: body.memberId, nonce: body.nonce,
        }), body.signature)) throw forbidden()
        const token = `bearer-${++machine.logins}`
        machine.tokens.add(token)
        return {
          token, desktopName: machine.hostname, memberId: config.memberId, accountPublicKey: config.accountPublicKey,
          statements: merged.statements, lan: ['192.168.1.2:47391'], directToken: `direct-${machine.hostname}-${machine.logins}`,
        }
      }
      case '/account/roster':
        if (!call.token || !machine.tokens.has(call.token)) throw forbidden()
        return { statements: machine.merge(body.statements), lan: ['192.168.1.2:47391'] }
      case '/account/enroll': {
        const listener = machine.listener
        if (!listener) throw forbidden()
        const id = randomBytes(8).toString('hex')
        const reply = await new Promise<any>((resolve) => {
          machine.enrollReplies.set(id, resolve)
          listener({ id, request: body })
        })
        if (!reply.ok) throw new NodeRequestError(reply.error.message, reply.error.code, 403)
        return reply.result
      }
      default: throw forbidden()
    }
  }
}

const desktops: Desktop[] = []

/** 一台电脑上的 backend：真实的 router、目标与项目存储，连接用假实现。 */
class Desktop {
  readonly router = new BackendRouter()
  readonly connected = new Set<string>()
  readonly admin = new Map<string, Machine>()
  service!: AccountService

  private constructor(readonly world: World, readonly userData: string, readonly local: Machine) {
    this.admin.set('local', local)
  }

  static async create(world: World, name: string): Promise<Desktop> {
    const desktop = new Desktop(world, await mkdtemp(join(tmpdir(), 'qn-account-')), world.machine(name))
    desktops.push(desktop)
    const { router, userData } = desktop
    router.register('target.connect', ({ id }) => desktop.connect(id))
    router.register('server.req', () => ({}))
    router.register('targets.remove', ({ id }) => withTargetMutation(userData, async (current, write) => {
      await write(removeTarget(current, id))
      await writeProjects(userData, (await readProjects(userData)).filter((project) => project.targetId !== id))
      desktop.connected.delete(id)
      router.emit('target.removed', { id })
      await removeSecret(id, { userData, cipher })
    }))
    router.onEmit((event, payload) => {
      // 本机 daemon 的加入请求经 server.evt 交给账户服务。
      if (event === 'target.state' && (payload as { id: string }).id === 'local') {
        local_listener()
      }
    })
    const local_listener = () => {
      desktop.local.listener = (payload) => desktop.service.handleEnrollRequest(payload)
    }
    const targets: AccountTargets = {
      state: (id) => desktop.connected.has(id) ? 'ready' : 'idle',
      connectionRoute: (id) => !desktop.connected.has(id) ? null : id === 'local' ? 'local' : desktop.admin.has(id) ? 'ssh' : 'lan',
      connectionOrigin: (id) => !desktop.connected.has(id) ? null : desktop.admin.has(id) ? 'ipc' : 'direct',
      request: async (id, method, params) => (await desktop.machineOf(id)).handle(method, params, desktop.admin.has(id) ? 'ipc' : 'direct'),
      requestAdmin: async (id, method, params) => {
        const machine = desktop.admin.get(id)
        if (!machine) throw new RouterError('forbidden', 'ssh only')
        return machine.handle(method, params, 'ipc')
      },
      updateTarget: () => undefined,
    }
    desktop.service = new AccountService({
      userData, cipher, router, targets, http: world.http,
      hub: async () => world.hub.access(),
      hostname: () => name,
      now: () => clock,
    }, 3_600_000)
    desktop.service.start()
    return desktop
  }

  async machineOf(id: string): Promise<Machine> {
    const admin = this.admin.get(id)
    if (admin) return admin
    const target = (await readTargets(this.userData)).find((item) => item.id === id) as DirectTarget
    return this.world.machines.find((item) => item.fingerprint === target.fingerprint)!
  }

  connect(id: string): void {
    this.connected.add(id)
    this.router.emit('target.state', { id, state: 'ready' })
  }

  async disconnect(id: string): Promise<void> {
    this.connected.delete(id)
    this.router.emit('target.state', { id, state: 'idle' })
    await this.service.idle()
  }

  async ssh(id: string, machine: Machine): Promise<void> {
    this.admin.set(id, machine)
    const target: SshTarget = {
      id, kind: 'ssh', name: machine.hostname, host: machine.hostname, port: 22, username: 'u', auth: { kind: 'agent' },
    }
    await writeTargets(this.userData, [...await readTargets(this.userData), target])
    this.connect(id)
    await this.service.idle()
  }

  async addProject(targetId: string, path: string, trusted = true): Promise<void> {
    const projects = await readProjects(this.userData)
    await writeProjects(this.userData, upsertProject(projects, { targetId, path, trusted }, createProjectId()).projects)
    await this.service.idle()
  }

  async projects(targetId: string): Promise<Project[]> {
    return (await readProjects(this.userData)).filter((project) => project.targetId === targetId)
  }

  async autoTargets(): Promise<DirectTarget[]> {
    return (await readTargets(this.userData)).filter((target: Target): target is DirectTarget => target.kind === 'direct' && !!target.node)
  }
}

afterEach(async () => {
  for (const desktop of desktops.splice(0)) {
    desktop.service.dispose()
    await desktop.service.idle()
    await rm(desktop.userData, { recursive: true, force: true })
  }
})

async function manager(world = new World()) {
  const desktop = await Desktop.create(world, 'office')
  await desktop.service.create(true)
  await desktop.service.idle()
  return { world, desktop }
}

async function joined() {
  const { world, desktop } = await manager()
  const laptop = await Desktop.create(world, 'laptop')
  const { link } = await desktop.service.invite()
  await laptop.service.join(link)
  await laptop.service.idle()
  await desktop.service.idle()
  return { world, desktop, laptop, link }
}

describe('账户服务', () => {
  it('创建账户：本机启用为节点，登记一次 Hub 设备，密钥加密保存', async () => {
    const { world, desktop } = await manager()
    const status = await desktop.service.status()
    expect(status.state).toBe('manager')
    expect(status.hubEndpoint).toBe('hub.example.com:16003')
    expect(status.machines).toMatchObject([{ name: 'office', local: true, targetId: 'local', online: true, autostart: true }])
    expect(status.clients).toMatchObject([{ kind: 'desktop', self: true }])
    expect(status.candidates).toEqual([])
    expect(status.pendingSync).toBe(0)
    expect(world.hub.devicesById.size).toBe(1)
    const stored = await readFile(join(desktop.userData, 'account', 'keys.secrets'), 'utf8')
    expect(stored.startsWith('enc:')).toBe(true)
    expect(JSON.stringify(status)).not.toContain('privateKey')
    await expect(desktop.service.create()).rejects.toThrow('已经在账户中')
  })

  it('节点启用失败时回滚 Hub 登记且不留下账户', async () => {
    const world = new World()
    const desktop = await Desktop.create(world, 'office')
    desktop.local.failEnable = true
    await expect(desktop.service.create()).rejects.toThrow('enable failed')
    expect(world.hub.devicesById.size).toBe(0)
    expect((await desktop.service.status()).state).toBe('none')
  })

  it('添加 SSH 机器：登记与启用失败都回滚', async () => {
    const { world, desktop } = await manager()
    const server = world.machine('build')
    await desktop.ssh('ssh-1', server)
    expect((await desktop.service.status()).candidates).toMatchObject([{ targetId: 'ssh-1', connected: true }])

    world.hub.failRegister = true
    await expect(desktop.service.addMachine('ssh-1')).rejects.toThrow('register failed')
    world.hub.failRegister = false
    server.failEnable = true
    await expect(desktop.service.addMachine('ssh-1')).rejects.toThrow('enable failed')
    expect(world.hub.devicesById.size).toBe(1)
    expect((await desktop.service.status()).machines).toHaveLength(1)

    server.failEnable = false
    await desktop.service.addMachine('ssh-1', true)
    await desktop.service.idle()
    const status = await desktop.service.status()
    expect(status.machines.map((item) => [item.name, item.targetId])).toEqual(expect.arrayContaining([['build', 'ssh-1'], ['office', 'local']]))
    expect(status.candidates).toEqual([])
    expect(status.pendingSync).toBe(0)
    expect(await desktop.autoTargets()).toEqual([])
    expect(server.prefs).toMatchObject({ general: expect.anything(), terminalEnabled: false })

    // 手机终端开关改动后立即下发到全部节点。
    await writeSettings(mobileDirectory(desktop.userData), { ...DEFAULT_MOBILE_SETTINGS, terminalEnabled: true })
    await desktop.service.idle()
    expect(server.prefs).toMatchObject({ terminalEnabled: true })
    expect(desktop.local.prefs).toMatchObject({ terminalEnabled: true })
  })

  it('加入链接单次有效且会过期', async () => {
    const { world, desktop, link } = await joined()
    expect((await desktop.service.status()).clients).toHaveLength(2)
    const third = await Desktop.create(world, 'third')
    await expect(third.service.join(link)).rejects.toThrow('加入码无效或已过期')
    const next = await desktop.service.invite()
    clock += 6 * 60_000
    await expect(third.service.join(next.link)).rejects.toThrow('加入码无效或已过期')
    expect((await third.service.status()).state).toBe('none')
    expect(world.hub.devicesById.size).toBe(2)
  })

  it('加入后两台电脑各自看到对方的节点并自动生成连接', async () => {
    const { desktop, laptop } = await joined()
    const status = await laptop.service.status()
    expect(status.state).toBe('member')
    expect(status.machines.map((item) => item.name).sort()).toEqual(['laptop', 'office'])
    const [auto] = await laptop.autoTargets()
    expect(auto).toMatchObject({ name: 'office', fingerprint: desktop.local.fingerprint })
    expect(await desktop.autoTargets()).toMatchObject([{ name: 'laptop' }])
    await expect(laptop.service.recoveryCode()).rejects.toThrow('只有管理电脑')
    // 账户节点不随配置导出。
    expect(portableTargets(await readTargets(laptop.userData))).toEqual([])
  })

  it('节点登录取得直连令牌，再次同步沿用访问令牌', async () => {
    const { desktop, laptop } = await joined()
    const [auto] = await laptop.autoTargets()
    const token = await laptop.service.nodeAuth(auto!)
    expect(token.startsWith('direct-office-')).toBe(true)
    expect((await loadSecret(auto!.id, { userData: laptop.userData, cipher }))?.token).toBe(token)
    expect((await laptop.autoTargets())[0]?.node?.lan).toEqual(['192.168.1.2:47391'])
    const logins = desktop.local.logins
    await laptop.service.refresh()
    await laptop.service.refresh()
    expect(desktop.local.logins).toBe(logins)
    desktop.local.tokens.clear()
    await laptop.service.refresh()
    expect(desktop.local.logins).toBe(logins + 1)
  })

  it('项目在两台电脑间归位，直连端看到的项目默认不信任', async () => {
    const { desktop, laptop } = await joined()
    await desktop.addProject('local', '/work/app')
    expect(desktop.local.projects).toMatchObject([{ path: '/work/app', trusted: true }])
    const [auto] = await laptop.autoTargets()
    laptop.connect(auto!.id)
    await laptop.service.idle()
    expect(await laptop.projects(auto!.id)).toMatchObject([{ path: '/work/app', trusted: false }])

    await laptop.addProject(auto!.id, '/work/other')
    expect(desktop.local.projects.map((item) => [item.path, item.trusted])).toEqual([['/work/app', true], ['/work/other', false]])
    desktop.router.emit('server.evt', { targetId: 'local', name: 'node.projects.changed', payload: {} })
    await desktop.service.idle()
    expect((await desktop.projects('local')).map((item) => item.path).sort()).toEqual(['/work/app', '/work/other'])

    await writeProjects(laptop.userData, (await readProjects(laptop.userData)).filter((item) => item.path !== '/work/app'))
    await laptop.service.idle()
    expect(desktop.local.projects.map((item) => item.path)).toEqual(['/work/other'])
    desktop.router.emit('server.evt', { targetId: 'local', name: 'node.projects.changed', payload: {} })
    await desktop.service.idle()
    expect((await desktop.projects('local')).map((item) => item.path)).toEqual(['/work/other'])
  })

  it('本机项目列表损坏时从节点恢复，不把丢失当成删除', async () => {
    const { desktop } = await joined()
    await desktop.addProject('local', '/work/app')
    await writeFile(join(desktop.userData, 'projects.json'), '{broken')
    desktop.router.emit('server.evt', { targetId: 'local', name: 'node.projects.changed', payload: {} })
    await desktop.service.idle()
    expect(desktop.local.projects.map((item) => item.path)).toEqual(['/work/app'])
    expect((await desktop.projects('local')).map((item) => item.path)).toEqual(['/work/app'])
  })

  it('认出 SSH 连接是同一台机器后去掉自动添加的那份，删掉 SSH 连接后再出现', async () => {
    const { world, desktop, laptop } = await joined()
    const server = world.machine('build')
    await desktop.ssh('ssh-1', server)
    await desktop.service.addMachine('ssh-1')
    await desktop.service.idle()
    await laptop.service.refresh()
    await laptop.service.idle()
    // 名单经节点转交：管理电脑推给 build，laptop 再从 office 收回。
    await desktop.service.refresh()
    await laptop.service.refresh()
    await laptop.service.idle()
    expect((await laptop.autoTargets()).map((item) => item.name).sort()).toEqual(['build', 'office'])
    await laptop.ssh('ssh-2', server)
    expect((await laptop.autoTargets()).map((item) => item.name)).toEqual(['office'])
    expect((await laptop.service.status()).machines.find((item) => item.name === 'build')?.targetId).toBe('ssh-2')
    await laptop.router.invoke('targets.remove', { id: 'ssh-2' })
    laptop.admin.delete('ssh-2')
    await laptop.service.idle()
    expect((await laptop.autoTargets()).map((item) => item.name).sort()).toEqual(['build', 'office'])
  })

  it('离线机器稍后补齐名单', async () => {
    const { world, desktop } = await manager()
    const server = world.machine('build')
    await desktop.ssh('ssh-1', server)
    await desktop.service.addMachine('ssh-1')
    await desktop.service.idle()
    await desktop.disconnect('ssh-1')
    server.online = false
    const laptop = await Desktop.create(world, 'laptop')
    await laptop.service.join((await desktop.service.invite()).link)
    await laptop.service.idle()
    await desktop.service.idle()
    expect((await desktop.service.status()).pendingSync).toBeGreaterThan(0)
    server.online = true
    await desktop.service.refresh()
    await desktop.service.idle()
    expect((await desktop.service.status()).pendingSync).toBe(0)
    expect(mergeAccount(server.config!.accountPublicKey, server.statements).roster.members).toHaveLength(5)
  })

  it('移除节点：签发撤销、撤销 Hub 设备、停用目标节点并去掉连接', async () => {
    const { world, desktop, laptop } = await joined()
    const node = (await desktop.service.status()).machines.find((item) => item.name === 'laptop')!
    await desktop.service.removeMember(node.memberId)
    await desktop.service.idle()
    expect(laptop.local.config).toBeNull()
    expect(world.hub.devicesById.size).toBe(1)
    expect((await desktop.service.status()).machines.map((item) => item.name)).toEqual(['office'])
    expect(await desktop.autoTargets()).toEqual([])
  })

  it('被别处移除的电脑清掉账户数据和自动连接', async () => {
    const { desktop, laptop } = await joined()
    const self = (await laptop.service.status()).clients.find((item) => item.self)!
    await desktop.service.removeMember(self.memberId)
    await desktop.service.idle()
    // 本机节点收到过撤销声明，电脑端在下次本机就绪时读到。
    await laptop.disconnect('local')
    laptop.connect('local')
    await laptop.service.idle()
    expect((await laptop.service.status()).state).toBe('none')
    expect(await laptop.autoTargets()).toEqual([])
    expect(laptop.local.config).toBeNull()
  })

  it('节点称本机已移除时只提示，不删除本机数据', async () => {
    const { world, desktop, laptop } = await joined()
    const self = (await laptop.service.status()).clients.find((item) => item.self)!
    const node = (await desktop.service.status()).machines.find((item) => item.name === 'laptop')!
    await desktop.service.removeMember(node.memberId)
    await desktop.service.removeMember(self.memberId)
    await desktop.service.idle()
    expect(world.hub.devicesById.size).toBe(1)
    const [auto] = await laptop.autoTargets()
    await expect(laptop.service.nodeAuth(auto!)).rejects.toThrow()
    const status = await laptop.service.status()
    expect(status.state).toBe('member')
    expect(status.error).toContain('已从账户中移除')
  })

  it('离开账户后停用节点、删除密钥与自动连接', async () => {
    const { world, desktop, laptop } = await joined()
    await laptop.service.leave()
    await laptop.service.idle()
    await desktop.service.idle()
    expect((await laptop.service.status()).state).toBe('none')
    expect(await laptop.autoTargets()).toEqual([])
    expect(laptop.local.config).toBeNull()
    expect(world.hub.devicesById.size).toBe(1)
    await expect(readFile(join(laptop.userData, 'account', 'keys.secrets'))).rejects.toThrow()

    await desktop.service.leave()
    await desktop.service.idle()
    expect(world.hub.devicesById.size).toBe(0)
    expect(await desktop.autoTargets()).toEqual([])
  })

  it('恢复码导入后成为管理电脑，并从节点收回名单', async () => {
    const { world, desktop } = await manager()
    const { code } = await desktop.service.recoveryCode()
    expect(decodeRecoveryCode(code)).not.toBeNull()
    const spare = await Desktop.create(world, 'spare')
    await spare.service.join(code)
    await spare.service.idle()
    const status = await spare.service.status()
    expect(status.state).toBe('manager')
    expect(status.machines.map((item) => item.name).sort()).toEqual(['office', 'spare'])
    expect(await spare.autoTargets()).toMatchObject([{ name: 'office' }])
    await expect((await Desktop.create(world, 'bad')).service.join('qnacct1-xxxx')).rejects.toThrow('恢复码无效')
  })
})
