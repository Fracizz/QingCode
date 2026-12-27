// 节点网关的 /account/*：成员登录、名单交换和加入请求。签名与撤销都在这里核对。
import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  ACCOUNT_MAX_NAME_LENGTH, ACCOUNT_MAX_PUBLIC_KEY_LENGTH, ACCOUNT_MAX_SIGNATURE_LENGTH, ACCOUNT_ROOT_MEMBER_ID,
  accountLoginMessage, isAccountMemberId, mergeStatements, parseAccountJoinRequest, parseAccountStatements,
  type AccountChallengeResult, type AccountEnrollRequest, type AccountLoginResult, type AccountRelayRequest, type AccountRoster,
  type AccountRosterResult, type AccountStatement, type NodeLink,
} from '@qn/protocol'
import {
  accountIdOf, isAccountPublicKey, statementVerifier, verifyAccountSignature,
} from '../../../../../packages/server/src/account/crypto'
import { clientIp, HttpGatewayError, isHubRequest, readJsonBody, sendError, sendJson } from '../mobile/gatewayHttp'
import { parseBearerToken } from '../mobile/gatewayPolicy'
import { normalizePairFailure, recordPairFailure, type DeviceStore, type PairFailureState } from '../mobile/pairing'

export type AccountRoutesOptions = {
  accountPublicKey: string
  /** 节点自己的成员 id */
  memberId: string
  name: string
  fingerprint: string
  devices: DeviceStore
  statements: AccountStatement[]
  lan(): string[]
  /** 正连着本节点的成员 */
  links(): Promise<NodeLink[]>
  /** 交给 daemon 合并并落盘，返回合并后的名单。 */
  merge(statements: AccountStatement[]): Promise<AccountStatement[]>
  grant(memberId: string): Promise<string>
  enroll(request: AccountRelayRequest): Promise<unknown>
  /** 成员被撤销后断开它的事件流、队列和终端。 */
  disconnect(deviceId: string): void
  now?: () => number
}

const NONCE_TTL_MS = 60_000
const NONCE_LIMIT = 512
const ENROLL_CONCURRENCY = 4
const SMALL_BODY = 16 * 1024
/** 名单最多 512 条、每条 4 KiB。 */
const ROSTER_BODY = 3 * 1024 * 1024
const CONTROL = /[\u0000-\u001f\u007f]/
const NONCE = /^[A-Za-z0-9_-]{16,64}$/
const BASE64URL = /^[A-Za-z0-9_-]+$/

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !CONTROL.test(value)

const invalid = (): HttpGatewayError => new HttpGatewayError(400, 'invalid_params', '账户请求格式不正确')
const revokedError = (): HttpGatewayError => new HttpGatewayError(401, 'account_revoked', '该成员不在账户中或已被移除')
const denied = (): HttpGatewayError => new HttpGatewayError(401, 'account_denied', '登录签名无效或已过期')

export function parseEnrollRequest(value: unknown): AccountEnrollRequest | null {
  if (!isRecord(value)) return null
  const { code, kind, name, publicKey, node } = value
  if (!isText(code, 128) || (kind !== 'phone' && kind !== 'desktop') || !isText(name, ACCOUNT_MAX_NAME_LENGTH)) return null
  if (!isText(publicKey, ACCOUNT_MAX_PUBLIC_KEY_LENGTH) || !isAccountPublicKey(publicKey)) return null
  if (node === undefined) return { code, kind, name, publicKey }
  if (!isRecord(node) || typeof node.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(node.fingerprint) ||
      !isText(node.name, ACCOUNT_MAX_NAME_LENGTH) || !isText(node.platform, 32)) return null
  return { code, kind, name, publicKey, node: { fingerprint: node.fingerprint, name: node.name, platform: node.platform } }
}

export class AccountRoutes {
  private readonly accountId: string
  private readonly now: () => number
  private readonly nonces = new Map<string, { memberId: string; expires: number }>()
  private readonly failures = new Map<string, PairFailureState>()
  private enrolling = 0
  private current: { statements: AccountStatement[]; roster: AccountRoster }

  constructor(private readonly options: AccountRoutesOptions) {
    this.accountId = accountIdOf(options.accountPublicKey)
    this.now = options.now ?? (() => Date.now())
    this.current = this.merged([options.statements])
  }

  probe(): Record<string, unknown> {
    return { account: this.accountId, memberId: this.options.memberId }
  }

