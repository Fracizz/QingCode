// T61 账户互联：类型、解析与纯逻辑。手机网页也会引用，不能依赖 node 内置模块。
import { isRecord } from './guards'

export type AccountStatement = { payload: string; sig: string }
export type AccountRoute = { host: string; port: number }
export type AccountMemberKind = 'node' | 'phone' | 'desktop'
export type AccountMember = {
  id: string
  kind: AccountMemberKind
  name: string
  /** SSH 节点由登记它的电脑同步连接名，手动改名后停止跟随。旧声明没有此字段。 */
  nameSource?: 'manual' | { sshDesktopId: string }
  /** 单调递增，同一 id 取最大值。使用毫秒时间戳，并保证大于该成员上一条声明 */
  seq: number
  addedAt: number
  /** phone / desktop：登录用公钥 */
  publicKey?: string
  /** node：证书 DER 的 SHA-256，小写十六进制 */
  fingerprint?: string
  /** node：Hub 上的访问地址，host 形如 <设备 id>.<IPv4>.qnhub.invalid 或域名 */
  routes?: AccountRoute[]
  platform?: string
  /** node：哪个 desktop 成员的本机节点，用于界面归类 */
  desktopId?: string
}
/** payload 解析后的内容 */
export type AccountStatementBody =
  | { v: 1; account: string; type: 'member'; member: AccountMember }
  | { v: 1; account: string; type: 'revoke'; id: string; seq: number }
export type AccountRoster = { members: AccountMember[]; revoked: string[] }

/** 直接用账户密钥登录时的保留成员 id，不出现在声明里。 */
export const ACCOUNT_ROOT_MEMBER_ID = 'root'
export const ACCOUNT_MAX_STATEMENTS = 512
export const ACCOUNT_MAX_PAYLOAD_BYTES = 4096
export const ACCOUNT_MAX_SIGNATURE_LENGTH = 128
export const ACCOUNT_MAX_PUBLIC_KEY_LENGTH = 200
export const ACCOUNT_MAX_NAME_LENGTH = 128
export const ACCOUNT_MAX_ROUTES = 8
/** 节点网关默认端口；被占用时换空闲端口并记住。 */
export const ACCOUNT_NODE_PORT = 47391
/** TLS 握手带此 ALPN 的连接直接转接到 daemon。 */
export const ACCOUNT_DIRECT_ALPN = 'qn-direct'

const HEX32 = /^[0-9a-f]{32}$/
const HEX64 = /^[0-9a-f]{64}$/
const BASE64URL = /^[A-Za-z0-9_-]+$/
const CONTROL = /[\u0000-\u001f\u007f]/
const HOST = /^(?:[A-Za-z0-9_.-]{1,253}|\[[0-9A-Fa-f:.]{2,64}\]|[0-9A-Fa-f:.]{2,64})$/
const LAN = /^(?:\d{1,3}\.){3}\d{1,3}:\d{1,5}$/

export const isAccountId = (value: unknown): value is string => typeof value === 'string' && HEX32.test(value)
export const isAccountMemberId = (value: unknown): value is string => typeof value === 'string' && HEX32.test(value)

const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !CONTROL.test(value)
const isBase64Url = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && BASE64URL.test(value)
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const isPort = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535

const utf8Length = (text: string): number => new TextEncoder().encode(text).length

function parseRoutes(value: unknown): AccountRoute[] | null {
  if (!Array.isArray(value) || value.length > ACCOUNT_MAX_ROUTES) return null
  const routes: AccountRoute[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.host !== 'string' || !HOST.test(item.host) || !isPort(item.port)) return null
    routes.push({ host: item.host, port: item.port })
  }
  return routes
}

