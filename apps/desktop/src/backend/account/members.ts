// 账户与成员的变更：创建、加入、处理加入请求、登记机器、移除与离开。调用方保证串行执行。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { encodeWebQr } from '@qn/codex-client'
import {
  ACCOUNT_JOIN_TTL_MS, ACCOUNT_MAX_NAME_LENGTH, ACCOUNT_RECOVERY_PREFIX, accountJoinProofMessage, encodeAccountInvite,
  ownHubDevices, parseAccountInvite, parseAccountJoinRequest, parseStatementBody,
  type AccountEnrollRequest, type AccountEnrollResult, type AccountInvite, type AccountJoinDevice, type AccountJoinRequest, type AccountKeyRequest, type AccountKeyResult, type AccountMember,
  type AccountStatement, type NodeEnableParams, type NodeStatus,
} from '@qn/protocol'
import type { AccountAutoCreateResult, AccountInviteInfo, AccountJoinTicket, Target } from '../../shared/backendApi'
import { RouterError } from '../router'
import {
  accountIdOf, accountPublicKeyOf, decodeRecoveryCode, encodeRecoveryCode, generateAccountKeyPair,
  isAccountPublicKey, newAccountMemberId,
} from '../../../../../packages/server/src/account/crypto'
import { KEY_PENDING_MESSAGE, type Account, type AccountCore, type AccountHubAccess } from './core'
import { JoinRequests, joinCode, joinCommit, newJoinToken } from './joinRequests'
import { NodeRequestError, nodeEnroll, nodeJoinRequest, nodeProbe } from './nodeClient'
import { hasManualName, mergeAccount, renameMember, signMember, signRevoke } from './roster'
import type { AccountKeys } from './store'
import type { NodeEndpoint } from './route'
import type { AccountSync } from './sync'

/** 常见做法是在公司复制、回家再粘贴，几分钟不够用。 */
export const INVITE_TTL_MS = 24 * 60 * 60_000
const HEX64 = /^[0-9a-f]{64}$/
const JOIN_POLL_MS = 2_000

type Prepared = { fingerprint: string; hostname: string; platform: string }

/** 本机发出的加入申请。每台在线的电脑一份，先获准的生效。 */
type JoinPeer = { endpoint: NodeEndpoint; id: string; name: string; code: string; accountPublicKey: string }
type JoinApplication = {
  member: AccountKeys['member']; prepared: Prepared; device: AccountJoinDevice; peers: JoinPeer[]; expiresAt: number
}

const displayName = (value: string): string =>
  value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, ACCOUNT_MAX_NAME_LENGTH) || 'QingCode'

export function machineName(member: AccountMember, target: Target | undefined): string {
  return target?.kind === 'ssh' && target.name.trim() && !hasManualName(member) ? displayName(target.name) : member.name
}

const digestOf = (value: string) => createHash('sha256').update(value).digest()

/** 收到的私钥必须与账户公钥成对，否则当作没有。 */
function matchingKey(publicKey: string, privateKey: string | undefined): string | undefined {
  try {
    return privateKey !== undefined && accountPublicKeyOf(privateKey) === publicKey ? privateKey : undefined
  } catch {
    return undefined
  }
}

function newMemberKeys(): AccountKeys['member'] {
  return { id: newAccountMemberId(), ...generateAccountKeyPair() }
}

function parseEnrollRequest(value: unknown): AccountEnrollRequest | null {
  const request = value as Partial<AccountEnrollRequest> | null
  if (!request || typeof request.code !== 'string' || typeof request.name !== 'string' ||
      (request.kind !== 'phone' && request.kind !== 'desktop') || !isAccountPublicKey(request.publicKey)) return null
  const node = request.node
  if (node !== undefined && (request.kind !== 'desktop' || typeof node.fingerprint !== 'string' ||
      !HEX64.test(node.fingerprint) || typeof node.name !== 'string' || typeof node.platform !== 'string')) return null
  return request as AccountEnrollRequest
}

export class AccountMembers {
  readonly requests: JoinRequests
  private application: JoinApplication | undefined

  constructor(private readonly core: AccountCore, private readonly sync: AccountSync) {
    this.requests = new JoinRequests(() => core.deps.now())
  }

  private async hubAccount(): Promise<{ hub: AccountHubAccess; address: NonNullable<ReturnType<AccountHubAccess['accountHub']>> }> {
    const hub = await this.core.deps.hub()
    const address = hub.accountHub()
    if (!address) throw new RouterError('not_found', '请先登录 QingCode Hub')
    return { hub, address }
  }

  private async requireNone(): Promise<void> {
    if (await this.core.current()) throw new RouterError('invalid_params', '这台电脑已经在账户中，请先退出账户')
  }

  private async status(targetId: string): Promise<NodeStatus> {
    try {
      return await this.core.deps.targets.requestAdmin(targetId, 'node.status') as NodeStatus
    } catch (error) {
      // 账户互联之前的 daemon 没有 node.* 方法，原始报错看不出该怎么处理。
      if (error instanceof RouterError && error.code === 'method') {
        throw new RouterError('method', '该设备的 Server 版本过旧，不支持账户互联，请强制更新 Server 后重试')
      }
      throw error
    }
  }

  private prepare(targetId: string): Promise<Prepared> {
    return this.core.deps.targets.requestAdmin(targetId, 'node.prepare') as Promise<Prepared>
  }

  private async saveStatements(incoming: readonly AccountStatement[]): Promise<void> {
    const { publicKey } = (await this.core.require()).keys
    await this.core.store.updateState((state) => {
      state.statements = mergeAccount(publicKey, state.statements, incoming).statements
    })
  }

