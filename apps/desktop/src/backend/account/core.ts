// 账户各模块共用的依赖与状态读写。
import type { AccountHub, AccountMember, AccountRoster, AccountStatement } from '@qn/protocol'
import type { AccountLinkVia, HubDevice, HubStatus, Target, TargetState } from '../../shared/backendApi'
import { RouterError, type BackendRouter } from '../router'
import type { SecretCipher } from '../secretStore'
import { readTargets } from '../targetStore'
import { accountIdOf } from '../../../../../packages/server/src/account/crypto'
import type { NodeHttp } from './nodeClient'
import { mergeAccount, statementsDigest } from './roster'
import { AccountStore, type AccountKeys, type AccountState } from './store'

/** TargetManager 中账户功能用到的部分。 */
export type AccountTargets = {
  connectLocal(): Promise<void>
  closeInternal(): void
  state(id: string): TargetState
  connectionOrigin(id: string): 'ipc' | 'accelerated' | 'direct' | null
  connectionRoute(id: string): AccountLinkVia | null
  request(id: string, method: string, params?: unknown): Promise<unknown>
  requestAdmin(id: string, method: string, params?: unknown): Promise<unknown>
  updateTarget(target: Target): void
}

/** HubService 中账户功能用到的部分，登录 key 不经过这里。 */
export type AccountHubAccess = {
  status(): Pick<HubStatus, 'endpoint' | 'deviceId'>
  accountHub(): AccountHub | undefined
  loginProof(message: string, target?: string): string | undefined
  alternateJoinProof?(message: string): Promise<string | undefined>
  registerNode(node: { name: string; fingerprint: string }): Promise<{ device: HubDevice; secret: string }>
  revoke(id: string): Promise<unknown>
  devices(): Promise<HubDevice[]>
}

/** 手机网关的配对记录。手机免扫码加入以它为准，移出账户时一并解除。 */
export type AccountPairings = {
  /** 配对时间，已解除时为 null */
  pairedAt(deviceId: string): Promise<number | null>
  revoke(deviceId: string): Promise<void>
}

export type AccountDeps = {
  userData: string
  cipher: SecretCipher
  router: BackendRouter
  targets: AccountTargets
  hub(): Promise<AccountHubAccess>
  pairings: AccountPairings
  http: NodeHttp
  /** 申请加入后多久问一次对方，单测用更短的间隔 */
  joinPollMs?: number
  hostname(): string
  now(): number
}

export type Account = {
  keys: AccountKeys
  accountId: string
  state: AccountState
  roster: AccountRoster
}

export const KEY_PENDING_MESSAGE = '这台电脑还没有取得账户权限，请打开账户里另一台电脑上的 QingCode 后重试'

export class AccountCore {
  readonly store: AccountStore
  /** 离开账户后递增，让进行中的同步放弃写入。 */
  generation = 0
  /** 名单内容变化后触发。 */
  onRosterChanged: () => void = () => undefined

  constructor(readonly deps: AccountDeps) {
    this.store = new AccountStore(deps.userData, deps.cipher)
  }

  async current(): Promise<Account | null> {
    const keys = await this.store.readKeys()
    if (!keys) return null
    const state = await this.store.readState()
    return {
      keys, state,
      accountId: accountIdOf(keys.publicKey),
      roster: mergeAccount(keys.publicKey, state.statements).roster,
    }
  }

  async require(): Promise<Account> {
    const account = await this.current()
    if (!account) throw new RouterError('not_found', '这台电脑还没有加入账户')
    return account
  }

  /** 改动名单需要账户密钥。 */
  async requireKey(): Promise<Account & { privateKey: string }> {
    const account = await this.require()
    if (!account.keys.privateKey) throw new RouterError('forbidden', KEY_PENDING_MESSAGE)
    return { ...account, privateKey: account.keys.privateKey }
  }

  member(account: Account, id: string | undefined): AccountMember | undefined {
    return id ? account.roster.members.find((member) => member.id === id) : undefined
  }

  /** 节点所在电脑的客户端成员 id。恢复账户后本机换了客户端身份，以当前的为准。 */
  desktopIdOf(account: Account, node: AccountMember): string | undefined {
    const id = node.id === account.state.localNodeId ? account.keys.member.id : node.desktopId
    return this.member(account, id)?.id
  }

  /**
   * 这台电脑能否决定该机器的项目表：本机自己的节点，或账户里没有别的电脑。
   * 其余情况下别的电脑也在用，移除和隐藏只改本机的列表。
   */
  ownsProjects(account: Account, targetId: string): boolean {
    return targetId === 'local' || account.roster.members.filter((member) => member.kind === 'desktop').length < 2
  }

  /** 同一台电脑的全部身份：客户端和它的本机节点。手机和单独加入的机器只有自己。 */
  deviceMembers(account: Account, member: AccountMember): AccountMember[] {
    const desktopId = member.kind === 'node' ? this.desktopIdOf(account, member) : member.id
    return account.roster.members.filter((item) => item.id === member.id ||
      (desktopId !== undefined && (item.id === desktopId || (item.kind === 'node' && this.desktopIdOf(account, item) === desktopId))))
  }

  /** 合并收到的声明；验签不过的自动丢弃。返回是否有变化。 */
  async absorb(incoming: readonly AccountStatement[]): Promise<boolean> {
    const keys = await this.store.readKeys()
    if (!keys || incoming.length === 0) return false
    const state = await this.store.readState()
    const before = statementsDigest(state.statements)
    if (statementsDigest(mergeAccount(keys.publicKey, state.statements, incoming).statements) === before) return false
    await this.store.updateState((next) => {
      next.statements = mergeAccount(keys.publicKey, next.statements, incoming).statements
    })
    this.onRosterChanged()
    return true
  }

  targets(): Promise<Target[]> {
    return readTargets(this.deps.userData)
  }

  /** 本机节点的管理只走 ipc，需要时先把本机连上。 */
  async connectLocal(): Promise<void> {
    if (this.deps.targets.connectionOrigin('local') === 'ipc') return
    await this.deps.targets.connectLocal()
    if (this.deps.targets.connectionOrigin('local') !== 'ipc') {
      throw new RouterError('not_connected', '本机服务未连接，请稍后重试')
    }
  }
}