/** 只保留已知字段；任何字段不合法都返回 null。 */
export function parseAccountMember(value: unknown): AccountMember | null {
  if (!isRecord(value)) return null
  const { id, kind, name, seq, addedAt, publicKey, fingerprint, routes, platform, desktopId } = value
  if (!isAccountMemberId(id) || (kind !== 'node' && kind !== 'phone' && kind !== 'desktop')) return null
  if (!isText(name, ACCOUNT_MAX_NAME_LENGTH) || !isCount(seq) || !isCount(addedAt)) return null
  if (publicKey !== undefined && !isBase64Url(publicKey, ACCOUNT_MAX_PUBLIC_KEY_LENGTH)) return null
  if (fingerprint !== undefined && (typeof fingerprint !== 'string' || !HEX64.test(fingerprint))) return null
  // 客户端靠公钥登录，节点靠指纹确认身份，缺了就没有意义。
  if (kind === 'node' ? fingerprint === undefined : publicKey === undefined) return null
  const parsedRoutes = routes === undefined ? undefined : parseRoutes(routes)
  if (parsedRoutes === null) return null
  if (platform !== undefined && !isText(platform, 32)) return null
  if (desktopId !== undefined && !isAccountMemberId(desktopId)) return null
  let nameSource: AccountMember['nameSource']
  if (value.nameSource === 'manual') nameSource = 'manual'
  else if (value.nameSource !== undefined) {
    if (kind !== 'node' || !isRecord(value.nameSource) || !isAccountMemberId(value.nameSource.sshDesktopId)) return null
    nameSource = { sshDesktopId: value.nameSource.sshDesktopId }
  }
  return {
    id, kind, name, seq, addedAt,
    ...(nameSource ? { nameSource } : {}),
    ...(publicKey !== undefined ? { publicKey } : {}),
    ...(fingerprint !== undefined ? { fingerprint } : {}),
    ...(parsedRoutes !== undefined ? { routes: parsedRoutes } : {}),
    ...(platform !== undefined ? { platform } : {}),
    ...(desktopId !== undefined ? { desktopId } : {}),
  }
}

export function parseStatementBody(payload: string): AccountStatementBody | null {
  if (typeof payload !== 'string' || payload.length > ACCOUNT_MAX_PAYLOAD_BYTES) return null
  if (utf8Length(payload) > ACCOUNT_MAX_PAYLOAD_BYTES) return null
  let raw: unknown
  try {
    raw = JSON.parse(payload)
  } catch {
    return null
  }
  if (!isRecord(raw) || raw.v !== 1 || !isAccountId(raw.account)) return null
  if (raw.type === 'member') {
    const member = parseAccountMember(raw.member)
    return member ? { v: 1, account: raw.account, type: 'member', member } : null
  }
  if (raw.type === 'revoke') {
    if (!isAccountMemberId(raw.id) || !isCount(raw.seq)) return null
    return { v: 1, account: raw.account, type: 'revoke', id: raw.id, seq: raw.seq }
  }
  return null
}

export function parseAccountStatement(value: unknown): AccountStatement | null {
  if (!isRecord(value)) return null
  const { payload, sig } = value
  if (typeof payload !== 'string' || !payload || payload.length > ACCOUNT_MAX_PAYLOAD_BYTES) return null
  if (utf8Length(payload) > ACCOUNT_MAX_PAYLOAD_BYTES) return null
  if (!isBase64Url(sig, ACCOUNT_MAX_SIGNATURE_LENGTH)) return null
  return { payload, sig }
}

/** 校验来自网络或磁盘的声明数组，超出上限或任一条形状不对时整体拒绝。 */
export function parseAccountStatements(value: unknown): AccountStatement[] | null {
  if (!Array.isArray(value) || value.length > ACCOUNT_MAX_STATEMENTS) return null
  const statements: AccountStatement[] = []
  for (const item of value) {
    const statement = parseAccountStatement(item)
    if (!statement) return null
    statements.push(statement)
  }
  return statements
}

type Picked = { statement: AccountStatement; seq: number; member?: AccountMember }

/** seq 相同时按内容取大者，保证合并结果与列表顺序无关。 */
const newer = (next: Picked, current: Picked | undefined): boolean => !current || next.seq > current.seq ||
  (next.seq === current.seq && next.statement.payload > current.statement.payload)

/**
 * 只接受 verify 通过且 account 匹配的声明；同一 id 一旦撤销永久失效。
 * 返回去重后的声明（按 id 排序，每个 id 至多一条 member 和一条 revoke）与名单。
 * 合并结果超过 512 条时抛出 RangeError。
 */