  /** 采用新的名单，并立即收回已撤销成员的令牌与连接。 */
  async apply(statements: AccountStatement[]): Promise<void> {
    this.current = this.merged([this.current.statements, statements])
    const revoked = new Set(this.current.roster.revoked)
    for (const device of await this.options.devices.list()) {
      if (!revoked.has(device.id)) continue
      await this.options.devices.revoke(device.id)
      this.options.disconnect(device.id)
    }
  }

  async handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    if (!path.startsWith('/account/')) return false
    const route = path === '/account/challenge' ? this.challenge
      : path === '/account/login' ? this.login
      : path === '/account/roster' ? this.roster
      : path === '/account/enroll' ? this.enroll
      : path === '/account/key' ? this.key
      : path === '/account/request' ? this.join
      : null
    if (!route) return false
    if (req.method !== 'POST') {
      sendError(res, 405, 'method_not_allowed', '请求方法不被允许', { Allow: 'POST' })
      return true
    }
    await route.call(this, req, res)
    return true
  }

  private async body(req: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
    const body = await readJsonBody(req, limit)
    if (!isRecord(body)) throw invalid()
    return body
  }

  private async challenge(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { memberId } = await this.body(req, SMALL_BODY)
    if (memberId !== ACCOUNT_ROOT_MEMBER_ID && !isAccountMemberId(memberId)) throw invalid()
    // 不在名单里的新成员要到 login 合并完自带声明后才能判定。
    if (this.current.roster.revoked.includes(memberId)) throw revokedError()
    const now = this.now()
    for (const [nonce, entry] of this.nonces) {
      if (entry.expires <= now || this.nonces.size >= NONCE_LIMIT) this.nonces.delete(nonce)
      else break
    }
    const nonce = randomBytes(24).toString('base64url')
    this.nonces.set(nonce, { memberId, expires: now + NONCE_TTL_MS })
    sendJson(res, 200, { nonce } satisfies AccountChallengeResult)
  }

  private async login(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.body(req, ROSTER_BODY)
    const { memberId, nonce, signature } = body
    if ((memberId !== ACCOUNT_ROOT_MEMBER_ID && !isAccountMemberId(memberId)) || typeof nonce !== 'string' ||
        !NONCE.test(nonce) || !isText(signature, ACCOUNT_MAX_SIGNATURE_LENGTH) || !BASE64URL.test(signature)) throw invalid()
    const carried = body.statements === undefined ? [] : parseAccountStatements(body.statements)
    if (!carried) throw invalid()

    const issued = this.nonces.get(nonce)
    // 先消耗再校验，同一个 nonce 不能试第二次。
    this.nonces.delete(nonce)
    if (!issued || issued.memberId !== memberId || issued.expires <= this.now()) throw denied()
    await this.absorb(carried)

    const member = memberId === ACCOUNT_ROOT_MEMBER_ID
      ? { name: '账户密钥', kind: 'desktop' as const, publicKey: this.options.accountPublicKey }
      : this.current.roster.members.find((item) => item.id === memberId)
    if (!member || member.kind === 'node' || !member.publicKey) throw revokedError()
    const message = accountLoginMessage({
      accountId: this.accountId, fingerprint: this.options.fingerprint, memberId, nonce,
    })
    if (!verifyAccountSignature(member.publicKey, message, signature)) throw denied()

    const token = await this.options.devices.issue({ id: memberId, name: member.name, ip: clientIp(req), now: this.now() })
    const directToken = member.kind === 'desktop' ? await this.options.grant(memberId) : undefined
    // 写令牌和签发授权期间名单可能刚更新。
    if (this.current.roster.revoked.includes(memberId)) {
      await this.options.devices.revoke(memberId)
      throw revokedError()
    }
    sendJson(res, 200, {
      token, desktopName: this.options.name, memberId: this.options.memberId,
      accountPublicKey: this.options.accountPublicKey, statements: this.current.statements, lan: this.options.lan(),
      ...(directToken ? { directToken } : {}),
    } satisfies AccountLoginResult)
  }

  /** 令牌由成员签名登录换来，设备 id 就是成员 id。未通过时已经回复。 */
  private async authenticate(req: IncomingMessage, res: ServerResponse): Promise<string | null> {
    const token = parseBearerToken(req.headers.authorization)
    const device = token ? await this.options.devices.authenticate(token, clientIp(req), this.now()) : null
    if (device) return device.id
    req.resume()
    sendError(res, 401, 'unauthorized', '设备未配对或令牌已失效')
    return null
  }

  /** 账户里的另一台电脑领取账户密钥。只认名单里的电脑，手机一律拒绝。 */
  private async key(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const memberId = await this.authenticate(req, res)
    if (!memberId) return
    await this.body(req, SMALL_BODY)
    if (!this.current.roster.members.some((member) => member.id === memberId && member.kind === 'desktop')) {
      sendError(res, 403, 'forbidden', '只有账户里的电脑可以执行此操作')
      return
    }
    await this.relay(res, { kind: 'key', memberId })
  }

  private async roster(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const memberId = await this.authenticate(req, res)
    if (!memberId) return
    const incoming = parseAccountStatements((await this.body(req, ROSTER_BODY)).statements)
    if (!incoming) throw invalid()
    await this.absorb(incoming)
    const desktop = this.current.roster.members.some((member) => member.id === memberId && member.kind === 'desktop')
    const report = await this.options.links().catch(() => undefined)
    const links = desktop ? report : report?.map(({ chatActive: _active, ...link }) => link)
    sendJson(res, 200, {
      statements: this.current.statements, lan: this.options.lan(), ...(links ? { links } : {}),
    } satisfies AccountRosterResult)
  }

  private async enroll(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const ip = clientIp(req)
    // 中继不传真实 IP。经 Hub 的请求共享失败计数会让别人锁死合法的加入码，加入码本身是一次性随机值。
    const limited = !isHubRequest(req)
    const lockedUntil = limited ? this.failures.get(ip)?.lockedUntil ?? 0 : 0
    if (lockedUntil > this.now()) {
      req.resume()
      sendError(res, 429, 'pair_locked', '尝试次数过多，请稍后再试', {
        'Retry-After': String(Math.ceil((lockedUntil - this.now()) / 1000)),
      })
      return
    }
    const request = parseEnrollRequest(await this.body(req, SMALL_BODY))
    if (!request) throw invalid()
    await this.relay(res, request, () => { if (limited) this.recordFailure(ip) })
  }

  /** 登录了同一个 Hub 的新设备申请加入。是否接受由桌面核对，这里只查格式。 */
  private async join(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const request = parseAccountJoinRequest(await this.body(req, SMALL_BODY))
    if (!request || (request.kind === 'open' && !isAccountPublicKey(request.publicKey))) throw invalid()
    await this.relay(res, request)
  }

  /** 交给这台机器上的桌面处理并转回结果。 */
  private async relay(res: ServerResponse, request: AccountRelayRequest, onInvalidCode?: () => void): Promise<void> {
    if (this.enrolling >= ENROLL_CONCURRENCY) {
      sendError(res, 503, 'unavailable', '加入请求过多，请稍后重试')
      return
    }
    this.enrolling++
    try {
      sendJson(res, 200, await this.options.enroll(request))
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      const message = error instanceof Error ? error.message : ''
      if (code === 'invalid_code') {
        onInvalidCode?.()
        sendError(res, 401, 'invalid_code', message || '加入码无效或已过期')
      } else if (code === 'forbidden') {
        sendError(res, 403, 'forbidden', message || '请使用电脑上「添加电脑」生成的加入链接')
      } else if (code === 'pending') {
        sendError(res, 409, 'pending', message || '等待对方电脑允许')
      } else if (code === 'denied') {
        sendError(res, 403, 'denied', message || '对方电脑拒绝了加入申请')
      } else if (code === 'invalid_params') {
        sendError(res, 400, 'invalid_params', message || '账户请求格式不正确')
      } else {
        sendError(res, 503, 'unavailable', message || '对方电脑未能处理加入请求')
      }
    } finally {
      this.enrolling--
    }
  }

  private recordFailure(ip: string): void {
    const now = this.now()
    for (const [source, state] of this.failures) {
      if (!normalizePairFailure(state, now)) this.failures.delete(source)
    }
    this.failures.set(ip, recordPairFailure(this.failures.get(ip), now))
  }

  private merged(lists: AccountStatement[][]) {
    return mergeStatements(this.accountId, lists, statementVerifier(this.options.accountPublicKey))
  }

  /** 携带的声明由账户密钥签名，携带者是否可信不影响合并。 */
  private async absorb(incoming: AccountStatement[]): Promise<void> {
    if (!incoming.length) return
    let next
    try {
      next = this.merged([this.current.statements, incoming])
    } catch (error) {
      if (error instanceof RangeError) throw invalid()
      throw error
    }
    if (JSON.stringify(next.statements) === JSON.stringify(this.current.statements)) return
    await this.apply(await this.options.merge(incoming))
  }
}
