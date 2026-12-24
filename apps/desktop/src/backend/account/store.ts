// 账户的本机存储：密钥和令牌经系统安全存储加密，其余状态为普通 JSON。
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { parseAccountStatements, type AccountStatement, type NodeEnableParams } from '@qn/protocol'
import { withFileMutation, writeFileAtomically } from '../fileMutation'
import type { SecretCipher } from '../secretStore'
import type { SnapshotEntry } from './projectMerge'

const SECURE = { requireSecureStorage: true }

export type AccountKeys = {
  publicKey: string
  /** 账户里的每台电脑都持有。早先版本加入的电脑没有，会自动向其他电脑领取 */
  privateKey?: string
  /** 尚未使用的加入码，重启后仍然有效 */
  invite?: { code: string; expiresAt: number }
  member: { id: string; publicKey: string; privateKey: string }
  /** 节点网关的访问令牌，按节点成员 id */
  tokens?: Record<string, string>
  /** 加入时节点启用失败，留待本机连接就绪后重试 */
  pendingEnable?: NodeEnableParams
}

export type NodeInfo = { autostart?: boolean; autostartSupported?: boolean; lan?: string[]; error?: string; online?: boolean }

/** ask：刚加入，等用户选择；selected：只用选中的，新项目不自动添加 */
export type ProjectMode = 'ask' | 'selected'

export type AccountState = {
  statements: AccountStatement[]
  localNodeId?: string
  /** 节点成员 id → Hub 设备 id */
  devices: Record<string, string>
  /** 节点成员 id → 该节点最近确认的名单摘要 */
  synced: Record<string, string>
  /** 连接 id → 节点成员 id */
  targets: Record<string, string>
  nodes: Record<string, NodeInfo>
  /** 连接 id → 最近下发的设置摘要 */
  prefs: Record<string, string>
  snapshots: Record<string, { memberId: string; entries: SnapshotEntry[] }>
  /** 节点成员 id → 那台机器新出现的项目怎么处理，没有记录时自动添加 */
  projectModes: Record<string, ProjectMode>
  /** 手机成员 id → 它在本机的配对记录 id，最后一个是正在使用的配对 */
  phones: Record<string, string[]>
}

export const emptyState = (): AccountState => ({
  statements: [], devices: {}, synced: {}, targets: {}, nodes: {}, prefs: {}, snapshots: {}, projectModes: {}, phones: {},
})

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const recordOf = <T>(value: unknown): Record<string, T> => isRecord(value) ? value as Record<string, T> : {}

function parseState(raw: unknown): AccountState {
  if (!isRecord(raw)) return emptyState()
  return {
    statements: parseAccountStatements(raw.statements) ?? [],
    ...(typeof raw.localNodeId === 'string' ? { localNodeId: raw.localNodeId } : {}),
    devices: recordOf(raw.devices),
    synced: recordOf(raw.synced),
    targets: recordOf(raw.targets),
    nodes: recordOf(raw.nodes),
    prefs: recordOf(raw.prefs),
    snapshots: recordOf(raw.snapshots),
    projectModes: recordOf(raw.projectModes),
    phones: Object.fromEntries(Object.entries(recordOf<unknown>(raw.phones)).filter((entry): entry is [string, string[]] =>
      Array.isArray(entry[1]) && entry[1].every((id) => typeof id === 'string'))),
  }
}

export class AccountStore {
  private readonly directory: string
  private keys: AccountKeys | null | undefined
  private state: AccountState | undefined

  constructor(userData: string, private readonly cipher: SecretCipher) {
    this.directory = join(userData, 'account')
  }

  private get keyFile() { return join(this.directory, 'keys.secrets') }
  private get stateFile() { return join(this.directory, 'state.json') }

  async readKeys(): Promise<AccountKeys | null> {
    if (this.keys !== undefined) return this.keys
    return withFileMutation(this.keyFile, async () => this.keys ??= await this.loadKeys())
  }

  private async loadKeys(): Promise<AccountKeys | null> {
    let text: string
    try {
      text = await readFile(this.keyFile, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    try {
      const value = JSON.parse(await this.cipher.decrypt(text, SECURE)) as AccountKeys
      if (!value?.publicKey || !value.member?.id || !value.member.privateKey) throw new Error()
      return value
    } catch {
      // 不带出解密或解析细节，避免密钥片段进日志和界面。
      throw new Error('无法从系统凭据存储读取账户密钥')
    }
  }

  writeKeys(keys: AccountKeys): Promise<void> {
    return withFileMutation(this.keyFile, () => this.saveKeys(keys))
  }

  /** 读改写在同一队列内，并发记录令牌时不互相覆盖；账户已删除时什么也不做。 */
  updateKeys(update: (keys: AccountKeys) => AccountKeys): Promise<void> {
    return withFileMutation(this.keyFile, async () => {
      const current = this.keys ?? await this.loadKeys()
      if (current) await this.saveKeys(update(current))
    })
  }

  private async saveKeys(keys: AccountKeys): Promise<void> {
    await writeFileAtomically(this.keyFile, await this.cipher.encrypt(JSON.stringify(keys), SECURE))
    this.keys = keys
  }

  async readState(): Promise<AccountState> {
    if (this.state) return this.state
    return withFileMutation(this.stateFile, async () => this.state ??= await this.loadState())
  }

  private async loadState(): Promise<AccountState> {
    try {
      return parseState(JSON.parse(await readFile(this.stateFile, 'utf8')) as unknown)
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState()
      throw error
    }
  }

  updateState(update: (state: AccountState) => void): Promise<AccountState> {
    return withFileMutation(this.stateFile, async () => {
      const next = structuredClone(this.state ?? await this.loadState())
      update(next)
      await writeFileAtomically(this.stateFile, `${JSON.stringify(next, null, 2)}\n`)
      return this.state = next
    })
  }

  async clear(): Promise<void> {
    await withFileMutation(this.keyFile, async () => {
      await rm(this.keyFile, { force: true })
      this.keys = null
    })
    await withFileMutation(this.stateFile, async () => {
      await rm(this.stateFile, { force: true })
      this.state = emptyState()
    })
  }
}