  /** 生成账户密钥，登记本机 desktop 成员，并把本机启用为节点；失败时不留下账户。 */
  async create(autostart: boolean): Promise<void> {
    await this.requireNone()
    await this.hubAccount()
    await this.core.connectLocal()
    const account = generateAccountKeyPair()
    const member = newMemberKeys()
    const statement = signMember(account.privateKey, account.publicKey, {
      id: member.id, kind: 'desktop', name: displayName(this.core.deps.hostname()), publicKey: member.publicKey,
    }, this.core.deps.now())
    await this.core.store.writeKeys({ publicKey: account.publicKey, privateKey: account.privateKey, member })
    try {
      await this.saveStatements([statement])
      await this.enableNode('local', autostart)
    } catch (error) {
      await this.core.store.clear()
      throw error
    }
  }

  /**
   * 登录 Hub 后自动创建账户。同一个 Hub 上已有账户时不能再建一个，否则两批设备互不相通；
   * 有电脑离线、无法确认时也不建，留给用户决定。
   */
  async autoCreate(autostart: boolean): Promise<AccountAutoCreateResult> {
    const { core } = this
    if (await core.current()) return 'joined'
    const { hub } = await this.hubAccount()
    // 管理员登录码会列出其他用户的设备，与本人的账户无关。
    const devices = ownHubDevices(await hub.devices())
    await core.connectLocal()
    await this.status('local')
    const { fingerprint } = await this.prepare('local')
    // 本机手机网关的 Hub 共享也是一条设备记录，关闭共享后一直离线，不能算作另一台电脑。
    const shared = hub.status().deviceId
    const others = devices.filter((device) => device.fingerprint !== fingerprint && device.id !== shared)
    const states = await Promise.all(others.slice(0, 64).map(async (device) => {
      if (!device.online) return 'unknown'
      try {
        const probe = await nodeProbe(core.deps.http, {
          fingerprint: device.fingerprint, routes: [{ host: device.host, port: device.port }],
        })
        return probe.account ? 'account' : 'none'
      } catch {
        return 'unknown'
      }
    }))
    if (states.includes('account')) return 'exists'
    if (states.includes('unknown') || others.length > 64) return 'unverified'
    await this.create(autostart)
    return 'created'
  }

  async join(code: string, autostart: boolean): Promise<void> {
    const joined = await this.core.current()
    if (joined && !joined.keys.privateKey && code.startsWith(ACCOUNT_RECOVERY_PREFIX)) return this.restoreKey(joined, code)
    await this.requireNone()
    const invite = parseAccountInvite(code)
    if (invite) return this.joinByInvite(invite, autostart)
    if (code.trim().startsWith(ACCOUNT_RECOVERY_PREFIX)) return this.recover(code, autostart)
    throw new RouterError('invalid_params', '请粘贴加入链接或恢复码')
  }

  private async prepareJoin(): Promise<Prepared> {
    await this.core.connectLocal()
    if ((await this.status('local')).enabled) {
      throw new RouterError('invalid_params', '本机节点仍在运行旧账户，请先退出账户再加入')
    }
    return this.prepare('local')
  }

  /** 向账户里在线的电脑逐台申请。Hub 给出的地址和指纹可能被替换，靠用户核对数字发现。 */
  async requestJoin(): Promise<AccountJoinTicket> {
    const { core } = this
    await this.cancelJoin()
    await this.requireNone()
    const { hub } = await this.hubAccount()
    const prepared = await this.prepareJoin()
    const devices = ownHubDevices(await hub.devices()).filter((device) => device.online && device.fingerprint !== prepared.fingerprint)
    const member = newMemberKeys()
    const device: AccountJoinDevice = {
      member: 'desktop', name: displayName(core.deps.hostname()), publicKey: member.publicKey,
      node: { fingerprint: prepared.fingerprint, name: displayName(prepared.hostname), platform: prepared.platform.slice(0, 32) },
    }
    const failures: NodeRequestError[] = []
    const peers = (await Promise.all(devices.slice(0, 64).map(async ({ fingerprint, host, port }): Promise<JoinPeer[]> => {
      const endpoint: NodeEndpoint = { fingerprint, routes: [{ host, port }] }
      try {
        if (!(await nodeProbe(core.deps.http, endpoint)).account) return []
        const nonce = newJoinToken()
        const commit = joinCommit(device, nonce)
        const proof = hub.loginProof(accountJoinProofMessage(fingerprint, commit), fingerprint)
        if (!proof) return []
        const opened = await nodeJoinRequest(core.deps.http, endpoint, { kind: 'open', ...device, commit, proof })
        if (!opened || !isAccountPublicKey(opened.accountPublicKey)) return []
        await nodeJoinRequest(core.deps.http, endpoint, { kind: 'reveal', id: opened.id, nonce })
        const { id, name, accountPublicKey } = opened
        return [{ endpoint, id, name, accountPublicKey, code: joinCode({ commit, nonce, peerNonce: opened.nonce, accountPublicKey, fingerprint }) }]
      } catch (error) {
        if (error instanceof NodeRequestError) failures.push(error)
        return []
      }
    }))).flat()
    if (!peers.length) throw this.joinFailure(failures)
    this.application = { member, prepared, device, peers, expiresAt: core.deps.now() + ACCOUNT_JOIN_TTL_MS }
    return { peers: peers.map(({ name, code }) => ({ name, code })), expiresAt: this.application.expiresAt }
  }

  /** 服务器不处理申请，它们的回应没有参考价值，优先说明电脑那边的原因。 */
  private joinFailure(failures: readonly NodeRequestError[]): RouterError {
    if (failures.some((error) => error.code === 'not_found' || error.code === 'invalid_code')) {
      return new RouterError('connect_failed', '原来的电脑版本过旧，请更新 QingCode 和 Server 后重试，或使用加入链接')
    }
    const refused = failures.find((error) => error.code === 'unavailable') ?? failures.find((error) => error.code === 'denied')
    return new RouterError('connect_failed', refused?.message ?? '没有找到可以批准的电脑，请打开原来电脑上的 QingCode 并登录同一个 Hub')
  }

