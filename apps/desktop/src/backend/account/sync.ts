// 节点登录、名单同步、连接识别与设置下发。
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { accountLoginMessage, type AccountMember, type AccountStatement, type NodeLink, type NodeStatus } from '@qn/protocol'
import type { DirectTarget } from '../../shared/backendApi'
import { RouterError } from '../router'
import { updateSecret } from '../secretStore'
import { mobileDirectory, readSettings } from '../mobile/settings'
import { readAppSettings } from '../settings/settingsStore'
import { withTargetMutation } from '../targetStore'
import { signAccountData } from '../../../../../packages/server/src/account/crypto'
import { autoTargetId } from './autoTargets'
import type { Account, AccountCore } from './core'
import { nodeKey, nodeLogin, nodeRoster, NodeRequestError, parseNodeLinks } from './nodeClient'
import { nodePrefs } from './prefs'
import { mergeAccount, nodeEndpoint, statementsDigest } from './roster'

/** 令牌失效或节点不认识本成员时重新登录。 */
const needsLogin = (error: unknown): boolean =>
  error instanceof NodeRequestError && (error.status === 401 || error.status === 403)

export class AccountSync {
  /** Hub 报告在线的节点指纹，只用于界面显示，不作信任依据。 */
  hubOnline = new Set<string>()
  /** 节点称本机已不在账户中。回应没有账户签名，只用于提示，不据此删除本机数据。 */
  removed = false

  /** 各节点最近报告的在线成员，只供界面显示，不落盘。 */
  readonly links = new Map<string, NodeLink[]>()

  private readonly logins = new Map<string, Promise<unknown>>()
  private readonly rosters = new Map<string, Promise<unknown>>()

  constructor(private readonly core: AccountCore) {}

  /** 同一节点串行：并发登录会互相换掉对方刚拿到的直连授权。 */
  private chain<T>(chains: Map<string, Promise<unknown>>, key: string, action: () => Promise<T>): Promise<T> {
    const next = (chains.get(key) ?? Promise.resolve()).then(action)
    chains.set(key, next.catch(() => undefined))
    return next
  }

  /** 以本机的 desktop 成员身份登录节点，名单随请求带去。 */
  login(member: AccountMember) {
    return this.chain(this.logins, member.id, () => this.performLogin(member))
  }

  private async performLogin(member: AccountMember) {
    const { core } = this
    const { keys, state, accountId } = await core.require()
    const endpoint = nodeEndpoint(member, state.nodes[member.id]?.lan)
    if (!endpoint) throw new RouterError('not_connected', '节点没有可用地址')
    const generation = core.generation
    const result = await nodeLogin(core.deps.http, endpoint, keys.member.id, (nonce) => ({
      signature: signAccountData(keys.member.privateKey, accountLoginMessage({
        accountId, fingerprint: member.fingerprint!, memberId: keys.member.id, nonce,
      })),
      statements: state.statements,
    })).catch((error: unknown) => {
      if (error instanceof NodeRequestError && error.code === 'account_revoked' && generation === core.generation) {
        this.removed = true
      }
      throw error
    })
    this.removed = false
    if (result.accountPublicKey !== keys.publicKey) throw new RouterError('forbidden', '节点属于其他账户')
    if (generation !== core.generation) throw new RouterError('not_found', '这台电脑还没有加入账户')
    await core.store.updateKeys((current) => ({ ...current, tokens: { ...current.tokens, [member.id]: result.token } }))
    await this.updateNode(member.id, { lan: result.lan, online: true })
    // 登录会换掉直连授权，新令牌要交给自动添加的连接。
    const autoId = autoTargetId(member.id)
    if (result.directToken && (await core.targets()).some((target) => target.id === autoId)) {
      await this.saveDirectToken(autoId, result.directToken)
    }
    await core.absorb(result.statements)
    return { result, endpoint }
  }