export function mergeStatements(
  accountId: string,
  lists: readonly (readonly AccountStatement[])[],
  verify: (s: AccountStatement) => boolean,
): { statements: AccountStatement[]; roster: AccountRoster } {
  const members = new Map<string, Picked>()
  const revokes = new Map<string, Picked>()
  const seen = new Set<string>()
  for (const list of lists) {
    for (const item of list) {
      const statement = parseAccountStatement(item)
      if (!statement) continue
      // 签名不含换行，可安全地作为分隔符；避免对重复声明反复验签。
      const key = `${statement.sig}\n${statement.payload}`
      if (seen.has(key)) continue
      seen.add(key)
      const body = parseStatementBody(statement.payload)
      if (!body || body.account !== accountId || !verify(statement)) continue
      if (body.type === 'member') {
        const next = { statement, seq: body.member.seq, member: body.member }
        if (newer(next, members.get(body.member.id))) members.set(body.member.id, next)
      } else {
        const next = { statement, seq: body.seq }
        if (newer(next, revokes.get(body.id))) revokes.set(body.id, next)
      }
    }
  }
  if (members.size + revokes.size > ACCOUNT_MAX_STATEMENTS) throw new RangeError('account statements exceed limit')
  const ids = [...new Set([...members.keys(), ...revokes.keys()])].sort()
  const statements: AccountStatement[] = []
  const roster: AccountRoster = { members: [], revoked: [] }
  for (const id of ids) {
    const member = members.get(id)
    const revoke = revokes.get(id)
    if (member) statements.push(member.statement)
    if (revoke) {
      statements.push(revoke.statement)
      roster.revoked.push(id)
    } else if (member?.member) {
      roster.members.push(member.member)
    }
  }
  return { statements, roster }
}

/** 新声明的 seq：毫秒时间戳，时钟回拨时仍大于该成员上一条声明。 */
export function nextAccountSeq(previous: number | undefined, now = Date.now()): number {
  return previous === undefined || now > previous ? now : previous + 1
}

export const ACCOUNT_LOGIN_PREFIX = 'qn-account-login-v1\n'

export function accountLoginMessage(input: { accountId: string; fingerprint: string; memberId: string; nonce: string }): string {
  return ACCOUNT_LOGIN_PREFIX + [input.accountId, input.fingerprint, input.memberId, input.nonce].join('\n')
}

export const ACCOUNT_LINK_PREFIX = 'qingcode-next://account?'
export type AccountInvite = { host: string; port: number; fp: string; name: string; code: string; lan?: string }

const LINK_TAIL = /^[^\s<>"'`>，。；、）】」》]+/u
const TRAILING_PUNCTUATION = /[.,，。;；、)）\]】」》>»"'`]+$/u

function encodeParam(value: string): string {
  // 英文句点一并编码，避免与聊天软件追加的标点混淆。
  return encodeURIComponent(value)
    .replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/\./g, '%2E')
}

export function encodeAccountInvite(invite: AccountInvite): string {
  return ACCOUNT_LINK_PREFIX + [
    'v=1',
    `host=${encodeParam(invite.host)}`,
    `port=${invite.port}`,
    `fp=${encodeParam(invite.fp)}`,
    `name=${encodeParam(invite.name)}`,
    `code=${encodeParam(invite.code)}`,
    ...(invite.lan ? [`lan=${encodeURIComponent(invite.lan)}`] : []),
  ].join('&')
}

function parseInviteCandidate(link: string): AccountInvite | null {
  const fields = new Map<string, string>()
  for (const part of link.slice(ACCOUNT_LINK_PREFIX.length).split('&')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    try {
      fields.set(part.slice(0, eq), decodeURIComponent(part.slice(eq + 1)))
    } catch {
      return null
    }
  }
  if (fields.get('v') !== '1') return null
  const host = fields.get('host') ?? ''
  const portText = fields.get('port') ?? ''
  const port = /^\d{1,5}$/.test(portText) ? Number(portText) : 0
  const fp = (fields.get('fp') ?? '').replace(/:/g, '').toLowerCase()
  const name = fields.get('name') ?? ''
  const code = fields.get('code') ?? ''
  const lan = fields.get('lan')
  if (!HOST.test(host) || !isPort(port) || !HEX64.test(fp)) return null
  if (!isText(name, ACCOUNT_MAX_NAME_LENGTH) || !isText(code, 128)) return null
  return { host, port, fp, name, code, ...(lan && LAN.test(lan) ? { lan } : {}) }
}