  /** 等任意一台电脑允许。不占用变更队列，取得结果后再由调用方串行写入。 */
  async awaitJoin(): Promise<(autostart: boolean) => Promise<void>> {
    const { core } = this
    const application = this.application
    if (!application) throw new RouterError('not_found', '加入申请已失效，请重新申请')
    const { device, member, prepared } = application
    let reason = '加入申请已过期，请重新申请'
    while (application.peers.length && core.deps.now() < application.expiresAt) {
      for (const peer of [...application.peers]) {
        try {
          const enrolled = await nodeEnroll(core.deps.http, peer.endpoint, {
            code: peer.id, kind: device.member, name: device.name, publicKey: device.publicKey, ...(device.node ? { node: device.node } : {}),
          })
          // 用户核对的数字只对应这个账户。
          if (enrolled.accountPublicKey !== peer.accountPublicKey) throw new NodeRequestError('节点返回了无效响应', 'invalid_response')
          if (this.application !== application) throw new RouterError('cancelled', '已取消加入申请')
          application.peers = application.peers.filter((item) => item !== peer)
          await this.cancelJoin()
          return (autostart) => this.adopt(enrolled, member, prepared, autostart)
        } catch (error) {
          if (this.application !== application) throw new RouterError('cancelled', '已取消加入申请')
          if (!(error instanceof NodeRequestError)) throw error
          // 断线和对方暂时没有回应时继续等。
          if (['pending', 'unreachable', 'timeout', 'unavailable'].includes(error.code)) continue
          reason = error.code === 'denied' ? '对方电脑拒绝了加入申请'
            : error.code === 'invalid_code' ? '加入申请已失效，请重新申请' : error.message
          application.peers = application.peers.filter((item) => item !== peer)
        }
      }
      if (application.peers.length) await new Promise((resolve) => setTimeout(resolve, core.deps.joinPollMs ?? JOIN_POLL_MS))
      if (this.application !== application) throw new RouterError('cancelled', '已取消加入申请')
    }
    await this.cancelJoin()
    throw new RouterError('forbidden', reason)
  }

  /** 撤回还没处理的申请，让对方电脑上的提示一并消失。 */
  async cancelJoin(): Promise<void> {
    const application = this.application
    this.application = undefined
    await Promise.allSettled((application?.peers ?? []).map((peer) =>
      nodeJoinRequest(this.core.deps.http, peer.endpoint, { kind: 'cancel', id: peer.id })))
  }

  private async joinByInvite(invite: AccountInvite, autostart: boolean): Promise<void> {
    const { core } = this
    const prepared = await this.prepareJoin()
    const member = newMemberKeys()
    const name = displayName(core.deps.hostname())
    let enrolled: AccountEnrollResult
    try {
      enrolled = await nodeEnroll(core.deps.http, {
        fingerprint: invite.fp,
        routes: [{ host: invite.host, port: invite.port }],
        ...(invite.lan ? { lan: [invite.lan] } : {}),
      }, {
        code: invite.code, kind: 'desktop', name, publicKey: member.publicKey,
        node: { fingerprint: prepared.fingerprint, name: displayName(prepared.hostname), platform: prepared.platform.slice(0, 32) },
      })
    } catch (error) {
      throw new RouterError('connect_failed', error instanceof Error ? error.message : '无法加入账户')
    }
    await this.adopt(enrolled, member, prepared, autostart)
  }

  /** 核对对方签发的成员声明，保存账户并启用本机节点。 */
  private async adopt(enrolled: AccountEnrollResult, member: AccountKeys['member'], prepared: Prepared, autostart: boolean): Promise<void> {
    const { core } = this
    await this.requireNone()
    if (!isAccountPublicKey(enrolled.accountPublicKey)) throw new RouterError('invalid_response', '节点返回了无效响应')
    const { statements, roster } = mergeAccount(enrolled.accountPublicKey, enrolled.statements)
    // 回包必须用账户密钥签出本机成员，否则无法确认对方持有该账户。
    const self = roster.members.find((item) => item.id === enrolled.memberId)
    if (self?.kind !== 'desktop' || self.publicKey !== member.publicKey) {
      throw new RouterError('invalid_response', '节点返回了无效响应')
    }
    const node = enrolled.node
    if (node && !roster.members.some((item) => item.id === node.memberId && item.fingerprint === prepared.fingerprint)) {
      throw new RouterError('invalid_response', '节点返回了无效响应')
    }
    const enable: NodeEnableParams | undefined = node && {
      accountPublicKey: enrolled.accountPublicKey, memberId: node.memberId, name: displayName(prepared.hostname),
      hub: node.hub, device: node.device, secret: node.secret, statements, autostart,
    }
    const privateKey = matchingKey(enrolled.accountPublicKey, enrolled.accountPrivateKey)
    await core.store.writeKeys({
      publicKey: enrolled.accountPublicKey,
      ...(privateKey ? { privateKey } : {}),
      member: { ...member, id: enrolled.memberId },
      ...(enable ? { pendingEnable: enable } : {}),
    })
    await core.store.updateState((state) => {
      state.statements = statements
      if (node) {
        state.localNodeId = node.memberId
        state.targets['local'] = node.memberId
        state.devices[node.memberId] = node.device.id
      }
    })
    await this.enablePending()
  }

