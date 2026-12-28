// 账户功能的入口：串行化变更，响应连接与 daemon 事件，定时同步，汇总状态。
import { ACCOUNT_MAX_NAME_LENGTH, ACCOUNT_MAX_STATEMENTS, type AccountEnrollResult } from '@qn/protocol'
import { isDeepStrictEqual } from 'node:util'
import type { AccountAutoCreateResult, AccountClient, AccountInviteInfo, AccountJoinTicket, AccountMachine, AccountProjectChoice, AccountStatus, DirectTarget, Target } from '../../shared/backendApi'
import { onProjectsWritten } from '../projectStore'
import { RouterError } from '../router'
import { setSharedProjectCheck } from '../scheduleProjects'
import { mobileDirectory, onMobileSettingsWritten } from '../mobile/settings'
import { onAppSettingsWritten } from '../settings/settingsStore'
import { onSshNameChanged } from '../targetStore'
import { autoTargetId, fingerprintOf, reconcileAutoTargets } from './autoTargets'
import { AccountCore, type Account, type AccountDeps } from './core'
import { AccountMembers, machineName } from './members'
import { availableProjects } from './projectMerge'
import { ProjectSync } from './projectSync'
import { statementsDigest } from './roster'
import { AccountSync } from './sync'

export const SYNC_INTERVAL_MS = 5 * 60_000

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const emptyStatus = (): AccountStatus => ({ state: 'none', machines: [], clients: [], candidates: [], pendingSync: 0 })

export class AccountService {
  private readonly core: AccountCore
  private readonly members: AccountMembers
  private readonly syncer: AccountSync
  private readonly projects: ProjectSync
  private queue: Promise<unknown> = Promise.resolve()
  private reconciling: Promise<unknown> = Promise.resolve()
  private readonly ready = new Set<string>()
  private readonly disposers: Array<() => void> = []
  private readonly tasks = new Set<Promise<unknown>>()
  private timer: ReturnType<typeof setInterval> | undefined
  private published: AccountStatus | undefined
  private publishing: Promise<unknown> = Promise.resolve()
  private lastError: string | undefined
  private watching = false
  private claiming: Promise<void> | undefined

  constructor(private readonly deps: AccountDeps, private readonly interval = SYNC_INTERVAL_MS) {
    this.core = new AccountCore(deps)
    this.syncer = new AccountSync(this.core)
    this.members = new AccountMembers(this.core, this.syncer)
    this.projects = new ProjectSync(this.core)
    this.core.onRosterChanged = () => this.background(() => this.rosterChanged())
  }

  start(): void {
    this.disposers.push(
      this.deps.router.onEmit((name, payload) => this.onEvent(name, payload)),
      onSshNameChanged((userData) => {
        if (userData === this.deps.userData) this.background(async () => {
          await this.serial(() => this.members.syncSshNames())
          await this.publish()
        })
      }),
      onProjectsWritten((userData) => {
        if (userData === this.deps.userData) this.background(async () => {
          await this.projects.localChanged()
          await this.publish()
        })
      }),
      onAppSettingsWritten((userData) => {
        if (userData === this.deps.userData) this.background(() => this.pushAllPrefs())
      }),
      onMobileSettingsWritten((directory) => {
        if (directory === mobileDirectory(this.deps.userData)) this.background(() => this.pushAllPrefs())
      }),
    )
    setSharedProjectCheck(async (userData, targetId) => userData === this.deps.userData && await this.projects.shared(targetId))
    this.timer = setInterval(() => this.background(() => this.refresh()), this.interval)
    this.timer.unref?.()
    this.background(async () => {
      if (await this.core.current()) {
        if ((await this.core.targets()).some((target) => target.kind === 'local' && target.enabled === false)) {
          this.background(() => this.core.connectLocal())
        }
        await this.projects.guard()
        await this.serial(() => this.members.syncSshNames())
      }
      await this.reconcile()
    })
    // 上次可能在解除配对前就退出了。
    this.background(() => this.dropRevokedPhones())
  }