/** 从聊天软件转发的任意文本里提取第一条加入链接。 */
export function parseAccountInvite(text: string): AccountInvite | null {
  if (typeof text !== 'string' || text.length > 16_384) return null
  let from = 0
  for (;;) {
    const start = text.indexOf(ACCOUNT_LINK_PREFIX, from)
    if (start < 0) return null
    const matched = LINK_TAIL.exec(text.slice(start))?.[0] ?? ''
    const parsed = parseInviteCandidate(matched.replace(TRAILING_PUNCTUATION, ''))
    if (parsed) return parsed
    from = start + ACCOUNT_LINK_PREFIX.length
  }
}

export const ACCOUNT_RECOVERY_PREFIX = 'qnacct1-'

// ---- 节点网关 HTTP 接口（T61 §3）----

export type AccountEnrollRequest = {
  code: string
  kind: 'phone' | 'desktop'
  name: string
  publicKey: string
  node?: { fingerprint: string; name: string; platform: string }
}
export type AccountHub = { host: string; port: number; fingerprint: string }
export type AccountHubDevice = { id: string; host: string; port: number }
export type AccountEnrollResult = {
  accountPublicKey: string
  memberId: string
  statements: AccountStatement[]
  /** 只在经配对连接加入时返回：应答的电脑自己对应哪个节点，手机据此把两条连接合并显示 */
  localNodeId?: string
  node?: { memberId: string; hub: AccountHub; device: AccountHubDevice; secret: string }
  /** 只发给电脑：账户里的电脑地位相同，都能添加和移除设备 */
  accountPrivateKey?: string
}
/** 早先没拿到账户密钥的电脑向另一台电脑领取。memberId 由节点按登录令牌认定，不取自请求内容 */
export type AccountKeyRequest = { kind: 'key'; memberId: string }
export type AccountKeyResult = { accountPrivateKey: string }
/** 节点网关转给本机桌面处理的请求，按 kind 区分 */
export type AccountRelayRequest = AccountEnrollRequest | AccountKeyRequest | AccountJoinRequest

// 申请加入：新设备登录同一个 Hub 后提出申请，两边核对同一组数字。
// 顺序固定为 commit → 对方随机数 → 揭示自己的随机数，转发者看不到未揭示的值，凑不出相同的数字。
export const ACCOUNT_JOIN_TTL_MS = 10 * 60_000
export type AccountJoinDevice = Pick<AccountEnrollRequest, 'name' | 'publicKey' | 'node'> & { member: 'phone' | 'desktop' }
export type AccountJoinOpen = AccountJoinDevice & {
  kind: 'open'
  /** accountJoinCommitMessage 的 SHA-256，小写十六进制 */
  commit: string
  /** 以 Hub 登录 key 对 accountJoinProofMessage 计算的 HMAC-SHA256，base64url。只用来挡住陌生人，不代表可信 */
  proof: string
}
export type AccountJoinReveal = { kind: 'reveal'; id: string; nonce: string }
export type AccountJoinCancel = { kind: 'cancel'; id: string }
export type AccountJoinRequest = AccountJoinOpen | AccountJoinReveal | AccountJoinCancel
/** id 只有申请方知道，获准后当作加入码交给 /account/enroll */
export type AccountJoinOpened = { id: string; name: string; nonce: string; accountPublicKey: string }

const JOIN_VERSION = 'qn-account-join-v1'
export const ACCOUNT_JOIN_PROOF_PREFIX = `${JOIN_VERSION}-proof\n`
const JOIN_TOKEN = /^[A-Za-z0-9_-]{22,64}$/