  /**
   * 早先版本加入的电脑没有账户密钥，向账户里的其他电脑领取。
   * 对方要是新版并开着 QingCode，领不到就等下一轮。
   */
  async claimKey(): Promise<boolean> {
    const { core } = this
    const account = await core.current()
    if (!account || account.keys.privateKey) return false
    const { publicKey } = account.keys
    const computers = account.roster.members.filter((member) =>
      member.kind === 'node' && member.id !== account.state.localNodeId && core.desktopIdOf(account, member))
    for (const node of computers) {
      const privateKey = matchingKey(publicKey, await this.sync.accountKey(node).catch(() => undefined))
      if (!privateKey) continue
      // 期间可能换了账户。
      await core.store.updateKeys((keys) => keys.publicKey === publicKey ? { ...keys, privateKey } : keys)
      return true
    }
    return false
  }

  /** 能发放账户密钥的电脑都不在了时，用恢复码补上，身份、节点和连接都不变。 */
  private async restoreKey(account: Account, code: string): Promise<void> {
    const recovered = decodeRecoveryCode(code)
    if (!recovered) throw new RouterError('invalid_params', '恢复码无效，请检查是否抄写完整')
    if (accountIdOf(recovered.publicKey) !== account.accountId) {
      throw new RouterError('invalid_params', '这个恢复码属于另一个账户')
    }
    await this.core.store.updateKeys((keys) => ({ ...keys, privateKey: recovered.privateKey }))
  }

  /** 加入后启用本机节点；设备密钥只在这里保存过，失败时留到本机下次就绪重试。 */
  async enablePending(): Promise<void> {
    const account = await this.core.current()
    const pending = account?.keys.pendingEnable
    if (!account || !pending) return
    try {
      const status = await this.core.deps.targets.requestAdmin('local', 'node.enable', {
        ...pending, statements: account.state.statements,
      }) as NodeStatus
      await this.core.store.updateKeys(({ pendingEnable: _done, ...keys }) => keys)
      await this.recordNode('local', pending.memberId, status)
    } catch (error) {
      await this.core.store.updateState((state) => {
        state.nodes[pending.memberId] = {
          ...state.nodes[pending.memberId], error: error instanceof Error ? error.message : '无法启用本机节点',
        }
      })
    }
  }

  /** 用恢复码接管账户。名单不在恢复码里，从 Hub 上属于本账户的节点收回。 */
  private async recover(code: string, autostart: boolean): Promise<void> {
    const { core } = this
    const account = decodeRecoveryCode(code)
    if (!account) throw new RouterError('invalid_params', '恢复码无效，请检查是否抄写完整')
    const { hub } = await this.hubAccount()
    const devices = await hub.devices()
    await core.connectLocal()
    const member = newMemberKeys()
    const statement = signMember(account.privateKey, accountPublicKeyOf(account.privateKey), {
      id: member.id, kind: 'desktop', name: displayName(core.deps.hostname()), publicKey: member.publicKey,
    }, core.deps.now())
    await core.store.writeKeys({ publicKey: account.publicKey, privateKey: account.privateKey, member })
    await this.saveStatements([statement])
    const accountId = accountIdOf(account.publicKey)
    // Hub 给出的地址和指纹不作为信任依据：节点身份只认回包里账户签过名的声明。
    await Promise.allSettled(devices.slice(0, 64).map(async (device) => {
      const endpoint = { fingerprint: device.fingerprint, routes: [{ host: device.host, port: device.port }] }
      const probe = await nodeProbe(core.deps.http, endpoint)
      if (probe.account !== accountId || !probe.memberId) return
      await this.sync.login({
        id: probe.memberId, kind: 'node', name: device.name, seq: 0, addedAt: 0,
        fingerprint: device.fingerprint, routes: endpoint.routes,
      })
    }))
    const found = await core.require()
    await core.store.updateState((state) => {
      for (const node of found.roster.members) {
        const device = node.kind === 'node' ? devices.find((item) => item.fingerprint === node.fingerprint) : undefined
        if (device) state.devices[node.id] = device.id
      }
    })
    try {
      await this.enableNode('local', autostart)
    } catch (error) {
      // 恢复码已经生效，本机节点可以稍后从「可加入的机器」里添加。
      if (!(error instanceof Error)) throw error
    }
  }

  private async recordNode(targetId: string, memberId: string, status: NodeStatus): Promise<void> {
    await this.core.store.updateState((state) => {
      state.targets[targetId] = memberId
      if (targetId === 'local') state.localNodeId = memberId
      state.nodes[memberId] = {
        autostart: status.autostart, autostartSupported: status.autostartSupported, online: true,
        ...(status.lan.length ? { lan: status.lan } : {}),
        ...(status.error ? { error: status.error } : {}),
      }
    })
  }

  /** 用本机的 Hub 登录为机器登记设备，只把设备密钥交给目标机。 */
  private async enableNode(targetId: string, autostart: boolean, sshName?: string): Promise<void> {
    const { core } = this
    const account = await core.requireKey()
    const status = await this.status(targetId)
    if (status.enabled && status.accountId && status.accountId !== account.accountId) {
      throw new RouterError('invalid_params', '该设备已加入其他账户，请先在原账户中停用')
    }
    if (status.enabled && status.memberId && core.member(account, status.memberId)) {
      await this.recordNode(targetId, status.memberId, status)
      return
    }
    const { hub, address } = await this.hubAccount()
    const prepared = await this.prepare(targetId)
    // Hub 的独立设备列表仍用系统主机名，连接别名仅在账户内同步。
    const { device, secret } = await hub.registerNode({
      name: displayName(prepared.hostname), fingerprint: prepared.fingerprint,
    })
    let memberId: string
    let enabled: NodeStatus
    let statement: AccountStatement
    try {
      memberId = newAccountMemberId()
      const node = this.nodeStatement(account, memberId, prepared, device,
        targetId === 'local' ? account.keys.member.id : undefined, sshName)
      statement = node.statement
      const params: NodeEnableParams = {
        accountPublicKey: account.keys.publicKey, memberId, name: node.name, hub: address,
        device: { id: device.id, host: device.host, port: device.port }, secret,
        statements: mergeAccount(account.keys.publicKey, account.state.statements, [statement]).statements,
        autostart,
      }
      enabled = await core.deps.targets.requestAdmin(targetId, 'node.enable', params) as NodeStatus
    } catch (error) {
      await hub.revoke(device.id).catch(() => undefined)
      // 回包丢失时节点可能已经启用，一并停掉。
      await core.deps.targets.requestAdmin(targetId, 'node.disable').catch(() => undefined)
      throw error
    }
    await this.saveStatements([statement, ...this.replaced(account, prepared.fingerprint)])
    await core.store.updateState((state) => { state.devices[memberId] = device.id })
    await this.recordNode(targetId, memberId, enabled)
    await this.revokeDevices(account, this.sameMachine(account, prepared.fingerprint))
  }