  /** 向另一台电脑领取账户密钥。 */
  async accountKey(member: AccountMember): Promise<string> {
    const { keys, state } = await this.core.require()
    const endpoint = nodeEndpoint(member, state.nodes[member.id]?.lan)
    if (!endpoint) throw new RouterError('not_connected', '节点没有可用地址')
    const { http } = this.core.deps
    const token = keys.tokens?.[member.id]
    if (token) {
      try {
        return await nodeKey(http, endpoint, token)
      } catch (error) {
        if (!(error instanceof NodeRequestError && error.status === 401)) throw error
      }
    }
    return nodeKey(http, endpoint, (await this.login(member)).result.token)
  }

  /** TargetManager 的账户节点认证。 */
  async targetToken(target: DirectTarget): Promise<string> {
    const account = await this.core.require()
    const member = this.core.member(account, target.node?.memberId)
    if (!member) throw new RouterError('forbidden', '这台设备已从账户中移除')
    const { result } = await this.login(member)
    if (!result.directToken) throw new RouterError('forbidden', '节点没有授予直连权限')
    await this.saveDirectToken(target.id, result.directToken)
    await this.saveLan(target.id, result.lan)
    return result.directToken
  }

  private async saveDirectToken(targetId: string, token: string): Promise<void> {
    const { userData, cipher } = this.core.deps
    await updateSecret(targetId, (current) => ({ ...current, token }), { userData, cipher, replaceUnreadable: true })
  }

  private async saveLan(targetId: string, lan: string[]): Promise<void> {
    await withTargetMutation(this.core.deps.userData, async (targets, write) => {
      const current = targets.find((item) => item.id === targetId)
      if (current?.kind !== 'direct' || !current.node || isDeepStrictEqual(current.node.lan ?? [], lan)) return
      const { lan: _previous, ...node } = current.node
      const next: DirectTarget = { ...current, node: { ...node, ...(lan.length ? { lan } : {}) } }
      await write(targets.map((item) => item.id === targetId ? next : item))
      this.core.deps.targets.updateTarget(next)
    })
  }

  private updateNode(memberId: string, patch: Partial<Account['state']['nodes'][string]>) {
    return this.core.store.updateState((state) => { state.nodes[memberId] = { ...state.nodes[memberId], ...patch } })
  }

  /** 找到可管理这个节点的本机或 SSH 连接。 */
  private adminTarget(account: Account, memberId: string): { id: string; origin: 'ipc' | 'accelerated' } | undefined {
    const ids = Object.entries(account.state.targets).filter(([, id]) => id === memberId).map(([targetId]) => targetId)
    if (account.state.localNodeId === memberId) ids.unshift('local')
    for (const id of ids) {
      const origin = this.core.deps.targets.connectionOrigin(id)
      if (origin === 'ipc' || origin === 'accelerated') return { id, origin }
    }
  }

  /** 把当前名单交给一个节点，并收回它已知的声明。 */
  rosterTo(member: AccountMember): Promise<void> {
    return this.chain(this.rosters, member.id, () => this.performRoster(member))
  }

  private async performRoster(member: AccountMember): Promise<void> {
    const { core } = this
    const account = await core.require()
    const { statements } = account.state
    const digest = statementsDigest(statements)
    const admin = this.adminTarget(account, member.id)
    // 走直连加速的 SSH 目标要另开通道，名单没变时不必打扰。
    if (admin?.origin === 'accelerated' && account.state.synced[member.id] === digest) return
    const generation = core.generation
    let received: AccountStatement[]
    try {
      if (admin) {
        const reply = await core.deps.targets.requestAdmin(admin.id, 'node.roster.merge', { statements })
        received = (reply as { statements: AccountStatement[] }).statements
      } else {
        received = await this.rosterOverGateway(account, member)
      }
    } catch (error) {
      if (generation === core.generation) {
        this.links.delete(member.id)
        await this.updateNode(member.id, { online: false })
      }
      throw error
    }
    if (generation !== core.generation) return
    const theirs = statementsDigest(mergeAccount(account.keys.publicKey, received).statements)
    await core.store.updateState((state) => {
      state.synced[member.id] = theirs
      state.nodes[member.id] = { ...state.nodes[member.id], online: true }
    })
    await core.absorb(received)
  }