/** 各字段都不含换行，直接用换行分隔不会有歧义。 */
export function accountJoinCommitMessage(device: AccountJoinDevice, nonce: string): string {
  const { node } = device
  return [`${JOIN_VERSION}-commit`, device.member, device.name, device.publicKey,
    node?.fingerprint ?? '', node?.name ?? '', node?.platform ?? '', nonce].join('\n')
}

/** fingerprint 是接收申请的节点证书指纹。 */
export function accountJoinProofMessage(fingerprint: string, commit: string): string {
  return ACCOUNT_JOIN_PROOF_PREFIX + [fingerprint, commit].join('\n')
}

export function accountJoinCodeMessage(input: {
  commit: string; nonce: string; peerNonce: string; accountPublicKey: string; fingerprint: string
}): string {
  return [`${JOIN_VERSION}-code`, input.commit, input.nonce, input.peerNonce, input.accountPublicKey, input.fingerprint].join('\n')
}

/** 由 accountJoinCodeMessage 的 SHA-256 得到六位验证数字。 */
export function accountJoinCode(digestHex: string): string {
  return String(Number.parseInt(digestHex.slice(0, 12), 16) % 1_000_000).padStart(6, '0')
}

/** 分成两组，便于核对。 */
export const formatJoinCode = (code: string): string => `${code.slice(0, 3)} ${code.slice(3)}`

/** Hub 列表里属于本人的设备。普通用户的设备都带自己的用户名；管理员能看到所有人的，自己的不带用户名。 */
export function ownHubDevices<T extends { user?: string }>(devices: readonly T[]): T[] {
  const own = devices.filter((device) => !device.user)
  return own.length === 0 && new Set(devices.map((device) => device.user)).size === 1 ? [...devices] : own
}

export function parseAccountJoinRequest(value: unknown): AccountJoinRequest | null {
  if (!isRecord(value)) return null
  const { kind, id, nonce, member, name, publicKey, node, commit, proof } = value
  const isToken = (item: unknown): item is string => typeof item === 'string' && JOIN_TOKEN.test(item)
  if (kind === 'cancel') return isToken(id) ? { kind, id } : null
  if (kind === 'reveal') return isToken(id) && isToken(nonce) ? { kind, id, nonce } : null
  if (kind !== 'open' || (member !== 'phone' && member !== 'desktop')) return null
  if (!isText(name, ACCOUNT_MAX_NAME_LENGTH) || !isBase64Url(publicKey, ACCOUNT_MAX_PUBLIC_KEY_LENGTH)) return null
  if (typeof commit !== 'string' || !HEX64.test(commit) || !isToken(proof)) return null
  const base = { kind, member, name, publicKey, commit, proof } as const
  if (node === undefined) return base
  if (member !== 'desktop' || !isRecord(node) || typeof node.fingerprint !== 'string' || !HEX64.test(node.fingerprint) ||
      !isText(node.name, ACCOUNT_MAX_NAME_LENGTH) || !isText(node.platform, 32)) return null
  return { ...base, node: { fingerprint: node.fingerprint, name: node.name, platform: node.platform } }
}

export function parseAccountJoinOpened(value: unknown): AccountJoinOpened | null {
  if (!isRecord(value)) return null
  const { id, name, nonce, accountPublicKey } = value
  if (typeof id !== 'string' || !JOIN_TOKEN.test(id) || typeof nonce !== 'string' || !JOIN_TOKEN.test(nonce)) return null
  if (!isText(name, ACCOUNT_MAX_NAME_LENGTH) || !isBase64Url(accountPublicKey, ACCOUNT_MAX_PUBLIC_KEY_LENGTH)) return null
  return { id, name, nonce, accountPublicKey }
}