  private nodeStatement(
    account: Account & { privateKey: string }, memberId: string, prepared: Prepared,
    route: { host: string; port: number }, desktopId: string | undefined,
    sshName?: string,
  ): { name: string; statement: AccountStatement } {
    // 同一台机器重新加入时，手动设备名及其优先级一起保留。
    const previous = this.sameMachine(account, prepared.fingerprint).at(-1)
    const manual = previous && hasManualName(previous)
    const name = manual ? previous.name : displayName(sshName?.trim() || previous?.name || prepared.hostname)
    const nameSource = manual ? 'manual' : sshName ? { sshDesktopId: account.keys.member.id } : undefined
    const statement = signMember(account.privateKey, account.keys.publicKey, {
      id: memberId, kind: 'node', name, ...(nameSource ? { nameSource } : {}),
      fingerprint: prepared.fingerprint,
      routes: [{ host: route.host, port: route.port }], platform: prepared.platform.slice(0, 32),
      ...(desktopId ? { desktopId } : {}),
    }, this.core.deps.now())
    return { name, statement }
  }

  private sameMachine(account: Account, fingerprint: string): AccountMember[] {
    return account.roster.members.filter((member) => member.kind === 'node' && member.fingerprint === fingerprint)
  }

  /** 同一台机器重新加入时撤销旧的节点身份。 */
  private replaced(account: Account & { privateKey: string }, fingerprint: string): AccountStatement[] {
    return this.sameMachine(account, fingerprint)
      .map((member) => signRevoke(account.privateKey, account.keys.publicKey, member, this.core.deps.now()))
  }

  private async revokeDevices(account: Account, members: readonly AccountMember[]): Promise<void> {
    if (members.length === 0) return
    const hub = await this.core.deps.hub()
    for (const member of members) {
      const device = account.state.devices[member.id]
      if (device) await hub.revoke(device).catch(() => undefined)
    }
    await this.core.store.updateState((state) => {
      for (const member of members) delete state.devices[member.id]
    })
  }

  /** 还没用过的链接继续有效，避免再次打开页面就让已经发出去的那份失效。 */
  async invite(renew: boolean): Promise<AccountInviteInfo> {
    const { core } = this
    const account = await core.requireKey()
    await core.connectLocal()
    const status = await this.status('local')
    const node = core.member(account, account.state.localNodeId)
    const route = node?.routes?.[0]
    if (!status.enabled || !status.running || !node?.fingerprint || !route) {
      throw new RouterError('not_connected', '请先在本机启用节点并等待它运行')
    }
    await this.listen()
    const now = core.deps.now()
    const saved = account.keys.invite
    const pending = !renew && saved && saved.expiresAt > now ? saved
      : { code: randomBytes(16).toString('base64url'), expiresAt: now + INVITE_TTL_MS }
    if (pending !== saved) await core.store.updateKeys((keys) => ({ ...keys, invite: pending }))
    const { code, expiresAt } = pending
    const invite: AccountInvite = {
      host: route.host, port: route.port, fp: node.fingerprint, name: node.name, code,
    }
    let link = encodeAccountInvite({ ...invite, ...(status.lan[0] ? { lan: status.lan[0] } : {}) })
    let rows = encodeWebQr(link)
    // 局域网提示放不进二维码时保留 Hub 地址和同一个加入码。
    if (!rows && status.lan[0]) {
      link = encodeAccountInvite(invite)
      rows = encodeWebQr(link)
    }
    return { link, rows: rows ?? [], expiresAt }
  }

  async listen(): Promise<void> {
    await this.core.deps.targets.requestAdmin('local', 'node.enroll.listen')
  }

  /** 只接收登录了同一个 Hub 的设备，再交给用户核对。 */
  private async receiveJoin(account: Account | null, request: AccountJoinRequest): Promise<unknown> {
    if (request.kind === 'cancel') {
      this.requests.cancel(request.id)
      return { ok: true }
    }
    const fingerprint = account && this.core.member(account, account.state.localNodeId)?.fingerprint
    if (!account?.keys.privateKey || !fingerprint) throw new RouterError('unavailable', KEY_PENDING_MESSAGE)
    const { publicKey } = account.keys
    if (request.kind === 'reveal') {
      if (!this.requests.reveal(publicKey, fingerprint, request.id, request.nonce)) {
        throw new RouterError('denied', '加入申请已失效，请重新申请')
      }
      return { ok: true }
    }
    const hub = await this.core.deps.hub()
    const message = accountJoinProofMessage(fingerprint, request.commit)
    const proof = hub.loginProof(message)
    if (!proof) throw new RouterError('unavailable', '对方电脑没有登录 Hub，请在那台电脑上登录同一个 Hub 后重试')
    const matches = (value: string) => timingSafeEqual(digestOf(value), digestOf(request.proof))
    const verified = matches(proof) || await hub.alternateJoinProof?.(message).then((value) => !!value && matches(value))
    if (!verified || !isAccountPublicKey(request.publicKey)) {
      throw new RouterError('denied', '两台设备登录的不是同一个 Hub 账号')
    }
    const opened = this.requests.open(publicKey, request)
    if (!opened) throw new RouterError('unavailable', '对方电脑暂停接收加入申请，请 10 分钟后重试，或使用加入链接')
    return { ...opened, name: displayName(this.core.deps.hostname()), accountPublicKey: publicKey }
  }