  dispose(): void {
    clearInterval(this.timer)
    setSharedProjectCheck(undefined)
    for (const dispose of this.disposers.splice(0)) dispose()
    this.deps.targets.closeInternal()
  }

  /** 等后台工作做完，供测试使用。 */
  async idle(): Promise<void> {
    while (this.tasks.size > 0) await Promise.allSettled([...this.tasks])
    await this.queue
  }

  /** 关系图打开时由界面定期调用：向各节点询问谁正连着，未连接的机器平时五分钟才同步一次。 */
  watch(): void {
    if (this.watching) return
    this.watching = true
    this.background(async () => {
      try {
        await this.syncer.rosterAll()
        await this.publish()
      } finally {
        this.watching = false
      }
    })
  }

  async status(): Promise<AccountStatus> {
    let account: Account | null
    let hubEndpoint: string | undefined
    try {
      hubEndpoint = (await this.deps.hub()).status().endpoint
      account = await this.core.current()
    } catch (error) {
      return { ...emptyStatus(), error: error instanceof Error ? error.message : '无法读取账户' }
    }
    const message = this.lastError ?? (account && this.syncer.removed ? '这台电脑已从账户中移除，请退出账户后重新加入' : undefined)
    const error = message ? { error: message } : {}
    const endpoint = hubEndpoint ? { hubEndpoint } : {}
    if (!account) return { ...emptyStatus(), ...endpoint, ...error }
    const { state, roster, keys } = account
    const targets = await this.core.targets()
    const byId = new Map(targets.map((target) => [target.id, target]))
    const digest = statementsDigest(state.statements)
    const nodes = roster.members.filter((member) => member.kind === 'node')

    const machines: AccountMachine[] = nodes.map((member) => {
      const local = member.id === state.localNodeId
      const targetId = local ? 'local'
        : Object.entries(state.targets).find(([id, memberId]) => memberId === member.id && byId.has(id))?.[0]
          ?? targets.find((target) => fingerprintOf(target) === member.fingerprint)?.id
          ?? (byId.has(autoTargetId(member.id)) ? autoTargetId(member.id) : undefined)
      const info = state.nodes[member.id]
      const desktopId = this.core.desktopIdOf(account, member)
      const snapshot = local || targetId === undefined ? undefined : state.snapshots[targetId]
      const route = targetId === undefined ? null : this.deps.targets.connectionRoute(targetId)
      const online = route !== null || info?.online === true || this.syncer.hubOnline.has(member.fingerprint ?? '')
      // 本机的线路以自己的连接为准，节点只知道有人连着。
      const links: AccountMachine['links'] = online
        ? (this.syncer.links.get(member.id) ?? []).filter((link) => link.memberId !== keys.member.id) : []
      if (route !== null) links.unshift({ memberId: keys.member.id, via: route })
      return {
        memberId: member.id, name: machineName(member, targetId ? byId.get(targetId) : undefined), local, addedAt: member.addedAt,
        online, links,
        ...(member.platform ? { platform: member.platform } : {}),
        ...(targetId ? { targetId } : {}),
        ...(desktopId ? { desktopId } : {}),
        ...(member.fingerprint ? { fingerprint: member.fingerprint } : {}),
        ...(info?.autostart !== undefined ? { autostart: info.autostart } : {}),
        ...(info?.autostartSupported !== undefined ? { autostartSupported: info.autostartSupported } : {}),
        ...(snapshot?.memberId === member.id
          ? { projects: { available: availableProjects(snapshot.entries) } } : {}),
        ...(info?.error ? { error: info.error } : {}),
      }
    })
    const clients: AccountClient[] = roster.members.flatMap((member) => member.kind === 'node' ? [] : [{
      memberId: member.id, kind: member.kind, name: member.name, self: member.id === keys.member.id, addedAt: member.addedAt,
      ...(state.phones[member.id]?.length ? { pairings: state.phones[member.id] } : {}),
    }])
    const taken = new Set(machines.flatMap((machine) => machine.targetId ? [machine.targetId] : []))
    const candidates = targets.filter((target: Target) => target.kind !== 'direct' && !taken.has(target.id) &&
      !(target.kind === 'ssh' && target.enabled === false))
      .map((target) => ({
        targetId: target.id, name: target.name, connected: this.deps.targets.state(target.id) === 'ready',
      }))
    const joinRequests = keys.privateKey ? this.members.requests.prompts(keys.publicKey) : []
    return {
      state: keys.privateKey ? 'ready' : 'pending',
      accountId: account.accountId,
      ...endpoint,
      machines, clients, candidates,
      pendingSync: nodes.filter((member) => state.synced[member.id] !== digest).length,
      ...(joinRequests.length ? { joinRequests } : {}),
      ...error,
    }
  }