export type AccountChallengeResult = { nonce: string }
export type AccountLoginRequest = {
  memberId: string
  nonce: string
  signature: string
  statements?: AccountStatement[]
}
export type AccountLoginResult = {
  token: string
  desktopName: string
  /** 节点自己的成员 id */
  memberId: string
  accountPublicKey: string
  statements: AccountStatement[]
  /** 本机私网 IPv4:端口 */
  lan: string[]
  /** 只发给 desktop 成员和 root */
  directToken?: string
}
export type AccountRosterRequest = { statements: AccountStatement[] }
/** lan 与登录结果同义：手机令牌长期有效，靠它刷新局域网地址。 */
export type AccountRosterResult = { statements: AccountStatement[]; lan: string[]; links?: NodeLink[] }
/** `/account/*` 固定的错误码；Bearer 失效沿用网关的 unauthorized。 */
/** pending 与 denied 只用于申请加入：对方还没处理，或已拒绝。 */
export type AccountErrorCode = 'account_revoked' | 'account_denied' | 'invalid_code' | 'forbidden' | 'unavailable' | 'pending' | 'denied'

// ---- daemon RPC（T61 §4）----

/** 正连着节点的账户成员。via 缺省表示节点分辨不出线路。 */
export type NodeLink = { memberId: string; via?: 'lan' | 'hub'; chatActive?: boolean }
export type NodeStatus = {
  enabled: boolean
  running: boolean
  hub: 'disabled' | 'connecting' | 'online' | 'offline' | 'revoked'
  accountId?: string
  memberId?: string
  name?: string
  fingerprint?: string
  autostart: boolean
  autostartSupported: boolean
  lan: string[]
  links?: NodeLink[]
  error?: string
}
export type NodeProject = {
  id: string
  path: string
  name: string
  trusted: boolean
  /** 节点手机网关登记或重新添加过此目录，供所属电脑同步。 */
  addedFromMobile?: true
  /** 手机在节点上显式确认了项目信任，供所属电脑接收。 */
  trustedFromMobile?: true
  hidden?: boolean
  group?: boolean
  groupPath?: string
  extraDirs?: string[]
  lastOpenedAt: number
}
export type NodeProjectOp =
  | { op: 'upsert'; project: Omit<NodeProject, 'id'> }
  | { op: 'remove'; path: string }

export type NodeEnableParams = {
  accountPublicKey: string
  memberId: string
  name: string
  hub: AccountHub
  device: AccountHubDevice
  secret: string
  statements: AccountStatement[]
  autostart: boolean
}
export type NodeEnrollReplyParams = {
  id: string
  ok: boolean
  result?: unknown
  error?: { code: string; message: string }
}
/** evt `node.enroll.request`，只发给声明过监听的 ipc 会话。 */
export type NodeEnrollRequestEvent = { id: string; request: AccountRelayRequest }
/** evt `node.projects.changed` */
export type NodeProjectsChangedEvent = { projects: NodeProject[] }

export interface AccountNodeMethods {
  'node.prepare': { params: void; result: { fingerprint: string; hostname: string; platform: string } }
  'node.enable': { params: NodeEnableParams; result: NodeStatus }
  /** 停止网关、移除自启、删除配置与名单 */
  'node.disable': { params: void; result: NodeStatus }
  /** 直连会话也可调用，此时不返回 error 细节 */
  'node.status': { params: void; result: NodeStatus }
  'node.autostart': { params: { enabled: boolean }; result: NodeStatus }
  'node.roster.merge': { params: { statements: AccountStatement[] }; result: { statements: AccountStatement[] } }
  /** 桌面为此目标筛选后的设置，目标 id 已改写为 local */
  'node.prefs.put': { params: { settings: unknown }; result: { ok: true } }
  /** 直连会话可用 */
  'node.projects.list': { params: void | { knownPaths: string[] }; result: { projects: NodeProject[]; removedByMobile?: string[] } }
  /** 节点手机网关经本机 IPC 添加项目，已有项目沿用信任。 */
  'node.projects.add': { params: { path: string; trusted: boolean }; result: { projects: NodeProject[] } }
  /** 节点手机网关经本机 IPC 管理现有项目。 */
  'node.projects.manage': { params: { id: string; path: string; action: 'hide' | 'remove' | 'trust' }; result: { ok: true } }
  /** 直连会话可用，但忽略其 trusted */
  'node.projects.apply': { params: { ops: NodeProjectOp[] }; result: { projects: NodeProject[] } }
  'node.enroll.listen': { params: void; result: { ok: true } }
  'node.enroll.reply': { params: NodeEnrollReplyParams; result: { ok: true } }
}
