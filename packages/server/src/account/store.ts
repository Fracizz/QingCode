// <stateDir>/node 下的持久化状态。daemon 是唯一写入方（设备表与操作回执由网关子进程管理）。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isAccountMemberId, parseAccountStatements, type AccountStatement, type NodeProject } from '@qn/protocol'
import type { NodeGatewayConfig } from './control'
import { isAccountPublicKey } from './crypto'
import { comparablePath, NODE_PROJECT_LIMIT, parseStoredProjects } from './projects'

export type NodeConfig = NodeGatewayConfig & { enabled: boolean; autostart: boolean }
export type NodeState = {
  /** 有桌面声明过由自己处理加入请求，说明这是装了桌面版的电脑。 */
  enrollHost?: true
  port?: number
  /** 本节点已从账户撤销。 */
  revoked?: true
}
export type NodeGrant = { memberId: string; tokenSha256: string; createdAt: number }

const HEX64 = /^[0-9a-f]{64}$/
const SECRET = /^[A-Za-z0-9_-]{16,128}$/
const HOST = /^(?:[A-Za-z0-9_.-]{1,253}|\[[0-9A-Fa-f:.]{2,64}\]|[0-9A-Fa-f:.]{2,64})$/
/** 同一成员保留最近几枚直连授权，多处同时用 root 登录时不会互相顶掉。 */
const GRANTS_PER_MEMBER = 4

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const isPort = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535
const isHost = (value: unknown): value is string => typeof value === 'string' && HOST.test(value)

/** node.enable 参数与磁盘配置共用的校验。 */
export function parseGatewayConfig(value: unknown): NodeGatewayConfig | null {
  if (!isRecord(value) || !isRecord(value.hub) || !isRecord(value.device)) return null
  const { accountPublicKey, memberId, name, hub, device, secret } = value
  if (!isAccountPublicKey(accountPublicKey) || !isAccountMemberId(memberId)) return null
  if (typeof name !== 'string' || !name.trim() || name.length > 128 || /[\u0000-\u001f\u007f]/.test(name)) return null
  if (!isHost(hub.host) || !isPort(hub.port) || typeof hub.fingerprint !== 'string' || !HEX64.test(hub.fingerprint)) return null
  if (typeof device.id !== 'string' || !device.id || device.id.length > 128 || !isHost(device.host) || !isPort(device.port)) return null
  if (typeof secret !== 'string' || !SECRET.test(secret)) return null
  return {
    accountPublicKey, memberId, name,
    hub: { host: hub.host, port: hub.port, fingerprint: hub.fingerprint },
    device: { id: device.id, host: device.host, port: device.port },
    secret,
  }
}

export const hashNodeToken = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex')

export class NodeStore {
  readonly dir: string

  constructor(stateDir: string) {
    this.dir = path.join(stateDir, 'node')
  }

  file(name: string): string {
    return path.join(this.dir, name)
  }

  private read(name: string): unknown {
    try {
      return JSON.parse(fs.readFileSync(this.file(name), 'utf8')) as unknown
    } catch {
      return null
    }
  }

  private write(name: string, value: unknown): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const file = this.file(name)
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, file)
  }

  remove(...names: string[]): void {
    for (const name of names) fs.rmSync(this.file(name), { recursive: true, force: true })
  }

  readConfig(): NodeConfig | null {
    const raw = this.read('config.json')
    const config = parseGatewayConfig(raw)
    if (!config || !isRecord(raw)) return null
    return { ...config, enabled: raw.enabled === true, autostart: raw.autostart === true }
  }

  writeConfig(config: NodeConfig): void {
    this.write('config.json', config)
  }

  readState(): NodeState {
    const raw = this.read('state.json')
    if (!isRecord(raw)) return {}
    return {
      ...(raw.enrollHost === true ? { enrollHost: true as const } : {}),
      ...(isPort(raw.port) ? { port: raw.port } : {}),
      ...(raw.revoked === true ? { revoked: true as const } : {}),
    }
  }

  writeState(state: NodeState): void {
    this.write('state.json', state)
  }

  readStatements(): AccountStatement[] {
    const raw = this.read('roster.json')
    return (isRecord(raw) && parseAccountStatements(raw.statements)) || []
  }

  writeStatements(statements: readonly AccountStatement[]): void {
    this.write('roster.json', { statements })
  }

  readPrefs(): unknown {
    return this.read('prefs.json')
  }

  writePrefs(settings: unknown): void {
    this.write('prefs.json', settings)
  }

  readProjects(): { projects: NodeProject[]; removedByMobile: string[] } {
    const data = this.read('projects.json')
    const removedByMobile = isRecord(data) && Array.isArray(data.removedByMobile)
      ? data.removedByMobile.filter((path): path is string => typeof path === 'string' && !!path)
      : []
    return { projects: parseStoredProjects(data), removedByMobile }
  }

  writeProjects(projects: readonly NodeProject[], removed: readonly string[]): void {
    // 手机可能在桌面退出时操作。保留移除记录供下次同步，重新添加同一目录时清除。
    const present = new Set(projects.map((project) => comparablePath(project.path)))
    const removedByMobile = removed.filter((path) => !present.has(comparablePath(path))).slice(-NODE_PROJECT_LIMIT)
    this.write('projects.json', { projects, ...(removedByMobile.length ? { removedByMobile } : {}) })
  }

  readGrants(): NodeGrant[] {
    const raw = this.read('grants.json')
    const list = isRecord(raw) && Array.isArray(raw.grants) ? raw.grants : []
    return list.flatMap((item): NodeGrant[] => isRecord(item) && typeof item.memberId === 'string' &&
      typeof item.tokenSha256 === 'string' && HEX64.test(item.tokenSha256)
      ? [{ memberId: item.memberId, tokenSha256: item.tokenSha256, createdAt: Number(item.createdAt) || 0 }]
      : [])
  }

  /** 明文 token 只在返回值里出现一次，磁盘上只留摘要。 */
  addGrant(memberId: string, now = Date.now()): string {
    const token = randomBytes(32).toString('hex')
    const grants = this.readGrants()
    const own = grants.filter((grant) => grant.memberId === memberId).slice(-(GRANTS_PER_MEMBER - 1))
    this.write('grants.json', { grants: [
      ...grants.filter((grant) => grant.memberId !== memberId),
      ...own,
      { memberId, tokenSha256: hashNodeToken(token), createdAt: now },
    ] })
    return token
  }

  removeGrants(memberIds: ReadonlySet<string>): void {
    const grants = this.readGrants()
    const kept = grants.filter((grant) => !memberIds.has(grant.memberId))
    if (kept.length !== grants.length) this.write('grants.json', { grants: kept })
  }

  /** 常数时间比较摘要，返回授权所属成员。 */
  matchGrant(token: unknown): string | null {
    if (typeof token !== 'string' || !token || token.length > 256) return null
    const digest = Buffer.from(hashNodeToken(token), 'hex')
    let found: string | null = null
    for (const grant of this.readGrants()) {
      if (timingSafeEqual(digest, Buffer.from(grant.tokenSha256, 'hex'))) found = grant.memberId
    }
    return found
  }
}
