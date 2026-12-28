import { createHmac, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { accountLoginMessage, type AccountStatement, type NodeEnableParams, type NodeProject, type NodeStatus } from '@qn/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  accountIdOf, decodeRecoveryCode, generateAccountKeyPair, signAccountStatement, verifyAccountSignature,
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
import { AccountStore } from './store'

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
  /** 与真实 daemon 一致：自己被撤销后停用，但保留配置和名单供本机电脑读取。 */
  revoked = false
  statements: AccountStatement[] = []
  projects: NodeProject[] = []
  removedByMobile: string[] = []
  /** 已经从磁盘删掉的目录 */
  readonly deleted = new Set<string>()
  prefs: unknown
  online = true
  /** 账户互联之前的版本，没有 node.* 方法。 */
  legacy = false
  failEnable = false
  autostart = false
  listener: ((payload: unknown) => void) | undefined
  readonly enrollReplies = new Map<string, (value: Record<string, unknown>) => void>()
  readonly calls: string[] = []
  /** 访问令牌 → 成员 id */
  readonly tokens = new Map<string, string>()
  logins = 0

  constructor(readonly hostname: string) {}

  status(): NodeStatus {
    const config = this.config
    return {
      enabled: config !== null && !this.revoked, running: config !== null && !this.revoked, hub: this.revoked ? 'revoked' : config ? 'online' : 'disabled',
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
    if (merged.roster.revoked.includes(config.memberId)) this.revoked = true
    return this.statements
  }

  async handle(method: string, params: any, origin: 'ipc' | 'direct'): Promise<unknown> {
    this.calls.push(method)
    if (this.legacy) throw new RouterError('method', `未知方法: ${method}`)
    if (origin === 'direct' && !['node.status', 'node.projects.list', 'node.projects.apply', 'fs.stat'].includes(method)) {
      throw new RouterError('forbidden', 'ipc only')
    }
    switch (method) {
      case 'node.status': return this.status()
      case 'node.prepare': return { fingerprint: this.fingerprint, hostname: this.hostname, platform: 'linux' }
      case 'node.enable':
        if (this.failEnable) throw new RouterError('unavailable', 'enable failed')
        this.config = params
        this.revoked = false
        this.statements = params.statements
        this.autostart = params.autostart
        return this.status()
      case 'node.disable':
        this.config = null
        this.revoked = false
        this.statements = []
        return this.status()
      case 'node.autostart':
        this.autostart = params.enabled
        return this.status()
      case 'node.roster.merge': return { statements: this.merge(params.statements) }
      case 'node.prefs.put': this.prefs = params.settings; return { ok: true }
      case 'node.projects.list': return { projects: this.projects, removedByMobile: this.removedByMobile }
      case 'node.projects.apply':
        this.projects = applyProjectOps(this.projects, params.ops, origin === 'direct')
        return { projects: this.projects }
      case 'fs.stat':
        if (this.deleted.has(params.path)) throw new RouterError('not_found', 'ENOENT')
        return { path: params.path, kind: 'dir', size: 0, mtimeMs: 0 }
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
      loginProof: (message) => createHmac('sha256', 'hub-key').update(message).digest('base64url'),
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
    if (!machine?.online || !machine.config || machine.revoked) throw new NodeRequestError('unreachable', 'unreachable')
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
        machine.tokens.set(token, body.memberId)
        return {
          token, desktopName: machine.hostname, memberId: config.memberId, accountPublicKey: config.accountPublicKey,
          statements: merged.statements, lan: ['192.168.1.2:47391'], directToken: `direct-${machine.hostname}-${machine.logins}`,
        }
      }
      case '/account/roster':
        if (!call.token || !machine.tokens.has(call.token)) throw forbidden()
        return { statements: machine.merge(body.statements), lan: ['192.168.1.2:47391'] }
      case '/account/key':
      case '/account/request':
      case '/account/enroll': {
        const memberId = machine.tokens.get(call.token ?? '')
        if (call.path === '/account/key' && !memberId) throw new NodeRequestError('unauthorized', 'unauthorized', 401)
        const request = memberId ? { kind: 'key', memberId } : body
        const listener = machine.listener
        if (!listener) throw forbidden()
        const id = randomBytes(8).toString('hex')
        const reply = await new Promise<any>((resolve) => {
          machine.enrollReplies.set(id, resolve)
          listener({ id, request })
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
  readonly accelerated = new Set<string>()
  /** 手机网关里的配对记录：id → 配对时间 */
  readonly pairings = new Map<string, number>()
  failUnpair = false
  /** 本机手机网关在 Hub 上的设备 id */
  shareDeviceId: string | undefined
  hubSignedIn = true
  /** 登录的是另一个 Hub 账号 */
  hubKey: string | undefined
  service!: AccountService
  restart!: () => Promise<void>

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
      connectLocal: async () => { await router.invoke('target.connect', { id: 'local' }) },
      closeInternal: () => undefined,
      state: (id) => desktop.connected.has(id) ? 'ready' : 'idle',
      connectionRoute: (id) => !desktop.connected.has(id) ? null : id === 'local' ? 'local' : desktop.admin.has(id) ? 'ssh' : 'lan',
      connectionOrigin: (id) => !desktop.connected.has(id) ? null : desktop.accelerated.has(id) ? 'accelerated' : desktop.admin.has(id) ? 'ipc' : 'direct',
      request: async (id, method, params) => (await desktop.machineOf(id)).handle(method, params,
        desktop.admin.has(id) && !desktop.accelerated.has(id) ? 'ipc' : 'direct'),
      requestAdmin: async (id, method, params) => {
        const machine = desktop.admin.get(id)
        if (!machine) throw new RouterError('forbidden', 'ssh only')
        return machine.handle(method, params, 'ipc')
      },
      updateTarget: () => undefined,
    }
    const start = () => {
      desktop.service = new AccountService({
        userData, cipher, router, targets, http: world.http,
        hub: async () => {
          const access = world.hub.access()
          const deviceId = desktop.shareDeviceId
          if (!desktop.hubSignedIn) {
            const signedOut = async () => { throw new Error('not signed in') }
            return { status: () => ({}), accountHub: () => undefined, loginProof: () => undefined, registerNode: signedOut, revoke: signedOut, devices: signedOut }
          }
          const key = desktop.hubKey
          return { ...access, ...(key ? { loginProof: (message: string) => createHmac('sha256', key).update(message).digest('base64url') } : {}), status: () => ({ ...access.status(), ...(deviceId ? { deviceId } : {}) }) }
        },
        pairings: {
          pairedAt: async (id) => desktop.pairings.get(id) ?? null,
          revoke: async (id) => {
            if (desktop.failUnpair) throw new Error('unpair failed')
            desktop.pairings.delete(id)
          },
        },
        hostname: () => name,
        now: () => clock,
        joinPollMs: 5,
      }, 3_600_000)
      desktop.service.start()
    }
    desktop.restart = async () => {
      desktop.service.dispose()
      await desktop.service.idle()
      start()
      await desktop.service.idle()
    }
    start()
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

  async ssh(id: string, machine: Machine, name = machine.hostname): Promise<void> {
    this.admin.set(id, machine)
    const target: SshTarget = {
      id, kind: 'ssh', name, host: machine.hostname, port: 22, username: 'u', auth: { kind: 'agent' },
    }
    await writeTargets(this.userData, [...await readTargets(this.userData), target])
    this.connect(id)
    await this.service.idle()
  }

  async renameSsh(id: string, name: string): Promise<void> {
    await withTargetMutation(this.userData, (targets, write) =>
      write(targets.map((target) => target.id === id ? { ...target, name } : target)))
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

async function office(world = new World()) {
  const desktop = await Desktop.create(world, 'office')
  await desktop.service.create(true)
  await desktop.service.idle()
  return { world, desktop }
}

async function joined() {
  const { world, desktop } = await office()
  const laptop = await Desktop.create(world, 'laptop')
  const { link } = await desktop.service.invite()
  await laptop.service.join(link)
  await laptop.service.idle()
  await desktop.service.idle()
  return { world, desktop, laptop, link }
}

/** 早先版本加入的电脑：在账户里，但没有拿到账户密钥。 */
async function withoutKey(desktop: Desktop): Promise<void> {
  desktop.service.dispose()
  await desktop.service.idle()
  const file = join(desktop.userData, 'account', 'keys.secrets')
  const { privateKey: _none, ...keys } = JSON.parse(await cipher.decrypt(await readFile(file, 'utf8')))
  await writeFile(file, await cipher.encrypt(JSON.stringify(keys), { requireSecureStorage: true }))
  await desktop.restart()
}

describe('账户服务', () => {
  it('创建账户：本机启用为节点，登记一次 Hub 设备，密钥加密保存', async () => {
    const { world, desktop } = await office()
    const status = await desktop.service.status()
    expect(status.state).toBe('ready')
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

  it('旧版 Server 不支持账户互联时提示更新，且不登记 Hub 设备', async () => {
    const { world, desktop } = await office()
    const server = world.machine('build')
    server.legacy = true
    await desktop.ssh('ssh-1', server)
    await expect(desktop.service.addMachine('ssh-1')).rejects.toThrow('请强制更新 Server 后重试')
    expect(world.hub.devicesById.size).toBe(1)
    server.legacy = false
    await desktop.service.addMachine('ssh-1')
    expect((await desktop.service.status()).candidates).toEqual([])
  })

  it('添加 SSH 机器：登记与启用失败都回滚', async () => {
    const { world, desktop } = await office()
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

  it('SSH 目标走直连加速时，电脑端修改旧项目的信任后通过 SSH 写入节点', async () => {
    const { world, desktop } = await office()
    const server = world.machine('build')
    const targetId = 'ssh-1'
    await desktop.ssh(targetId, server)
    await desktop.service.addMachine(targetId)
    await desktop.addProject(targetId, '/work/old', false)
    expect(server.projects[0]?.trusted).toBe(false)
    const [before] = await desktop.projects(targetId)
    desktop.accelerated.add(targetId)
    await desktop.addProject(targetId, '/work/old', true)
    expect(server.projects[0]?.trusted).toBe(true)
    expect(await desktop.projects(targetId)).toMatchObject([{ id: before!.id, trusted: true }])
  })

  it('多电脑账户中，手机在独立 SSH 节点新增和信任项目只同步到登记电脑，撤销仍能经 SSH 写回', async () => {
    const { world, desktop, laptop } = await joined()
    const server = world.machine('WinDev')
    const targetId = 'ssh-1'
    await desktop.ssh(targetId, server)
    await desktop.service.addMachine(targetId)
    await desktop.service.idle()
    await laptop.service.refresh()
    await laptop.ssh(targetId, server)
    desktop.accelerated.add(targetId)
    const notify = async () => {
      for (const client of [desktop, laptop]) {
        client.router.emit('server.evt', { targetId, name: 'node.projects.changed', payload: {} })
        await client.service.idle()
      }
    }
    const path = 'D:\\code\\X-Net'
    server.projects = [{ id: 'phone', path, name: 'X-Net', trusted: false, addedFromMobile: true, lastOpenedAt: 1 }]
    await notify()
    const [saved] = await desktop.projects(targetId)
    expect(saved).toMatchObject({ path, trusted: false })
    expect(await laptop.projects(targetId)).toEqual([])
    await laptop.addProject(targetId, path, false)
    server.projects[0] = { ...server.projects[0]!, trusted: true, trustedFromMobile: true }
    await notify()
    expect(await desktop.projects(targetId)).toMatchObject([{ id: saved!.id, trusted: true }])
    expect(await laptop.projects(targetId)).toMatchObject([{ path, trusted: false }])
    await desktop.addProject(targetId, path, false)
    expect(server.projects).toMatchObject([{ id: 'phone', trusted: false }])
    await notify()
    expect(await desktop.projects(targetId)).toMatchObject([{ id: saved!.id, trusted: false }])
  })

  it('SSH 加入前后同名，连接改名同步到手机名单，手动设备名优先且重启后保留', async () => {
    const { world, desktop } = await office()
    const server = world.machine('localhost')
    await desktop.ssh('ssh-1', server, '构建机')
    expect((await desktop.service.status()).candidates[0]?.name).toBe('构建机')
    const added = await desktop.service.addMachine('ssh-1')
    await desktop.service.idle()
    const machine = added.machines.find((item) => item.targetId === 'ssh-1')!
    expect(machine.name).toBe('构建机')
    const rosterName = () => mergeAccount(server.config!.accountPublicKey, server.statements).roster.members
      .find((item) => item.id === machine.memberId)?.name
    expect(rosterName()).toBe('构建机')
    await desktop.renameSsh('ssh-1', '构建机二号')
    expect(rosterName()).toBe('构建机二号')
    await desktop.renameSsh('ssh-1', '构建机三号')
    expect(rosterName()).toBe('构建机三号')
    await desktop.service.rename(machine.memberId, '自定义设备名')
    await desktop.service.idle()
    await desktop.renameSsh('ssh-1', '新连接名')
    await desktop.restart()
    expect((await desktop.service.status()).machines.find((item) => !item.local)?.name).toBe('自定义设备名')
    expect(rosterName()).toBe('自定义设备名')
    expect((await readTargets(desktop.userData)).find((item) => item.id === 'ssh-1')?.name).toBe('新连接名')
  })

  it.each([false, true])('旧名单启动时只修正默认主机名，旧版已手动改名=%s', async (manual) => {
    const { world, desktop } = await office()
    const server = world.machine('localhost')
    await desktop.ssh('ssh-1', server, '构建机')
    await desktop.service.addMachine('ssh-1')
    await desktop.service.idle()
    desktop.service.dispose()
    const store = new AccountStore(desktop.userData, cipher)
    const keys = (await store.readKeys())!
    const memberId = server.config!.memberId
    const { roster } = mergeAccount(keys.publicKey, server.statements)
    const { nameSource: _source, ...node } = roster.members.find((item) => item.id === memberId)!
    const legacy = signAccountStatement(keys.privateKey!, {
      v: 1, account: accountIdOf(keys.publicKey), type: 'member',
      member: { ...node, name: manual ? '旧设备名' : server.hostname, seq: node.addedAt + Number(manual) },
    })
    const state = await store.updateState((draft) => {
      draft.statements = draft.statements.map((item) => JSON.parse(item.payload).member?.id === memberId ? legacy : item)
    })
    server.statements = desktop.local.statements = state.statements
    await desktop.restart()
    const expected = manual ? '旧设备名' : '构建机'
    expect((await desktop.service.status()).machines.find((item) => !item.local)?.name).toBe(expected)
    expect(mergeAccount(keys.publicKey, server.statements).roster.members.find((item) => item.id === memberId)?.name).toBe(expected)
  })

  it('同一台机器在不同电脑上可用不同的 SSH 名称，另一台电脑手动改名后两端都沿用', async () => {
    const { world, desktop, laptop } = await joined()
    const server = world.machine('localhost')
    await desktop.ssh('ssh-1', server, '编译机')
    await desktop.service.addMachine('ssh-1')
    await desktop.service.idle()
    await laptop.service.refresh()
    await laptop.service.idle()
    expect((await laptop.autoTargets()).map((item) => item.name)).toContain('编译机')
    await laptop.ssh('ssh-2', server, '笔记本上的连接')
    const node = (await laptop.service.status()).machines.find((item) => item.targetId === 'ssh-2')!
    expect(node.name).toBe('笔记本上的连接')
    await desktop.service.refresh()
    expect((await desktop.service.status()).machines.find((item) => item.memberId === node.memberId)?.name).toBe('编译机')
    await laptop.service.rename(node.memberId, '统一设备名')
    await laptop.service.idle()
    await desktop.service.refresh()
    await desktop.renameSsh('ssh-1', '其他名称')
    for (const client of [desktop, laptop]) {
      expect((await client.service.status()).machines.find((item) => item.memberId === node.memberId)?.name).toBe('统一设备名')
    }
  })

  it('加入链接单次有效且会过期', async () => {
    const { world, desktop, link } = await joined()
    expect((await desktop.service.status()).clients).toHaveLength(2)
    const third = await Desktop.create(world, 'third')
    await expect(third.service.join(link)).rejects.toThrow('加入码无效或已过期')
    const next = await desktop.service.invite()
    // 没用过的链接再次打开页面时不变，重启后仍然有效。
    expect((await desktop.service.invite()).link).toBe(next.link)
    await desktop.restart()
    expect((await desktop.service.invite()).link).toBe(next.link)
    clock += 24 * 60 * 60_000 + 1
    await expect(third.service.join(next.link)).rejects.toThrow('加入码无效或已过期')
    const renewed = await desktop.service.invite()
    expect((await desktop.service.invite(true)).link).not.toBe(renewed.link)
    await expect(third.service.join(renewed.link)).rejects.toThrow('加入码无效或已过期')
    expect((await third.service.status()).state).toBe('none')
    expect(world.hub.devicesById.size).toBe(2)
  })

  it('手机用加入链接加入时拿不到账户密钥', async () => {
    const { world, desktop } = await office()
    const code = new URL((await desktop.service.invite()).link).searchParams.get('code')
    const enroll = (kind: string) => world.http({ fingerprint: desktop.local.fingerprint, routes: [] },
      { method: 'POST', path: '/account/enroll', body: { code, kind, name: 'x', publicKey: phoneKey() } })
    const result = await enroll('phone')
    expect(result).toHaveProperty('memberId')
    expect(result).not.toHaveProperty('accountPrivateKey')
  })

  it('加入后两台电脑各自看到对方的节点并自动生成连接，权限相同', async () => {
    const { desktop, laptop } = await joined()
    const status = await laptop.service.status()
    expect(status.state).toBe('ready')
    expect(status.machines.map((item) => item.name).sort()).toEqual(['laptop', 'office'])
    const [auto] = await laptop.autoTargets()
    expect(auto).toMatchObject({ name: 'office', fingerprint: desktop.local.fingerprint })
    expect(await desktop.autoTargets()).toMatchObject([{ name: 'laptop' }])
    expect(await laptop.service.recoveryCode()).toEqual(await desktop.service.recoveryCode())
    const stored = await readFile(join(laptop.userData, 'account', 'keys.secrets'), 'utf8')
    expect(stored.startsWith('enc:')).toBe(true)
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
    // 刚加入时先列出来，由用户选择。
    const office = async () => (await laptop.service.status()).machines.find((item) => item.targetId === auto!.id)!
    expect(await laptop.projects(auto!.id)).toEqual([])
    expect((await office()).projects).toEqual({ available: [{ path: '/work/app', name: 'app' }] })
    await laptop.service.chooseProjects((await office()).memberId, { syncAll: true })
    expect((await office()).projects).toEqual({ available: [] })
    expect(await laptop.projects(auto!.id)).toMatchObject([{ path: '/work/app', trusted: false }])

    await laptop.addProject(auto!.id, '/work/other')
    expect(desktop.local.projects.map((item) => [item.path, item.trusted])).toEqual([['/work/app', true], ['/work/other', false]])
    desktop.router.emit('server.evt', { targetId: 'local', name: 'node.projects.changed', payload: {} })
    await desktop.service.idle()
    expect((await desktop.projects('local')).map((item) => item.path).sort()).toEqual(['/work/app', '/work/other'])

    await writeProjects(laptop.userData, (await readProjects(laptop.userData)).filter((item) => item.path !== '/work/app'))
    await laptop.service.idle()
    // 只从这台电脑消失，那边和节点表都不变，也不停掉那边的定时任务。
    expect(desktop.local.projects.map((item) => item.path)).toEqual(['/work/app', '/work/other'])
    expect((await office()).projects?.available).toEqual([{ path: '/work/app', name: 'app' }])
    laptop.router.emit('server.evt', { targetId: auto!.id, name: 'node.projects.changed', payload: {} })
    await laptop.service.idle()
    expect((await laptop.projects(auto!.id)).map((item) => item.path)).toEqual(['/work/other'])
    await laptop.service.chooseProjects((await office()).memberId, { add: ['/work/app'] })
    expect((await laptop.projects(auto!.id)).map((item) => item.path).sort()).toEqual(['/work/app', '/work/other'])

    // 公司移除后家里继续用，目录也删掉时才一起去掉。
    const leave = async (path: string) => {
      await writeProjects(desktop.userData, (await readProjects(desktop.userData)).filter((item) => item.path !== path))
      await desktop.service.idle()
      laptop.router.emit('server.evt', { targetId: auto!.id, name: 'node.projects.changed', payload: {} })
      await laptop.service.idle()
    }
    await leave('/work/app')
    expect(desktop.local.projects.map((item) => item.path)).toEqual(['/work/other'])
    expect(await laptop.projects(auto!.id)).toHaveLength(2)
    desktop.local.deleted.add('/work/other')
    await leave('/work/other')
    expect((await laptop.projects(auto!.id)).map((item) => item.path)).toEqual(['/work/app'])
  })

  it('所属电脑收到节点的项目变更事件后，同步手机新增的项目及信任', async () => {
    const { desktop, laptop } = await joined()
    const [auto] = await laptop.autoTargets()
    laptop.connect(auto!.id)
    await laptop.service.idle()
    const events = vi.fn()
    const stop = desktop.router.onEmit(events)
    try {
      desktop.local.projects.push({ id: 'phone', path: '/work/phone', name: 'phone', trusted: true, addedFromMobile: true, lastOpenedAt: 1 })
      desktop.router.emit('server.evt', { targetId: 'local', name: 'node.projects.changed', payload: {} })
      laptop.router.emit('server.evt', { targetId: auto!.id, name: 'node.projects.changed', payload: {} })
      await Promise.all([desktop.service.idle(), laptop.service.idle()])
      expect(await desktop.projects('local')).toMatchObject([{ path: '/work/phone', trusted: true }])
      expect(events).toHaveBeenCalledWith('projects.changed', { targetId: 'local' })
      expect(await laptop.projects(auto!.id)).toEqual([])
    } finally {
      stop()
    }
  })

  it('手机移除节点项目后所属电脑不会补回，其他电脑保留自己的项目', async () => {
    const { desktop, laptop } = await joined()
    await desktop.addProject('local', '/work/app')
    const [auto] = await laptop.autoTargets()
    laptop.connect(auto!.id)
    await laptop.service.idle()
    const machine = (await laptop.service.status()).machines.find((item) => item.targetId === auto!.id)!
    await laptop.service.chooseProjects(machine.memberId, { add: ['/work/app'] })
    desktop.local.projects = []
    desktop.local.removedByMobile = ['/work/app']
    for (const [client, targetId] of [[desktop, 'local'], [laptop, auto!.id]] as const) {
      client.router.emit('server.evt', { targetId, name: 'node.projects.changed', payload: {} })
      await client.service.idle()
    }
    expect(await desktop.projects('local')).toEqual([])
    expect(desktop.local.projects).toEqual([])
    expect(await laptop.projects(auto!.id)).toMatchObject([{ path: '/work/app' }])
  })

  it('同步全部只补齐所选设备的最新项目，后续自动更新已有项目，新增项目等下次点击', async () => {
    const { desktop, laptop } = await joined()
    const [target] = await laptop.autoTargets()
    const id = target!.id
    const memberId = target!.node!.memberId
    laptop.connect(id)
    await laptop.service.idle()
    // 首次连接时列表为空，后续也不能切回自动添加。
    await desktop.addProject('local', '/work/app')
    await laptop.service.refresh()
    expect(await laptop.projects(id)).toEqual([])

    // 本机尚未收到事件时也要读取节点最新列表。
    await desktop.addProject('local', '/work/api')
    await laptop.addProject('local', '/own')
    await laptop.service.chooseProjects(memberId, { syncAll: true })
    const first = await laptop.projects(id)
    expect(first.map((item) => item.path).sort()).toEqual(['/work/api', '/work/app'])
    expect(first.every((item) => !item.trusted)).toBe(true)
    expect((await laptop.projects('local')).map((item) => item.path)).toEqual(['/own'])
    await laptop.service.chooseProjects(memberId, { syncAll: true })
    expect(await laptop.projects(id)).toEqual(first)

    await writeProjects(desktop.userData, (await readProjects(desktop.userData)).map((item) =>
      item.path === '/work/app' ? { ...item, name: '新版', extraDirs: ['/shared'] } : item))
    await desktop.service.idle()
    await desktop.addProject('local', '/work/new')
    laptop.router.emit('server.evt', { targetId: id, name: 'node.projects.changed', payload: {} })
    await laptop.service.idle()
    expect(await laptop.projects(id)).toHaveLength(2)
    expect((await laptop.projects(id)).find((item) => item.path === '/work/app')).toMatchObject({ name: '新版', extraDirs: ['/shared'] })
    await laptop.disconnect(id)
    await expect(laptop.service.chooseProjects(memberId, { syncAll: true })).rejects.toThrow('设备未连接')
    laptop.connect(id)
    await laptop.service.idle()
    expect(await laptop.projects(id)).toHaveLength(2)
    await laptop.service.chooseProjects(memberId, { syncAll: true })
    expect((await laptop.projects(id)).map((item) => item.path).sort()).toEqual(['/work/api', '/work/app', '/work/new'])
  })

  it('同步全部恢复移除过的项目和组成员，保留本机隐藏和移出组的选择', async () => {
    const { desktop, laptop } = await joined()
    const [target] = await laptop.autoTargets()
    const id = target!.id
    const sync = () => laptop.service.chooseProjects(target!.node!.memberId, { syncAll: true })
    const defaults = { trusted: true, lastOpenedAt: 1 }
    desktop.local.projects = [
      { ...defaults, id: 'g', path: '/g', name: '组', group: true },
      { ...defaults, id: 'a', path: '/g/a', name: 'A', groupPath: '/g' },
      { ...defaults, id: 'b', path: '/g/b', name: 'B', groupPath: '/g', hidden: true },
    ]
    laptop.connect(id)
    await laptop.service.idle()
    await sync()
    const first = await laptop.projects(id)
    const group = first.find((item) => item.group)!
    expect(first.filter((item) => item.groupId === group.id)).toHaveLength(2)
    expect(first.some((item) => item.hidden || item.trusted)).toBe(false)
    const { groupId: _groupId, ...a } = first.find((item) => item.path === '/g/a')!
    await writeProjects(laptop.userData, [group, { ...a, hidden: true }])
    await laptop.service.idle()
    await sync()
    const second = await laptop.projects(id)
    expect(second).toHaveLength(3)
    expect(second.find((item) => item.id === a.id)).toEqual({ ...a, hidden: true })
    expect(second.find((item) => item.path === '/g/b')).toMatchObject({ groupId: group.id, trusted: false })
    expect(desktop.local.projects.find((item) => item.id === 'b')?.hidden).toBe(true)
  })

  it('刚加入时只选一部分，之后的新项目不自动添加；未连接时不能添加', async () => {
    const { desktop, laptop } = await joined()
    await desktop.addProject('local', '/work/app')
    await desktop.addProject('local', '/work/api')
    const [auto] = await laptop.autoTargets()
    laptop.connect(auto!.id)
    await laptop.service.idle()
    const office = async () => (await laptop.service.status()).machines.find((item) => item.targetId === auto!.id)!
    const { memberId } = await office()
    await laptop.service.chooseProjects(memberId, { add: ['/work/app'] })
    await desktop.addProject('local', '/work/new')
    laptop.router.emit('server.evt', { targetId: auto!.id, name: 'node.projects.changed', payload: {} })
    await laptop.service.idle()
    expect((await laptop.projects(auto!.id)).map((item) => item.path)).toEqual(['/work/app'])
    expect((await office()).projects).toEqual({
      available: [{ path: '/work/api', name: 'api' }, { path: '/work/new', name: 'new' }],
    })
    await laptop.disconnect(auto!.id)
    await expect(laptop.service.chooseProjects(memberId, { add: ['/work/new'] })).rejects.toThrow('设备未连接')
    await expect(laptop.service.chooseProjects('nobody', { syncAll: true })).rejects.toThrow('设备不存在')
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
    // 名单经节点转交：office 推给 build，laptop 再从 office 收回。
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
    const { world, desktop } = await office()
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
    expect(laptop.local.status().running).toBe(false)
    expect(world.hub.devicesById.size).toBe(1)
    const status = await desktop.service.status()
    expect(status.machines.map((item) => item.name)).toEqual(['office'])
    // 客户端身份一起撤销，被移除的电脑不能再访问账户。
    expect(status.clients.map((item) => item.name)).toEqual(['office'])
    expect(status.machines[0]!.desktopId).toBe(status.clients[0]!.memberId)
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
    const node = (await desktop.service.status()).machines.find((item) => item.name === 'laptop')!
    await desktop.service.removeMember(node.memberId)
    await desktop.service.idle()
    expect(world.hub.devicesById.size).toBe(1)
    const [auto] = await laptop.autoTargets()
    await expect(laptop.service.nodeAuth(auto!)).rejects.toThrow()
    const status = await laptop.service.status()
    expect(status.state).toBe('ready')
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

  const phoneKey = () => generateAccountKeyPair().publicKey

  it('已配对的手机免扫码加入，重复请求沿用同一身份，移除时一并解除配对', async () => {
    const { desktop } = await office()
    const publicKey = phoneKey()
    const phone = { deviceId: 'pair-1', name: 'Pixel', publicKey }
    await expect(desktop.service.enrollPhone(phone)).rejects.toThrow('配对已解除')
    desktop.pairings.set('pair-1', clock)
    const joined = await desktop.service.enrollPhone(phone)
    expect((await desktop.service.enrollPhone(phone)).memberId).toBe(joined.memberId)
    await desktop.service.idle()
    expect((await desktop.service.status()).clients.filter((item) => item.kind === 'phone')).toMatchObject([{ name: 'Pixel', memberId: joined.memberId }])
    expect(mergeAccount(joined.accountPublicKey, desktop.local.statements).roster.members.some((item) => item.id === joined.memberId)).toBe(true)

    clock += 1_000
    await desktop.service.removeMember(joined.memberId)
    expect(desktop.pairings.size).toBe(0)
    // 只有重新配对才算再次同意，旧配对即使还在也不能加回来。
    desktop.pairings.set('pair-1', clock - 500)
    await expect(desktop.service.enrollPhone(phone)).rejects.toThrow('已被移出账户')
    desktop.pairings.set('pair-2', clock + 1)
    expect((await desktop.service.enrollPhone({ ...phone, deviceId: 'pair-2' })).memberId).not.toBe(joined.memberId)
  })

  it('解除正在使用的配对会把手机移出账户，解除更早的配对不影响', async () => {
    const { desktop } = await office()
    const publicKey = phoneKey()
    desktop.pairings.set('old', clock).set('new', clock)
    await desktop.service.enrollPhone({ deviceId: 'old', name: 'Pixel', publicKey })
    const { accountId } = await desktop.service.status()
    await desktop.service.enrollPhone({ deviceId: 'new', name: 'Pixel', publicKey, accountId: accountId! })
    const phones = async () => (await desktop.service.status()).clients.filter((item) => item.kind === 'phone')
    await desktop.service.pairingsRevoked(['old'])
    expect(await phones()).toHaveLength(1)
    await desktop.service.pairingsRevoked(['new'])
    expect(await phones()).toEqual([])
  })

  it('带账户 id 时只登记配对，不新增成员；换了密钥的旧身份作废', async () => {
    const { desktop } = await office()
    desktop.pairings.set('pair-1', clock)
    const { accountId } = await desktop.service.status()
    const link = (id: string) => desktop.service.enrollPhone({ deviceId: 'pair-1', name: 'Pixel', publicKey: phoneKey(), accountId: id })
    await expect(link(accountId!)).rejects.toThrow('没有这个成员')
    await expect(link('0'.repeat(32))).rejects.toThrow('其他账户')
    const first = await desktop.service.enrollPhone({ deviceId: 'pair-1', name: 'Pixel', publicKey: phoneKey() })
    const second = await desktop.service.enrollPhone({ deviceId: 'pair-1', name: 'Pixel', publicKey: phoneKey() })
    await desktop.service.idle()
    expect(second.memberId).not.toBe(first.memberId)
    expect((await desktop.service.status()).clients.filter((item) => item.kind === 'phone').map((item) => item.memberId)).toEqual([second.memberId])
    expect(desktop.pairings.has('pair-1')).toBe(true)
  })

  it('改名经名单同步到各台机器和其他电脑，单独改过的连接名保留', async () => {
    const { desktop, laptop } = await joined()
    const ready: string[] = []
    laptop.router.onEmit((name) => { if (name === 'account.ready') ready.push(name) })
    const office = (await desktop.service.status()).machines.find((item) => item.local)!
    clock -= 10_000
    await desktop.service.rename(office.memberId, ' 办公室电脑\n')
    await desktop.service.idle()
    await laptop.service.refresh()
    await laptop.service.idle()
    for (const service of [desktop.service, laptop.service]) {
      const status = await service.status()
      expect(status.machines.map((item) => item.name).sort()).toEqual(['laptop', '办公室电脑'])
      // 同一台电脑的客户端身份一起改名，加入时间不变。
      expect(status.clients.map((item) => item.name).sort()).toEqual(['laptop', '办公室电脑'])
      expect(status.machines.find((item) => item.memberId === office.memberId)?.addedAt).toBe(office.addedAt)
    }
    expect(ready.length).toBeGreaterThan(0)
    expect(await laptop.autoTargets()).toMatchObject([{ name: '办公室电脑' }])

    await withTargetMutation(laptop.userData, (current, write) =>
      write(current.map((target) => target.kind === 'direct' ? { ...target, name: '我的叫法' } : target)))
    await desktop.service.rename(office.memberId, '主力机')
    await desktop.service.idle()
    await laptop.service.refresh()
    await laptop.service.idle()
    expect(await laptop.autoTargets()).toMatchObject([{ name: '我的叫法', node: { name: '主力机' } }])

    expect(() => desktop.service.rename(office.memberId, '  ')).toThrow('设备名称')
    // 后加入的电脑同样能改名，结果回到第一台。
    await laptop.service.rename(office.memberId, '公司')
    await laptop.service.idle()
    await desktop.service.refresh()
    await desktop.service.idle()
    expect((await desktop.service.status()).machines.find((item) => item.local)?.name).toBe('公司')
  })

  it('手机与两台电脑分别配对后是同一个成员，任一台移除它，另一台也解除配对', async () => {
    const { desktop, laptop } = await joined()
    const publicKey = phoneKey()
    desktop.pairings.set('pair-1', clock)
    laptop.pairings.set('pair-2', clock)
    const localId = async (service: AccountService) => (await service.status()).machines.find((item) => item.local)!.memberId
    const result = await desktop.service.enrollPhone({ deviceId: 'pair-1', name: 'Pixel', publicKey })
    expect(result.localNodeId).toBe(await localId(desktop.service))
    await desktop.service.idle()
    await laptop.service.refresh()
    const { accountId } = await desktop.service.status()
    const other = await laptop.service.enrollPhone({ deviceId: 'pair-2', name: 'Pixel', publicKey, accountId: accountId! })
    expect(other).toMatchObject({ memberId: result.memberId, localNodeId: await localId(laptop.service) })
    // 界面靠它把配对和成员合成一台手机。
    expect((await laptop.service.status()).clients.find((item) => item.memberId === result.memberId)?.pairings).toEqual(['pair-2'])

    await laptop.service.removeMember(result.memberId)
    await laptop.service.idle()
    expect(laptop.pairings.size).toBe(0)
    await desktop.service.refresh()
    await desktop.service.idle()
    expect(desktop.pairings.size).toBe(0)
  })

  it('后加入的电脑可以添加自己的服务器，第一台不用配置 SSH 就能使用', async () => {
    const { world, desktop, laptop } = await joined()
    await laptop.ssh('ssh-1', world.machine('build'))
    await laptop.service.addMachine('ssh-1', true)
    await laptop.service.idle()
    await desktop.service.refresh()
    await desktop.service.idle()
    expect((await desktop.autoTargets()).map((item) => item.name).sort()).toEqual(['build', 'laptop'])
  })

  it('后加入的电脑没有登录 Hub 时也能移除设备', async () => {
    const { world, desktop, laptop } = await joined()
    laptop.hubSignedIn = false
    const server = world.machine('build')
    await desktop.ssh('ssh-1', server)
    await desktop.service.addMachine('ssh-1')
    await desktop.service.idle()
    await laptop.service.refresh()
    const build = (await laptop.service.status()).machines.find((item) => item.name === 'build')!
    await laptop.service.removeMember(build.memberId)
    await laptop.service.idle()
    expect(server.revoked).toBe(true)
    expect((await laptop.service.status()).machines.map((item) => item.name).sort()).toEqual(['laptop', 'office'])
  })

  it('早先加入的电脑自动补领账户密钥，对方不在线时下一轮再试', async () => {
    const { desktop, laptop } = await joined()
    desktop.local.online = false
    await withoutKey(laptop)
    laptop.connect('local')
    await laptop.service.idle()
    expect((await laptop.service.status()).state).toBe('pending')
    await expect(laptop.service.invite()).rejects.toThrow('还没有取得账户权限')
    desktop.local.online = true
    await laptop.service.refresh()
    await laptop.service.idle()
    expect((await laptop.service.status()).state).toBe('ready')
    expect(await laptop.service.recoveryCode()).toEqual(await desktop.service.recoveryCode())
  })

  it('领取账户密钥只认名单里的电脑，手机和已移除的电脑都不行', async () => {
    const { world, desktop, laptop } = await joined()
    desktop.pairings.set('pair-1', clock)
    const phone = await desktop.service.enrollPhone({ deviceId: 'pair-1', name: 'Pixel', publicKey: phoneKey() })
    await desktop.service.idle()
    const self = (await laptop.service.status()).clients.find((item) => item.self)!
    const claim = async (memberId: string) => {
      desktop.local.tokens.set('claim', memberId)
      return world.http({ fingerprint: desktop.local.fingerprint, routes: [] }, { method: 'POST', path: '/account/key', body: {}, token: 'claim' })
    }
    expect(await claim(self.memberId)).toEqual({ accountPrivateKey: expect.any(String) })
    await expect(claim(phone.memberId)).rejects.toThrow()
    await desktop.service.removeMember(self.memberId)
    await desktop.service.idle()
    await expect(claim(self.memberId)).rejects.toThrow()
  })

  it('其他电脑都不在了时，恢复码可以补上账户密钥，不必退出账户', async () => {
    const { world, desktop, laptop } = await joined()
    const before = await laptop.service.status()
    desktop.local.online = false
    await withoutKey(laptop)
    const other = await Desktop.create(world, 'other')
    await other.service.create(false)
    await expect(laptop.service.join((await other.service.recoveryCode()).code)).rejects.toThrow('另一个账户')
    await expect(laptop.service.join('qnacct1-xxxx')).rejects.toThrow('恢复码无效')
    expect((await laptop.service.status()).state).toBe('pending')

    const status = await laptop.service.join((await desktop.service.recoveryCode()).code)
    await laptop.service.idle()
    expect(status.state).toBe('ready')
    expect(status.machines.map((item) => item.memberId)).toEqual(before.machines.map((item) => item.memberId))
    await expect(laptop.service.join((await desktop.service.recoveryCode()).code)).rejects.toThrow('已经在账户中')
  })

  it('没有账户密钥或不在账户里的电脑不能让手机免扫码加入', async () => {
    const { desktop, laptop, world } = await joined()
    desktop.local.online = false
    await withoutKey(laptop)
    laptop.pairings.set('pair-1', clock)
    await expect(laptop.service.enrollPhone({ deviceId: 'pair-1', name: 'Pixel', publicKey: phoneKey() })).rejects.toThrow('还没有取得账户权限')
    const lone = await Desktop.create(world, 'lone')
    lone.pairings.set('pair-1', clock)
    await expect(lone.service.enrollPhone({ deviceId: 'pair-1', name: 'Pixel', publicKey: phoneKey() })).rejects.toThrow('还没有加入账户')
  })

  it('登录 Hub 后自动创建账户；Hub 上已有账户或有电脑离线时不创建', async () => {
    const world = new World()
    const first = await Desktop.create(world, 'office')
    const ready: string[] = []
    first.router.onEmit((name) => { if (name === 'account.ready') ready.push(name) })
    await expect(first.service.autoCreate(true)).resolves.toEqual({ result: 'created' })
    await first.service.idle()
    expect((await first.service.status()).state).toBe('ready')
    expect(ready).toHaveLength(1)
    await expect(first.service.autoCreate(true)).resolves.toEqual({ result: 'joined' })

    const second = await Desktop.create(world, 'laptop')
    await expect(second.service.autoCreate(true)).resolves.toEqual({ result: 'exists' })
    first.local.online = false
    await expect(second.service.autoCreate(true)).resolves.toEqual({ result: 'unverified' })
    for (const device of world.hub.devicesById.values()) device.online = false
    await expect(second.service.autoCreate(true)).resolves.toEqual({ result: 'unverified' })
    // 普通用户的 Hub 列表里，自己的设备也带用户名，仍算作本人的。
    for (const device of world.hub.devicesById.values()) Object.assign(device, { user: 'alice', online: true })
    first.local.online = true
    await expect(second.service.autoCreate(true)).resolves.toEqual({ result: 'exists' })
    // 管理员登录码列出的其他用户的设备不影响本人。
    const { device } = await world.hub.access().registerNode({ name: 'other', fingerprint: 'e'.repeat(64) })
    device.user = 'bob'
    await expect(second.service.autoCreate(true)).resolves.toEqual({ result: 'created' })
  })

  describe('申请加入', () => {
    const prompts = async (desktop: Desktop) => {
      await desktop.service.idle()
      return (await desktop.service.status()).joinRequests ?? []
    }

    async function requested() {
      const { world, desktop } = await office()
      const laptop = await Desktop.create(world, 'laptop')
      const ticket = await laptop.service.requestJoin()
      const [prompt] = await prompts(desktop)
      return { world, desktop, laptop, ticket, prompt: prompt! }
    }

    it('两边显示同一组数字，都确认后加入，权限与用链接加入相同', async () => {
      const { world, desktop, laptop, ticket, prompt } = await requested()
      expect(ticket.peers).toEqual([{ name: 'office', code: expect.stringMatching(/^\d{6}$/) }])
      expect(prompt).toMatchObject({ kind: 'desktop', name: 'laptop', platform: 'linux', code: ticket.peers[0]!.code })

      const joining = laptop.service.confirmJoin(true)
      await new Promise((resolve) => setTimeout(resolve, 20))
      // 对方没有允许之前，不签发成员，也不登记设备。
      expect((await laptop.service.status()).state).toBe('none')
      expect((await desktop.service.status()).clients).toHaveLength(1)
      expect(world.hub.devicesById.size).toBe(1)

      await desktop.service.answerJoin(prompt.id, true)
      await expect(joining).resolves.toMatchObject({ state: 'ready' })
      await laptop.service.idle()
      expect(await prompts(desktop)).toEqual([])
      expect(await laptop.service.recoveryCode()).toEqual(await desktop.service.recoveryCode())
      expect((await laptop.service.status()).machines.map((item) => item.name).sort()).toEqual(['laptop', 'office'])
      // 已领取的申请不能再用。
      await expect(world.http({ fingerprint: desktop.local.fingerprint, routes: [] }, { method: 'POST', path: '/account/enroll',
        body: { code: prompt.id, kind: 'phone', name: 'x', publicKey: phoneKey() } })).rejects.toMatchObject({ code: 'invalid_code' })
    })

    it('被拒绝、撤回和过期时都不加入', async () => {
      const { desktop, laptop, prompt } = await requested()
      const joining = expect(laptop.service.confirmJoin()).rejects.toThrow('拒绝了加入申请')
      await desktop.service.answerJoin(prompt.id, false)
      await joining

      await laptop.service.requestJoin()
      expect(await prompts(desktop)).toHaveLength(1)
      await laptop.service.cancelJoin()
      expect(await prompts(desktop)).toEqual([])
      await expect(laptop.service.confirmJoin()).rejects.toThrow('加入申请已失效')

      await laptop.service.requestJoin()
      const [last] = await prompts(desktop)
      clock += 10 * 60_000 + 1
      await expect(laptop.service.confirmJoin()).rejects.toThrow('加入申请已过期')
      await expect(desktop.service.answerJoin(last!.id, true)).rejects.toThrow('加入申请已失效')
      expect((await desktop.service.status()).clients).toHaveLength(1)
    })

    it('只接收同一个 Hub 账号的申请，桌面没有登录 Hub 时说明原因', async () => {
      const { world, desktop } = await office()
      const laptop = await Desktop.create(world, 'laptop')
      laptop.hubKey = 'another-key'
      await expect(laptop.service.requestJoin()).rejects.toThrow('不是同一个 Hub 账号')
      laptop.hubKey = undefined
      desktop.hubSignedIn = false
      await expect(laptop.service.requestJoin()).rejects.toThrow('对方电脑没有登录 Hub')
      desktop.local.listener = undefined
      await expect(laptop.service.requestJoin()).rejects.toThrow('没有找到可以批准的电脑')
      expect(await prompts(desktop)).toEqual([])
    })

    it('连续拒绝后暂停接收，不再弹出提示', async () => {
      const { world, desktop } = await office()
      const laptop = await Desktop.create(world, 'laptop')
      for (let round = 0; round < 5; round++) {
        await laptop.service.requestJoin()
        const [prompt] = await prompts(desktop)
        await desktop.service.answerJoin(prompt!.id, false)
      }
      await expect(laptop.service.requestJoin()).rejects.toThrow('暂停接收加入申请')
      expect(await prompts(desktop)).toEqual([])
      clock += 10 * 60_000 + 1
      await expect(laptop.service.requestJoin()).resolves.toMatchObject({ peers: [{ name: 'office' }] })
    })

    it('多台电脑在线时任意一台允许即可，其余的提示自动消失', async () => {
      const { world, desktop, laptop } = await joined()
      const third = await Desktop.create(world, 'third')
      const ticket = await third.service.requestJoin()
      const [first] = await prompts(desktop)
      const [second] = await prompts(laptop)
      expect(ticket.peers).toHaveLength(2)
      expect(ticket.peers).toContainEqual({ name: 'office', code: first!.code })
      expect(ticket.peers).toContainEqual({ name: 'laptop', code: second!.code })
      const joining = third.service.confirmJoin(true)
      await laptop.service.answerJoin(second!.id, true)
      await expect(joining).resolves.toMatchObject({ state: 'ready' })
      await third.service.idle()
      expect(await prompts(desktop)).toEqual([])
      expect((await third.service.status()).machines).toHaveLength(3)
    })
  })

  async function withPhone() {
    const { world, desktop } = await office()
    desktop.pairings.set('pair-1', clock)
    const phone = await desktop.service.enrollPhone({ deviceId: 'pair-1', name: 'Pixel', publicKey: phoneKey() })
    await desktop.service.idle()
    clock += 1_000
    return { world, desktop, phone }
  }

  it('移除手机时先解除配对，再去同步各节点', async () => {
    const { desktop, phone } = await withPhone()
    const seen: number[] = []
    const merge = desktop.local.merge.bind(desktop.local)
    desktop.local.merge = (incoming) => {
      seen.push(desktop.pairings.size)
      return merge(incoming)
    }
    await desktop.service.removeMember(phone.memberId)
    expect(seen[0]).toBe(0)
  })

  it('解除配对失败时保留记录，定时同步和重启后补做', async () => {
    const { desktop, phone } = await withPhone()
    desktop.failUnpair = true
    await expect(desktop.service.removeMember(phone.memberId)).rejects.toThrow('未能解除配对')
    await desktop.service.idle()
    expect(desktop.pairings.size).toBe(1)
    desktop.failUnpair = false
    await desktop.service.refresh()
    await desktop.service.idle()
    expect(desktop.pairings.size).toBe(0)

    // 名单已经记下撤销，但程序在解除配对前退出。
    desktop.pairings.set('pair-2', clock)
    const again = await desktop.service.enrollPhone({ deviceId: 'pair-2', name: 'Pixel', publicKey: phoneKey() })
    await desktop.service.idle()
    desktop.failUnpair = true
    await expect(desktop.service.removeMember(again.memberId)).rejects.toThrow('未能解除配对')
    await desktop.service.idle()
    desktop.failUnpair = false
    await desktop.restart()
    expect(desktop.pairings.size).toBe(0)
  })

  it('另一台电脑移除手机后，本机收到名单时解除配对', async () => {
    const { world, desktop, phone } = await withPhone()
    const spare = await Desktop.create(world, 'spare')
    await spare.service.join((await desktop.service.recoveryCode()).code)
    await spare.service.idle()
    expect((await spare.service.status()).clients.map((item) => item.memberId)).toContain(phone.memberId)
    await spare.service.removeMember(phone.memberId)
    await spare.service.idle()
    expect(desktop.pairings.has('pair-1')).toBe(true)

    await desktop.service.refresh()
    await desktop.service.idle()
    expect(desktop.pairings.size).toBe(0)
    expect((await desktop.service.status()).clients.map((item) => item.memberId)).not.toContain(phone.memberId)
  })

  it('本机关闭了 Hub 共享时，自己的离线登记不妨碍自动创建账户', async () => {
    const world = new World()
    const desktop = await Desktop.create(world, 'office')
    const { device } = await world.hub.access().registerNode({ name: 'office', fingerprint: 'e'.repeat(64) })
    device.online = false
    await expect(desktop.service.autoCreate(true)).resolves.toEqual({ result: 'unverified' })
    desktop.shareDeviceId = device.id
    await expect(desktop.service.autoCreate(true)).resolves.toEqual({ result: 'created' })
  })

  it('恢复码接管账户，并从节点收回名单', async () => {
    const { world, desktop } = await office()
    const { code } = await desktop.service.recoveryCode()
    expect(decodeRecoveryCode(code)).not.toBeNull()
    const spare = await Desktop.create(world, 'spare')
    await spare.service.join(code)
    await spare.service.idle()
    const status = await spare.service.status()
    expect(status.state).toBe('ready')
    expect(status.machines.map((item) => item.name).sort()).toEqual(['office', 'spare'])
    expect(await spare.autoTargets()).toMatchObject([{ name: 'office' }])
    await expect((await Desktop.create(world, 'bad')).service.join('qnacct1-xxxx')).rejects.toThrow('恢复码无效')
  })
})