  /** 状态有变化时通知界面。 */
  private publish(): Promise<void> {
    const next = this.publishing.then(async () => {
      const status = await this.status()
      if (isDeepStrictEqual(status, this.published)) return
      const previous = this.published
      this.published = status
      this.deps.router.emit('account.changed', status)
      // 账户刚可用，或设备增减、改名时通知已连接的手机，不必等它们下次重连。
      const devices = (value: AccountStatus) => value.machines.map((machine) => [machine.memberId, machine.name])
      if ((status.state === 'ready' && previous?.state !== 'ready') ||
          (status.state !== 'none' && previous && !isDeepStrictEqual(devices(status), devices(previous)))) {
        this.deps.router.emit('account.ready', {})
      }
    })
    this.publishing = next.catch(() => undefined)
    return next
  }

  private serial<T>(action: () => Promise<T>): Promise<T> {
    const next = this.queue.then(action)
    this.queue = next.catch(() => undefined)
    return next
  }

  private background(action: () => Promise<unknown>): void {
    const task = action().catch((error: unknown) => {
      // 后台失败只记在状态里，下一轮会重试。
      if (error instanceof RangeError) this.lastError = `账户名单超过 ${ACCOUNT_MAX_STATEMENTS} 条上限`
    })
    this.tasks.add(task)
    void task.finally(() => this.tasks.delete(task))
  }

  /** 执行一项用户发起的变更，完成后返回最新状态。 */
  private async change(action: () => Promise<void>): Promise<AccountStatus> {
    await this.serial(async () => {
      this.lastError = undefined
      this.syncer.removed = false
      try {
        await action()
      } finally {
        await this.reconcile()
      }
    })
    this.background(async () => {
      await this.settle()
      await this.publish()
    })
    return this.status()
  }

  /** 名单或账户变化后，把已连接的目标和其余节点带到最新。 */
  private async settle(): Promise<void> {
    if (!await this.core.current()) return
    await Promise.allSettled([...this.ready].map((id) => this.onTargetReady(id)))
    await this.syncer.rosterAll()
    await this.claimKey()
  }

  /** 补领账户密钥，拿到后开始处理加入请求。 */
  private claimKey(): Promise<void> {
    return this.claiming ??= (async () => {
      if (await this.members.claimKey() && this.deps.targets.connectionOrigin('local') === 'ipc') await this.members.listen().catch(() => undefined)
    })().finally(() => { this.claiming = undefined })
  }

  create(autostart = false): Promise<AccountStatus> {
    return this.change(() => this.members.create(autostart))
  }

  async autoCreate(autostart = false): Promise<{ result: AccountAutoCreateResult }> {
    let result: AccountAutoCreateResult = 'joined'
    await this.change(async () => { result = await this.members.autoCreate(autostart) })
    return { result }
  }