  private async rosterOverGateway(account: Account, member: AccountMember): Promise<AccountStatement[]> {
    const endpoint = nodeEndpoint(member, account.state.nodes[member.id]?.lan)
    if (!endpoint) throw new RouterError('not_connected', '节点没有可用地址')
    const token = account.keys.tokens?.[member.id]
    // 能沿用令牌就不重新登录，避免换掉正在使用的直连授权。
    if (token) {
      try {
        return await this.takeRoster(member.id, await nodeRoster(this.core.deps.http, endpoint, token, account.state.statements))
      } catch (error) {
        if (!needsLogin(error)) throw error
      }
    }
    const { result } = await this.login(member)
    const current = await this.core.require()
    return this.takeRoster(member.id, await nodeRoster(this.core.deps.http, endpoint, result.token, current.state.statements))
  }

  /** 节点换了局域网地址时跟着更新。 */
  private async takeRoster(memberId: string, reply: { statements: AccountStatement[]; lan: string[]; links?: NodeLink[] }): Promise<AccountStatement[]> {
    if (reply.links) this.links.set(memberId, reply.links)
    if (reply.lan.length > 0) {
      await this.updateNode(memberId, { lan: reply.lan })
      await this.saveLan(autoTargetId(memberId), reply.lan)
    }
    return reply.statements
  }

  async rosterAll(): Promise<void> {
    const account = await this.core.current()
    if (!account) return
    await Promise.allSettled(account.roster.members.filter((member) => member.kind === 'node')
      .map((member) => this.rosterTo(member)))
  }

  /** 读取连接背后 daemon 的节点状态，记录它是账户里的哪台机器。旧版 daemon 没有该方法。 */
  async refreshTarget(targetId: string): Promise<void> {
    const { core } = this
    if (!await core.current()) return
    const generation = core.generation
    let status: NodeStatus
    try {
      status = await core.deps.targets.request(targetId, 'node.status') as NodeStatus
    } catch {
      return
    }
    const account = await core.current()
    if (!account || generation !== core.generation) return
    const member = status.enabled && status.accountId === account.accountId
      ? core.member(account, status.memberId) : undefined
    const target = (await core.targets()).find((item) => item.id === targetId)
    if (!target) return
    if (member) this.links.set(member.id, parseNodeLinks(status.links) ?? [])
    const automatic = target.kind === 'direct' && target.node !== undefined
    await core.store.updateState((state) => {
      if (!automatic) {
        if (member) state.targets[targetId] = member.id
        else delete state.targets[targetId]
      }
      if (targetId === 'local' && member) state.localNodeId = member.id
      if (member) {
        const { error: _previous, ...info } = state.nodes[member.id] ?? {}
        state.nodes[member.id] = {
          ...info, autostart: status.autostart, autostartSupported: status.autostartSupported, online: true,
          ...(status.lan.length ? { lan: status.lan } : {}),
          ...(status.error ? { error: status.error } : {}),
        }
      }
    })
    // 本机节点被撤销后仍留着名单，立刻读回来，这台电脑可能也一起被移除了。
    const local = targetId === 'local' && status.hub === 'revoked' ? core.member(account, account.state.localNodeId) : undefined
    if (local) await this.rosterTo(local).catch(() => undefined)
  }

  /** 把目标自己的设置交给它的节点网关。 */
  async pushPrefs(targetId: string, force = false): Promise<void> {
    const { core } = this
    const origin = core.deps.targets.connectionOrigin(targetId)
    if (origin !== 'ipc' && origin !== 'accelerated') return
    const account = await core.current()
    if (!account?.state.targets[targetId]) return
    const mobile = await readSettings(mobileDirectory(core.deps.userData))
    const settings = nodePrefs(await readAppSettings(core.deps.userData), targetId, mobile.terminalEnabled === true)
    const digest = createHash('sha256').update(JSON.stringify(settings)).digest('hex')
    if ((origin === 'accelerated' || !force) && account.state.prefs[targetId] === digest) return
    await core.deps.targets.requestAdmin(targetId, 'node.prefs.put', { settings })
    await core.store.updateState((state) => { state.prefs[targetId] = digest })
  }

  async refreshHubOnline(): Promise<void> {
    try {
      const devices = await (await this.core.deps.hub()).devices()
      this.hubOnline = new Set(devices.filter((device) => device.online).map((device) => device.fingerprint))
    } catch {
      this.hubOnline = new Set()
    }
  }
}