  /** 节点网关转交的加入请求。 */
  async enroll(payload: unknown): Promise<void> {
    const event = payload as { id?: unknown; request?: unknown } | null
    if (typeof event?.id !== 'string') return
    const id = event.id
    const reply = (body: Record<string, unknown>) =>
      this.core.deps.targets.requestAdmin('local', 'node.enroll.reply', { id, ...body })
    const reject = (code: 'invalid_code' | 'unavailable' | 'pending' | 'denied', message: string) => reply({ ok: false, error: { code, message } })
    const account = await this.core.current()
    const claim = event.request as Partial<AccountKeyRequest> | null
    if (claim?.kind === 'key') {
      const privateKey = account?.keys.privateKey
      if (!account || !privateKey || this.core.member(account, claim.memberId)?.kind !== 'desktop') {
        await reject('unavailable', KEY_PENDING_MESSAGE)
      } else await reply({ ok: true, result: { accountPrivateKey: privateKey } satisfies AccountKeyResult })
      return
    }
    const join = parseAccountJoinRequest(event.request)
    if (join) {
      try {
        await reply({ ok: true, result: await this.receiveJoin(account, join) })
      } catch (error) {
        if (!(error instanceof RouterError)) throw error
        await reply({ ok: false, error: { code: error.code, message: error.message } })
      }
      return
    }
    const request = parseEnrollRequest(event.request)
    const answer = account?.keys.privateKey && request ? this.requests.take(account.keys.publicKey, request) : null
    if (answer === 'pending' || answer === 'denied') {
      await reject(answer, answer === 'pending' ? '等待对方电脑允许' : '对方电脑拒绝了加入申请')
      return
    }
    const pending = account?.keys.invite
    if (!account?.keys.privateKey || !request || (answer !== 'approved' && (!pending || this.core.deps.now() > pending.expiresAt ||
        !timingSafeEqual(digestOf(request.code), digestOf(pending.code))))) {
      await reject('invalid_code', '加入码无效或已过期')
      return
    }
    // 单次使用：后续步骤失败也要重新生成。
    if (answer !== 'approved') await this.core.store.updateKeys(({ invite: _used, ...keys }) => keys)
    const signer = { ...account, privateKey: account.keys.privateKey }
    const memberId = newAccountMemberId()
    const statements = [signMember(signer.privateKey, signer.keys.publicKey, {
      id: memberId, kind: request.kind, name: displayName(request.name), publicKey: request.publicKey,
    }, this.core.deps.now())]
    let registered: { hub: AccountHubAccess; deviceId: string; memberId: string; fingerprint: string } | undefined
    try {
      let node: AccountEnrollResult['node']
      if (request.node) {
        const { hub, address } = await this.hubAccount()
        const { device, secret } = await hub.registerNode({
          name: displayName(request.node.name), fingerprint: request.node.fingerprint,
        })
        const nodeId = newAccountMemberId()
        registered = { hub, deviceId: device.id, memberId: nodeId, fingerprint: request.node.fingerprint }
        statements.push(this.nodeStatement(signer, nodeId, {
          fingerprint: request.node.fingerprint, hostname: request.node.name, platform: request.node.platform,
        }, device, memberId).statement, ...this.replaced(signer, request.node.fingerprint))
        node = { memberId: nodeId, hub: address, device: { id: device.id, host: device.host, port: device.port }, secret }
      }
      const result: AccountEnrollResult = {
        accountPublicKey: signer.keys.publicKey, memberId,
        statements: mergeAccount(signer.keys.publicKey, signer.state.statements, statements).statements,
        ...(request.kind === 'desktop' ? { accountPrivateKey: signer.privateKey } : {}),
        ...(node ? { node } : {}),
      }
      await reply({ ok: true, result })
    } catch (error) {
      if (registered) await registered.hub.revoke(registered.deviceId).catch(() => undefined)
      await reject('unavailable', '无法完成加入，请重新生成加入码').catch(() => undefined)
      throw error
    }
    await this.saveStatements(statements)
    if (registered) {
      const { memberId: nodeId, deviceId, fingerprint } = registered
      await this.core.store.updateState((state) => { state.devices[nodeId] = deviceId })
      await this.revokeDevices(account, this.sameMachine(account, fingerprint))
    }
    this.core.onRosterChanged()
  }