  /** 手机网关转来的已配对手机。 */
  async enrollPhone(input: { deviceId: string; name: string; publicKey: string; accountId?: string }): Promise<AccountEnrollResult> {
    const result = await this.serial(() => this.members.enrollPhone(input))
    this.background(() => this.publish())
    return result
  }

  /** 配对已在本机解除，随之收回账户里的访问权。 */
  async pairingsRevoked(deviceIds: readonly string[]): Promise<void> {
    await this.serial(() => this.members.pairingsRevoked(deviceIds))
    this.background(() => this.publish())
  }

  join(code: unknown, autostart = false): Promise<AccountStatus> {
    if (typeof code !== 'string' || !code.trim() || code.length > 16_384) {
      throw new RouterError('invalid_params', '请粘贴加入链接或恢复码')
    }
    return this.change(() => this.members.join(code.trim(), autostart))
  }

  requestJoin(): Promise<AccountJoinTicket> {
    return this.serial(() => this.members.requestJoin())
  }

  async confirmJoin(autostart = false): Promise<AccountStatus> {
    const adopt = await this.members.awaitJoin()
    return this.change(() => adopt(autostart))
  }

  cancelJoin(): Promise<void> {
    return this.members.cancelJoin()
  }

  async answerJoin(id: string, allow: boolean): Promise<AccountStatus> {
    const { publicKey } = (await this.core.requireKey()).keys
    if (!this.members.requests.answer(publicKey, id, allow)) throw new RouterError('not_found', '加入申请已失效，请重新申请')
    await this.publish()
    return this.status()
  }

  leave(): Promise<AccountStatus> {
    return this.change(async () => {
      await this.members.leave()
      this.projects.forget()
    })
  }

  recoveryCode(): Promise<{ code: string }> {
    return this.members.recoveryCode()
  }

  invite(renew = false): Promise<AccountInviteInfo> {
    return this.serial(() => this.members.invite(renew))
  }

  addMachine(targetId: string, autostart = false): Promise<AccountStatus> {
    return this.change(() => this.members.addMachine(targetId, autostart))
  }

  removeMember(memberId: string): Promise<AccountStatus> {
    return this.change(() => this.members.removeMember(memberId))
  }

  rename(memberId: string, name: string): Promise<AccountStatus> {
    if (!name.trim() || name.trim().length > ACCOUNT_MAX_NAME_LENGTH) throw new RouterError('invalid_params', '设备名称需为 1–128 个字符')
    return this.change(() => this.members.rename(memberId, name))
  }

  /** 选择在这台电脑使用那台设备上的哪些项目。 */
  async chooseProjects(memberId: string, choice: AccountProjectChoice): Promise<AccountStatus> {
    const machine = (await this.status()).machines.find((item) => item.memberId === memberId && !item.local)
    if (!machine?.targetId) throw new RouterError('not_found', '设备不存在')
    await this.projects.choose(machine.targetId, memberId, choice)
    await this.publish()
    return this.status()
  }

  setAutostart(targetId: string, enabled: boolean): Promise<AccountStatus> {
    return this.change(() => this.members.setAutostart(targetId, enabled))
  }

  nodeAuth(target: DirectTarget): Promise<string> {
    return this.syncer.targetToken(target)
  }

  /** 本机节点网关转交的加入请求。 */
  handleEnrollRequest(payload: unknown): void {
    this.background(async () => {
      await this.serial(() => this.members.enroll(payload))
      await this.publish()
    })
  }

  /** 失败时记录仍在，下次名单变化、定时同步或启动时再试。 */
  private dropRevokedPhones(): Promise<void> {
    return this.serial(() => this.members.dropRevokedPhones()).catch(() => undefined)
  }

  private reconcile(): Promise<void> {
    const next = this.reconciling.then(() => reconcileAutoTargets(this.core))
    this.reconciling = next.catch(() => undefined)
    return next
  }