  /**
   * 已配对的手机经配对连接免扫码加入。deviceId 由手机网关按令牌认定，不取自请求内容。
   * 带 accountId 表示手机已在账户里，只登记它对应哪条配对，不新增成员。
   */
  async enrollPhone(input: { deviceId: string; name: string; publicKey: string; accountId?: string }): Promise<AccountEnrollResult> {
    const { core } = this
    const account = await core.require()
    if (!isAccountPublicKey(input.publicKey)) throw new RouterError('invalid_params', '参数无效')
    const pairedAt = await core.deps.pairings.pairedAt(input.deviceId)
    if (pairedAt === null) throw new RouterError('forbidden', '手机的配对已解除')
    if (input.accountId !== undefined && input.accountId !== account.accountId) {
      throw new RouterError('not_found', '这台手机在其他账户中')
    }
    const existing = account.roster.members.find((member) => member.kind === 'phone' && member.publicKey === input.publicKey)
    const localNodeId = core.member(account, account.state.localNodeId)?.id
    const local = localNodeId ? { localNodeId } : {}
    const privateKey = account.keys.privateKey
    if (!privateKey) {
      // 不能签发成员。手机已在账户里时登记配对，它被移出账户后这条配对也随之解除。
      if (!existing || input.accountId === undefined) throw new RouterError('forbidden', KEY_PENDING_MESSAGE)
      await core.store.updateState((state) => {
        state.phones[existing.id] = [...(state.phones[existing.id] ?? []).filter((id) => id !== input.deviceId), input.deviceId]
      })
      return { accountPublicKey: account.keys.publicKey, memberId: existing.id, statements: account.state.statements, ...local }
    }
    if (!existing) {
      if (input.accountId !== undefined) throw new RouterError('not_found', '账户中没有这个成员')
      // 被移出账户的手机不能凭之前的配对自行回来，重新配对才算再次同意。
      if (this.removedAt(account, input.publicKey) >= pairedAt) throw new RouterError('forbidden', '这台手机已被移出账户')
    }
    const memberId = existing?.id ?? newAccountMemberId()
    const now = core.deps.now()
    // 同一条配对换了密钥，说明手机退出后重新加入，旧身份随之作废。
    const replaced = account.roster.members.filter((member) =>
      member.id !== memberId && account.state.phones[member.id]?.includes(input.deviceId))
    const added = [
      ...(existing ? [] : [signMember(privateKey, account.keys.publicKey, {
        id: memberId, kind: 'phone', name: displayName(input.name), publicKey: input.publicKey,
      }, now)]),
      ...replaced.map((member) => signRevoke(privateKey, account.keys.publicKey, member, now)),
    ]
    const { statements } = await core.store.updateState((state) => {
      state.statements = mergeAccount(account.keys.publicKey, state.statements, added).statements
      const linked = [...replaced.map((member) => member.id), memberId].flatMap((id) => state.phones[id] ?? [])
      for (const member of replaced) delete state.phones[member.id]
      state.phones[memberId] = [...new Set(linked.filter((id) => id !== input.deviceId)), input.deviceId]
    })
    if (added.length) core.onRosterChanged()
    return { accountPublicKey: account.keys.publicKey, memberId, statements, ...local }
  }

  /** 使用这把公钥的手机最近一次被移出账户的时间，没有则为 -Infinity。 */
  private removedAt(account: Account, publicKey: string): number {
    const bodies = account.state.statements.map((item) => parseStatementBody(item.payload))
    const ids = new Set(bodies.flatMap((body) =>
      body?.type === 'member' && body.member.publicKey === publicKey ? [body.member.id] : []))
    return Math.max(-Infinity, ...bodies.flatMap((body) => body?.type === 'revoke' && ids.has(body.id) ? [body.seq] : []))
  }

  /** 已撤销的手机同时解除配对，否则它仍能经这台电脑访问。撤销可能来自另一台电脑。 */
  async dropRevokedPhones(): Promise<void> {
    const { core } = this
    const account = await core.current()
    if (!account) return
    for (const [memberId, devices] of Object.entries(account.state.phones)) {
      if (!account.roster.revoked.includes(memberId)) continue
      for (const id of devices) await core.deps.pairings.revoke(id)
      await core.store.updateState((state) => { delete state.phones[memberId] })
    }
  }

  /** 配对在本机解除后，把手机移出账户。只解除它更早留下的配对时，保留账户身份。 */
  async pairingsRevoked(deviceIds: readonly string[]): Promise<void> {
    const { core } = this
    const account = await core.current()
    if (!account) return
    for (const [memberId, devices] of Object.entries(account.state.phones)) {
      // 还没有账户密钥时移不出成员，只解除与自己的配对。
      if (account.keys.privateKey && deviceIds.includes(devices.at(-1)!) && core.member(account, memberId)) await this.removeMember(memberId)
    }
    await core.store.updateState((state) => {
      for (const [memberId, devices] of Object.entries(state.phones)) {
        const kept = devices.filter((id) => !deviceIds.includes(id))
        if (kept.length) state.phones[memberId] = kept
        else delete state.phones[memberId]
      }
    })
  }

  async recoveryCode(): Promise<{ code: string }> {
    return { code: encodeRecoveryCode((await this.core.requireKey()).privateKey) }
  }

  async addMachine(targetId: string, autostart: boolean): Promise<void> {
    await this.core.requireKey()
    const target = (await this.core.targets()).find((item) => item.id === targetId)
    if (!target) throw new RouterError('not_found', '目标不存在')
    if (target.kind === 'direct') throw new RouterError('invalid_params', '请用本机或 SSH 连接把设备加入账户')
    await this.enableNode(targetId, autostart, target.kind === 'ssh' ? target.name : undefined)
    this.core.onRosterChanged()
  }

  /** 只有登记这台服务器的电脑可把 SSH 名称写入名单，避免多台电脑的别名互相覆盖。 */
  async syncSshNames(): Promise<void> {
    const { core } = this
    const account = await core.current()
    if (!account?.keys.privateKey) return
    const { keys, state, roster } = account
    const targets = new Map((await core.targets()).map((target) => [target.id, target]))
    const sshTargets = new Map<string, Target>()
    for (const [id, node] of Object.entries(state.targets)) {
      const target = targets.get(id)
      if (target?.kind === 'ssh' && !sshTargets.has(node)) sshTargets.set(node, target)
    }
    const changes: AccountStatement[] = []
    for (const member of roster.members) {
      if (member.kind !== 'node' || member.desktopId || member.id === state.localNodeId) continue
      const name = machineName(member, sshTargets.get(member.id))
      if (name === member.name) continue
      // 旧声明未记录名称来源，依据本机是否保存了 Hub 登记信息判断。
      const source = member.nameSource
      if (source === 'manual' || (source ? source.sshDesktopId !== keys.member.id : !state.devices[member.id])) continue
      // 自动改名只递增一位，避免升级时用当前时间盖过其他电脑尚未同步的手动改名。
      changes.push(renameMember(account.keys.privateKey, keys.publicKey, member, name, member.seq + 1, { sshDesktopId: keys.member.id }))
    }
    if (!changes.length) return
    await this.saveStatements(changes)
    core.onRosterChanged()
  }

  /** 重新签发成员声明，新名称随名单同步到各处。电脑在名单里有客户端和节点两个身份，一起改。 */
  async rename(memberId: string, name: string): Promise<void> {
    const { core } = this
    const account = await core.requireKey()
    const member = core.member(account, memberId)
    if (!member) throw new RouterError('not_found', '账户中没有这个成员')
    const next = displayName(name)
    const changed = core.deviceMembers(account, member).filter((item) => item.name !== next ||
      (item.kind === 'node' && !hasManualName(item)))
    if (!changed.length) return
    await this.saveStatements(changed.map((item) =>
      renameMember(account.privateKey, account.keys.publicKey, item, next, core.deps.now())))
    core.onRosterChanged()
  }

  /** 移除一台设备。电脑的客户端和节点身份一起撤销，否则它仍能访问账户里的其他设备。 */
  async removeMember(memberId: string): Promise<void> {
    const { core } = this
    const account = await core.requireKey()
    const member = core.member(account, memberId)
    if (!member) throw new RouterError('not_found', '账户中没有这个成员')
    if (member.id === account.keys.member.id) throw new RouterError('invalid_params', '移除本机请使用「退出账户」')
    const removed = core.deviceMembers(account, member).filter((item) => item.id !== account.keys.member.id)
    const nodes = removed.filter((item) => item.kind === 'node')
    await this.saveStatements(removed.map((item) => signRevoke(account.privateKey, account.keys.publicKey, item, core.deps.now())))
    // 同步节点要走网络，可能很久。手机经本机的配对先收回。
    let unpaired = true
    if (member.kind === 'phone') await this.dropRevokedPhones().catch(() => { unpaired = false })
    for (const node of nodes) {
      const mapped = Object.entries(account.state.targets).find(([, id]) => id === node.id)?.[0]
        ?? (account.state.localNodeId === node.id ? 'local' : undefined)
      // 先让它知道自己被撤销，再收回 Hub 地址，否则就联系不上了。
      await this.sync.rosterTo(node).catch(() => undefined)
      if (mapped && core.deps.targets.connectionOrigin(mapped)) {
        await core.deps.targets.requestAdmin(mapped, 'node.disable').catch(() => undefined)
      }
    }
    await this.sync.rosterAll()
    let failure: unknown
    for (const node of nodes) {
      const hub = await core.deps.hub()
      try {
        // 这台电脑没登录 Hub 时登记留在 Hub 上。名单已经撤销了它，凭登记什么也连不上。
        const device = !hub.accountHub() ? undefined : account.state.devices[node.id] ??
          (await hub.devices()).find((item) => item.fingerprint === node.fingerprint)?.id
        if (device) await hub.revoke(device)
      } catch (error) {
        failure = error
      }
      await core.store.updateState((state) => {
        delete state.devices[node.id]
        delete state.synced[node.id]
        delete state.nodes[node.id]
        for (const [targetId, id] of Object.entries(state.targets)) if (id === node.id) delete state.targets[targetId]
        if (state.localNodeId === node.id) delete state.localNodeId
      })
    }
    core.onRosterChanged()
    if (!unpaired) throw new RouterError('unavailable', '手机已移出账户，但未能解除配对，请在「我的设备」中重试')
    if (failure) throw new RouterError('connect_failed', '成员已移除，但 Hub 设备撤销失败，请在「Hub 上的其他登记」中撤销')
  }

  async setAutostart(targetId: string, enabled: boolean): Promise<void> {
    await this.core.require()
    const status = await this.core.deps.targets.requestAdmin(targetId, 'node.autostart', { enabled }) as NodeStatus
    const memberId = status.memberId
    if (memberId) await this.recordNode(targetId, memberId, status)
  }

  /** 停用本机节点，撤下本机在账户里的登记，删除保存的密钥。 */
  async leave(): Promise<void> {
    const { core } = this
    const account = await core.current()
    let enabled = false
    try {
      await core.connectLocal()
      enabled = (await this.status('local')).enabled
    } catch (error) {
      // 不在账户里时，旧版或未连接的本机服务没有节点可停。
      if (account) throw error
    }
    if (enabled) await core.deps.targets.requestAdmin('local', 'node.disable')
    if (account) {
      const own = account.roster.members.filter((member) =>
        member.id === account.keys.member.id || member.id === account.state.localNodeId)
      const privateKey = account.keys.privateKey
      if (privateKey) {
        await this.saveStatements(own.map((member) =>
          signRevoke(privateKey, account.keys.publicKey, member, core.deps.now())))
        await this.sync.rosterAll()
      }
      const node = own.find((member) => member.kind === 'node')
      if (node) {
        try {
          const hub = await core.deps.hub()
          const device = account.state.devices[node.id] ??
            (await hub.devices()).find((item) => item.fingerprint === node.fingerprint)?.id
          if (device) await hub.revoke(device)
        } catch {
          // 未登录 Hub 时设备记录留在 Hub 上，节点已经停用。
        }
      }
    }
    await this.forget()
  }

  /** 清掉本机的账户数据和自动添加的连接。 */
  async forget(): Promise<void> {
    this.core.generation++
    this.core.deps.targets.closeInternal()
    await this.core.store.clear()
    this.core.onRosterChanged()
  }
}