  private async rosterChanged(): Promise<void> {
    await this.queue
    const account = await this.core.current()
    // 自己被别处撤销：停掉本机节点并清掉账户数据。
    if (account && account.roster.revoked.includes(account.keys.member.id)) {
      await this.serial(async () => {
        const latest = await this.core.current()
        if (!latest?.roster.revoked.includes(latest.keys.member.id)) return
        await this.deps.targets.requestAdmin('local', 'node.disable').catch(() => undefined)
        await this.members.forget()
        this.projects.forget()
      })
    }
    await this.dropRevokedPhones()
    await this.reconcile()
    // 名单一变就带给其他节点；没有新内容时合并不再触发，自然收敛。
    await this.syncer.rosterAll()
    await this.publish()
  }

  onEvent(name: string, payload: unknown): void {
    if (!isRecord(payload)) return
    if (name === 'target.enabled' && payload.id === 'local') {
      if (payload.enabled) this.deps.targets.closeInternal()
      this.background(async () => {
        if (await this.core.current()) await this.core.connectLocal()
      })
    } else if (name === 'target.state' && typeof payload.id === 'string') {
      const id = payload.id
      if (payload.state !== 'ready') {
        if (this.ready.delete(id)) this.background(() => this.publish())
      } else if (!this.ready.has(id)) {
        this.ready.add(id)
        this.background(async () => {
          await this.onTargetReady(id)
          await this.publish()
        })
      }
    } else if (name === 'target.removed' && typeof payload.id === 'string') {
      const id = payload.id
      this.ready.delete(id)
      this.projects.forget(id)
      this.background(async () => {
        if (!await this.core.current()) return
        await this.core.store.updateState((state) => {
          delete state.targets[id]
          delete state.snapshots[id]
          delete state.prefs[id]
        })
        await this.reconcile()
        await this.publish()
      })
    } else if (name === 'server.evt' && typeof payload.targetId === 'string') {
      const targetId = payload.targetId
      if (payload.name === 'node.projects.changed') {
        this.background(async () => {
          await this.projects.sync(targetId)
          await this.publish()
        })
      } else if (payload.name === 'node.status') {
        this.background(async () => {
          await this.syncer.refreshTarget(targetId)
          await this.publish()
        })
      }
    }
  }

  private async onTargetReady(targetId: string): Promise<void> {
    // 创建、加入等变更进行中时节点状态还在变，等它结束再读。
    await this.queue
    if (!await this.core.current()) return
    if (targetId === 'local') await this.serial(() => this.members.enablePending())
    await this.syncer.refreshTarget(targetId)
    await this.reconcile()
    const account = await this.core.current()
    const target = (await this.core.targets()).find((item) => item.id === targetId)
    if (!account || !target) return
    const memberId = target.kind === 'direct' && target.node ? target.node.memberId : account.state.targets[targetId]
    const member = this.core.member(account, memberId)
    if (!member) return
    if (targetId === 'local' && account.keys.privateKey) await this.members.listen().catch(() => undefined)
    // 三项互不依赖，任一失败留给下一轮。
    await Promise.allSettled([
      this.syncer.pushPrefs(targetId, true),
      this.syncer.rosterTo(member),
      this.projects.sync(targetId),
    ])
    await this.claimKey()
  }

  private async pushAllPrefs(): Promise<void> {
    await Promise.allSettled([...this.ready].map((id) => this.syncer.pushPrefs(id)))
  }

  /** 定时任务：补齐离线节点的名单，复查在线状态与项目。 */
  async refresh(): Promise<void> {
    if (!await this.core.current()) return
    await this.syncer.refreshHubOnline()
    await this.syncer.rosterAll()
    await this.claimKey()
    await this.dropRevokedPhones()
    await this.serial(() => this.members.syncSshNames())
    await this.reconcile()
    await Promise.allSettled([...this.ready].flatMap((id) => [this.projects.sync(id), this.syncer.pushPrefs(id)]))
    await this.publish()
  }
}
