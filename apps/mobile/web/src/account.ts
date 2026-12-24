// 账户互联的手机端：加入账户、逐台机器登录、合并名单，并把每个节点维护成一条连接。
import {
  t, accountLoginMessage, isAccountMemberId, mergeStatements, parseAccountInvite, parseAccountStatements, parseStatementBody,
  type AccountMember, type AccountRoster, type AccountStatement,
} from '@qn/codex-client'
import { useAccount } from './accountState'
import { callDevice, getGateway, setAccountAuth } from './client'
import { formatAddress, normalizeFingerprint, parseLanEndpoint } from './link'
import { groupDevices } from './devices'
import { NativeRequestError } from './native'
import { errorCode } from './state'
import { useApp } from './store'
import { toast } from './toast'
import type { Connection, ProbeResult, Project } from './types'
import { showWorkspaceProject, useWorkspace } from './workspace'

const STORAGE_ACCOUNT = 'account'
/** 退出账户时已有的配对。用户主动退出后，这些电脑不再自动把手机加回去。 */
const STORAGE_DECLINED = 'account-declined'
const LAN_PROBE_TIMEOUT_MS = 1_500
const ROSTER_INTERVAL_MS = 5 * 60_000

type SavedAccount = {
  accountId: string
  accountPublicKey: string
  memberId: string
  removed?: boolean
  /** 只存验签通过的声明，读取后不再重复验证 */
  statements: AccountStatement[]
  /** 键为节点成员 id */
  tokens: Record<string, string>
  lan: Record<string, string>
}

type Endpoint = { host: string; port: number; fp: string }

let account: SavedAccount | null = null
let loaded: Promise<void> | undefined
let accountEpoch = 0
const logins = new Map<string, Promise<string>>()
const rosterSyncedAt = new Map<string, number>()
/** 称本机不在账户里的节点。回应没有账户签名，单个节点可能只是换了账户，不能据此清空本机。 */
const rejectedBy = new Set<string>()
/** 本次运行中已和电脑核对过账户的配对。 */
const linkedPairings = new Set<string>()
let pairingJoin: Promise<void> | undefined
/** 已为哪条断线提示探测过另一条连接，恢复后清空。 */
let probedError: string | null = null

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const textRecord = (value: unknown): Record<string, string> => isRecord(value)
  ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : {}

/** 节点连接的 id 由成员 id 决定，重新加入账户后仍能对上本机缓存。 */
export const accountConnectionId = (memberId: string) => `node-${memberId}`

function parseSaved(raw: string | null): SavedAccount | null {
  if (!raw) return null
  try {
    const value: unknown = JSON.parse(raw)
    if (!isRecord(value) || typeof value.accountId !== 'string' || typeof value.accountPublicKey !== 'string' ||
      typeof value.memberId !== 'string') return null
    const statements = parseAccountStatements(value.statements)
    if (!statements) return null
    return {
      accountId: value.accountId, accountPublicKey: value.accountPublicKey, memberId: value.memberId, statements,
      tokens: textRecord(value.tokens), lan: textRecord(value.lan), ...(value.removed === true ? { removed: true } : {}),
    }
  } catch {
    return null
  }
}

let writes = Promise.resolve()
function persist(): Promise<void> {
  const raw = account ? JSON.stringify(account) : null
  const write = writes.then(() => getGateway().storageSet(STORAGE_ACCOUNT, raw))
  writes = write.catch(() => undefined)
  return write
}

function publish(): void {
  useAccount.setState({
    accountId: account?.accountId ?? null, memberId: account?.memberId ?? null, removed: !!account?.removed,
  })
}

function rosterOf(saved: SavedAccount): AccountRoster {
  return mergeStatements(saved.accountId, [saved.statements], () => true).roster
}

export function loadAccount(): Promise<void> {
  loaded ??= getGateway().storageGet(STORAGE_ACCOUNT).then((raw) => {
    account = parseSaved(raw)
    publish()
  }).catch((err: unknown) => {
    loaded = undefined
    throw err
  })
  return loaded
}

/** 只有新声明才走原生验签，已保存的不重复验证。 */
async function verifiedStatements(publicKey: string, statements: readonly AccountStatement[], known: readonly AccountStatement[]): Promise<AccountStatement[]> {
  const seen = new Set(known.map((item) => `${item.sig}\n${item.payload}`))
  const checked = await Promise.all(statements.map(async (item) => {
    if (seen.has(`${item.sig}\n${item.payload}`)) return item
    const { ok } = await callDevice<{ ok: boolean }>('account.verify', { publicKey, data: item.payload, signature: item.sig })
    return ok ? item : null
  }))
  return checked.filter((item): item is AccountStatement => item !== null)
}

function nodeConnection(member: AccountMember, saved: SavedAccount, previous: Connection | undefined, keepLan: boolean): Connection | null {
  const route = member.routes?.[0]
  const lan = keepLan ? previous?.lan : saved.lan[member.id]
  const endpoint = route ?? parseLanEndpoint(lan)
  if (!endpoint || !member.fingerprint) return null
  const next: Connection = {
    id: accountConnectionId(member.id), name: member.name, host: endpoint.host, port: endpoint.port, fp: member.fingerprint,
    token: '', desktopName: member.name, createdAt: member.addedAt, accountNode: member.id, ...(lan ? { lan } : {}),
  }
  const same = previous && previous.name === next.name && previous.host === next.host && previous.port === next.port &&
    previous.fp === next.fp && previous.lan === next.lan
  return same ? previous : next
}

/** 按名单增减节点连接。内容没变时保留原对象，正在使用的连接不受影响。 */
export async function applyRoster(): Promise<void> {
  const saved = account
  const app = useApp.getState()
  const active = new Map<string, Connection>()
  const members = saved && !saved.removed ? rosterOf(saved).members.filter((member) => member.kind === 'node') : []
  for (const member of members) {
    const id = accountConnectionId(member.id)
    const previous = app.connections.find((item) => item.id === id)
    // 使用中的连接更换局域网地址会让请求与事件流分走两条线路，留到下次启动时生效。
    const conn = nodeConnection(member, saved!, previous, app.activeId === id && app.eventsConnected)
    if (conn) active.set(id, conn)
  }
  for (const conn of app.connections) {
    if (conn.accountNode && !active.has(conn.id)) await app.removeConnection(conn.id)
  }
  const current = useApp.getState().connections
  const kept = current.map((conn) => {
    const node = conn.linkedNode ? active.get(accountConnectionId(conn.linkedNode)) : undefined
    if (!node) return active.get(conn.id) ?? conn
    // 配对连接跟随账户里的名称，用户在手机上单独改过的保留。
    const follows = conn.name === conn.desktopName || conn.name === current.find((item) => item.id === node.id)?.name
    return follows && (conn.name !== node.name || conn.desktopName !== node.name)
      ? { ...conn, name: node.name, desktopName: node.name } : conn
  })
  const added = [...active.values()].filter((conn) => !current.some((item) => item.id === conn.id))
  if (!added.length && kept.every((conn, index) => conn === current[index])) return
  await useApp.getState().replaceConnections([...kept, ...added])
}

async function markRemoved(): Promise<void> {
  if (!account || account.removed) return
  account = { ...account, removed: true, tokens: {}, lan: {} }
  publish()
  await persist().catch(() => undefined)
  await applyRoster()
}

async function mergeRemote(raw: unknown, epoch: number): Promise<void> {
  const incoming = parseAccountStatements(raw)
  if (!incoming || !account) return
  const valid = await verifiedStatements(account.accountPublicKey, incoming, account.statements)
  if (epoch !== accountEpoch || !account) return
  const { statements, roster } = mergeStatements(account.accountId, [account.statements, valid], () => true)
  if (roster.revoked.includes(account.memberId)) {
    account = { ...account, statements }
    await markRemoved()
    return
  }
  const before = new Set(account.statements.map((item) => item.payload))
  if (statements.length === before.size && statements.every((item) => before.has(item.payload))) return
  account = { ...account, statements }
  await persist()
}

async function request<T>(endpoint: Endpoint, path: string, body: unknown, token?: string): Promise<T> {
  return callDevice<T>('account.request', { host: endpoint.host, port: endpoint.port, fp: endpoint.fp, path, body, ...(token ? { token } : {}) }, 30_000)
}

/** 局域网能确认同一证书时直连，否则走 Hub。 */
async function reachable(primary: Endpoint, lans: readonly (string | undefined)[]): Promise<{ endpoint: Endpoint; lan?: string }> {
  const candidates = [...new Set(lans)].flatMap((lan) => {
    const parsed = parseLanEndpoint(lan)
    return parsed ? [{ ...parsed, fp: primary.fp }] : []
  }).slice(0, 4)
  const found = await Promise.any(candidates.map(async (endpoint) => {
    const probe = await callDevice<ProbeResult>('probe', { host: endpoint.host, port: endpoint.port }, LAN_PROBE_TIMEOUT_MS)
    if (normalizeFingerprint(probe.fingerprint) !== endpoint.fp) throw new Error('fingerprint')
    return endpoint
  })).catch(() => null)
  return found ? { endpoint: found, lan: formatAddress(found.host, found.port) } : { endpoint: primary }
}

/** 记下节点报告的局域网地址。本机当前能到达的优先，都到不了时保留首个，换网后再试。 */
async function rememberLan(memberId: string, primary: Endpoint, raw: unknown): Promise<void> {
  if (!Array.isArray(raw)) return
  const lans = raw.filter((item): item is string => typeof item === 'string' && parseLanEndpoint(item) !== null)
  const { lan = lans.includes(account?.lan[memberId] ?? '') ? account?.lan[memberId] : lans[0] } = await reachable(primary, lans)
  if (!account || account.lan[memberId] === lan) return
  const next = { ...account.lan }
  if (lan) next[memberId] = lan
  else delete next[memberId]
  account = { ...account, lan: next }
}

async function login(conn: Connection): Promise<string> {
  const epoch = accountEpoch
  const saved = account
  const nodeId = conn.accountNode!
  if (!saved || saved.removed) throw new NativeRequestError(t('这台手机已被移出账户，请重新加入。'), 'unauthorized')
  const { endpoint } = await reachable(conn, [saved.lan[nodeId], conn.lan])
  try {
    const { nonce } = await request<{ nonce: string }>(endpoint, '/account/challenge', { memberId: saved.memberId })
    const { signature } = await callDevice<{ signature: string }>('account.sign', {
      data: accountLoginMessage({ accountId: saved.accountId, fingerprint: conn.fp, memberId: saved.memberId, nonce }),
    })
    const result = await request<{ token: string; statements?: unknown; lan?: unknown }>(endpoint, '/account/login', {
      memberId: saved.memberId, nonce, signature, statements: account?.statements ?? saved.statements,
    })
    if (epoch !== accountEpoch || !account) throw new NativeRequestError(t('账户已变更'), 'cancelled')
    if (typeof result.token !== 'string' || !result.token) throw new NativeRequestError(t('登录失败'), 'internal')
    rejectedBy.delete(nodeId)
    account = { ...account, tokens: { ...account.tokens, [nodeId]: result.token } }
    rosterSyncedAt.set(nodeId, Date.now())
    await rememberLan(nodeId, conn, result.lan)
    await persist().catch(() => undefined)
    // 名单变化会增减连接，不能阻塞当前请求。
    void mergeRemote(result.statements, epoch).then(applyRoster).catch(() => undefined)
    return result.token
  } catch (err) {
    const code = errorCode(err)
    if (epoch === accountEpoch && code === 'account_revoked') {
      rejectedBy.add(nodeId)
      if (rosterOf(saved).members.every((member) => member.kind !== 'node' || rejectedBy.has(member.id))) {
        await markRemoved()
        throw new NativeRequestError(t('这台手机已被移出账户，请重新加入。'), 'unauthorized')
      }
      throw new NativeRequestError(t('这台设备拒绝了登录，请在管理电脑上检查账户。'), 'unauthorized')
    }
    if (code === 'storage') throw new NativeRequestError(t('本机的账户密钥已失效，请退出账户后重新加入。'), 'unauthorized')
    if (code === 'account_denied') throw new NativeRequestError(t('这台设备拒绝了登录，请在管理电脑上检查账户。'), 'unauthorized')
    throw err
  }
}

/** 同一节点的并发请求共用一次登录。stale 为刚被拒绝的令牌，已换新时直接使用新令牌。 */
async function token(conn: Connection, stale?: string): Promise<string> {
  await loadAccount()
  const nodeId = conn.accountNode!
  const current = account?.tokens[nodeId]
  if (current && current !== stale) return current
  let pending = logins.get(nodeId)
  if (!pending) {
    pending = login(conn).finally(() => { logins.delete(nodeId) })
    logins.set(nodeId, pending)
  }
  return pending
}

setAccountAuth({ token })

/** 与节点互换名单，让撤销和新机器在不经过管理电脑时也能传开。 */
export async function syncRoster(conn: Connection, force = false): Promise<void> {
  const nodeId = conn.accountNode
  if (!nodeId || !account || account.removed) return
  if (!force && Date.now() - (rosterSyncedAt.get(nodeId) ?? 0) < ROSTER_INTERVAL_MS) return
  rosterSyncedAt.set(nodeId, Date.now())
  const epoch = accountEpoch
  const current = await token(conn)
  const { endpoint } = await reachable(conn, [account?.lan[nodeId], conn.lan])
  const result = await request<{ statements?: unknown; lan?: unknown }>(endpoint, '/account/roster', { statements: account?.statements ?? [] }, current)
  if (epoch !== accountEpoch) return
  await rememberLan(nodeId, conn, result.lan)
  await mergeRemote(result.statements, epoch)
  await persist().catch(() => undefined)
  await applyRoster()
}

export async function joinAccount(link: string): Promise<void> {
  const invite = parseAccountInvite(link)
  if (!invite) throw new NativeRequestError(t('加入链接无效，请在管理电脑上重新生成。'), 'invalid')
  await loadAccount()
  if (account && !account.removed) {
    // 配对后可能已经自动加入，再扫同一账户的加入码时直接沿用。
    if (rosterOf(account).members.some((member) => member.kind === 'node' && member.fingerprint === invite.fp)) return
    throw new NativeRequestError(t('这台手机已加入账户，请先退出再加入其他账户。'), 'conflict')
  }
  const { publicKey, deviceName } = await callDevice<{ publicKey: string; deviceName?: string }>('account.identity', {}, 60_000)
  const { endpoint } = await reachable(invite, [invite.lan])
  const result = await request<Enrolled>(endpoint, '/account/enroll', {
    code: invite.code, kind: 'phone', name: deviceName || t('手机'), publicKey,
  })
  await adoptAccount(result, publicKey)
}

type Enrolled = { accountPublicKey: string; memberId: string; statements: unknown; localNodeId?: unknown }

/** 核对电脑签发的成员声明，保存账户并建立各设备的连接。 */
async function adoptAccount(result: Enrolled, publicKey: string): Promise<void> {
  const statements = parseAccountStatements(result.statements)
  if (!statements || typeof result.accountPublicKey !== 'string' || typeof result.memberId !== 'string') {
    throw new NativeRequestError(t('电脑返回的账户信息不完整，请重试。'), 'invalid')
  }
  const valid = await verifiedStatements(result.accountPublicKey, statements, [])
  // 账户 id 取自本机成员声明。它由账户密钥签名，与加入链接固定的证书一起保证来源。
  const own = valid.map((item) => parseStatementBody(item.payload))
    .find((body) => body?.type === 'member' && body.member.id === result.memberId && body.member.publicKey === publicKey)
  if (!own) throw new NativeRequestError(t('账户签名校验失败，请在管理电脑上重新生成加入码。'), 'invalid')
  accountEpoch += 1
  logins.clear()
  rosterSyncedAt.clear()
  rejectedBy.clear()
  account = {
    accountId: own.account, accountPublicKey: result.accountPublicKey, memberId: result.memberId, statements: valid, tokens: {}, lan: {},
  }
  await persist()
  publish()
  await applyRoster()
}

const pairingKey = (conn: Connection) => conn.pairingId ?? conn.id

async function declinedPairings(): Promise<unknown[]> {
  try {
    const value: unknown = JSON.parse(await getGateway().storageGet(STORAGE_DECLINED) ?? '[]')
    return Array.isArray(value) ? value : []
  } catch (err) {
    if (err instanceof SyntaxError) return []
    throw err
  }
}

/**
 * 已配对的电脑能管理账户时，经配对连接免扫码加入。证书在配对时已固定，来源可信。
 * 手机已在账户里时只告诉电脑它对应哪条配对，方便移除时一并解除，并取回最新名单。
 */
export function joinByPairing(conn: Connection, force = false): Promise<void> {
  pairingJoin ??= enrollByPairing(conn, force).finally(() => { pairingJoin = undefined })
  return pairingJoin
}

async function enrollByPairing(conn: Connection, force: boolean): Promise<void> {
  const key = pairingKey(conn)
  if (conn.accountNode || (!force && linkedPairings.has(key))) return
  await loadAccount()
  const current = account && !account.removed ? account : null
  if (!current && (await declinedPairings()).includes(key)) return
  const epoch = accountEpoch
  const { publicKey, deviceName } = await callDevice<{ publicKey: string; deviceName?: string }>('account.identity', {}, 60_000)
  const result = await getGateway().rpc<Enrolled>(conn, 'mobile.account.enroll', {
    name: deviceName || t('手机'), publicKey, ...(current ? { accountId: current.accountId } : {}),
  })
  // 等待期间用户可能已扫码加入或退出，以用户的操作为准。
  if (epoch !== accountEpoch) return
  if (!current) {
    await adoptAccount(result, publicKey)
    await linkNode(conn, result.localNodeId)
    const count = useApp.getState().connections.filter((item) => item.accountNode).length
    toast(t('已自动加入「我的设备」，可直接连接 {count} 台设备', { count }), { tone: 'ok' })
  } else {
    await mergeRemote(result.statements, epoch)
    if (epoch !== accountEpoch) return
    await linkNode(conn, result.localNodeId)
  }
  linkedPairings.add(key)
}

/** 记下这条配对对应账户里的哪个节点。旧版电脑不返回，两条连接就分开显示。 */
async function linkNode(conn: Connection, value: unknown): Promise<void> {
  const linkedNode = isAccountMemberId(value) ? value : undefined
  const { connections, replaceConnections } = useApp.getState()
  const current = connections.find((item) => item.id === conn.id && pairingKey(item) === pairingKey(conn))
  if (current && current.linkedNode !== linkedNode) {
    const { linkedNode: _previous, ...rest } = current
    await replaceConnections(connections.map((item) => item === current ? { ...rest, ...(linkedNode ? { linkedNode } : {}) } : item))
  }
  await applyRoster()
}

/** 退出只清除本机。管理电脑上仍会列出这台手机，需要在那边移除。 */
export async function leaveAccount(): Promise<void> {
  await loadAccount()
  await getGateway().storageSet(STORAGE_DECLINED, JSON.stringify(
    useApp.getState().connections.filter((conn) => !conn.accountNode).map(pairingKey)))
  linkedPairings.clear()
  accountEpoch += 1
  logins.clear()
  rosterSyncedAt.clear()
  rejectedBy.clear()
  account = null
  await persist()
  publish()
  await applyRoster()
  await callDevice('account.reset', {}).catch(() => undefined)
}

/**
 * 配对连接确认连不上、而同一台电脑的账户连接在线时改用后者。只在列表页切换，不打断正在看的对话。
 * 只是临时改用：点设备切换条或下次启动会再试配对连接。
 */
function fallBackToNode(): void {
  const state = useApp.getState()
  if (!state.eventsError) probedError = null
  const conn = state.connections.find((item) => item.id === state.activeId)
  if (!conn?.linkedNode || state.page !== 'workspace' || state.eventsConnected || !state.eventsError || state.needsRepair[conn.id]) return
  const node = groupDevices(state.connections).find((device) => device.routes.includes(conn))?.node
  if (!node || state.needsRepair[node.id] || state.connectionVersionErrors[node.id]) return
  if (state.connectionStatus[node.id] === 'online' && state.connectionStatus[conn.id] === 'offline') {
    toast(t('{name} 的配对连接不可用，已改用账户连接', { name: conn.name }))
    void state.activate(node.id, 'workspace', { restore: false, temporary: true })
  } else if (state.eventsError !== probedError) {
    // 探测会立即改写状态并再次进到这里，先记下。
    probedError = state.eventsError
    void state.refreshStatuses()
  }
}

/** 启动时对齐连接列表，并在每次连上节点后互换名单。 */
export function startAccount(): () => void {
  let disposed = false
  const start = () => void loadAccount().then(() => disposed ? undefined : applyRoster()).catch(() => undefined)
  if (!useApp.getState().booting) start()
  const unsubscribeReady = useAccount.subscribe((state, previous) => {
    if (state.ready === previous.ready) return
    const { connections, activeId, eventsConnected } = useApp.getState()
    const conn = connections.find((item) => item.id === activeId)
    if (!conn || !eventsConnected) return
    // 账户可用、设备增减或改名时都会收到，重新读取名单。
    void (conn.accountNode ? syncRoster(conn, true) : joinByPairing(conn, true)).catch(() => undefined)
  })
  const unsubscribe = useApp.subscribe((state, previous) => {
    if (previous.booting && !state.booting) start()
    if (state.eventsConnected && !previous.eventsConnected) {
      const conn = state.connections.find((item) => item.id === state.activeId)
      if (conn?.accountNode) void syncRoster(conn).catch(() => undefined)
      // 旧版电脑不支持，或电脑还没有账户时保持原样，下次连上再试。
      else if (conn) void joinByPairing(conn).catch(() => undefined)
    }
    if (state.eventsError !== previous.eventsError || state.connectionStatus !== previous.connectionStatus || state.page !== previous.page) fallBackToNode()
  })
  return () => {
    disposed = true
    unsubscribeReady()
    unsubscribe()
  }
}

/** 仅供单测重置模块状态。 */
export function resetAccountForTest(): void {
  account = null
  loaded = undefined
  accountEpoch += 1
  logins.clear()
  rosterSyncedAt.clear()
  rejectedBy.clear()
  linkedPairings.clear()
  pairingJoin = undefined
  publish()
}

/** 从任意页面直接进入某台机器的项目。先用缓存展示，连上后再刷新对话。 */
export async function openMachineProject(conn: Connection, project: Project): Promise<void> {
  // 已经连着这台电脑的配对连接时留在原连接，项目按路径对应。
  const { activeId, eventsConnected, connections } = useApp.getState()
  const active = connections.find((item) => item.id === activeId)
  if (eventsConnected && active?.linkedNode && active.linkedNode === conn.accountNode) {
    const same = useWorkspace.getState().projects[active.id]?.items
      .find((item) => item.targetId === 'local' && item.path === project.path)
    if (same) return openMachineProject(active, same)
  }
  if (useApp.getState().activeId !== conn.id || useApp.getState().needsRepair[conn.id]) {
    // 不走 workspace 页的「恢复上次对话」，避免它与用户点选的项目抢占导航。
    const activated = useApp.getState().activate(conn.id, 'connections')
    void activated.catch(() => undefined)
    if (!await activeConnectionChanged(conn.id)) return
  }
  useApp.setState({ page: 'workspace' })
  const opened = showWorkspaceProject(project)
  if (useApp.getState().eventsConnected) return opened
  const stop = useApp.subscribe((state) => {
    if (state.activeId !== conn.id || state.selectedProjectId !== project.id || state.page !== 'threads') stop()
    else if (state.eventsConnected) {
      stop()
      void state.refreshThreads({ skipFailed: true })
    }
  })
  return opened
}

/** 切换前可能要先收回旧机器上的待发队列，等它完成。 */
function activeConnectionChanged(id: string): Promise<boolean> {
  if (useApp.getState().activeId === id) return Promise.resolve(true)
  return new Promise((resolve) => {
    const finish = (changed: boolean) => {
      clearTimeout(timer)
      unsubscribe()
      resolve(changed)
    }
    const unsubscribe = useApp.subscribe((state) => { if (state.activeId === id) finish(true) })
    const timer = setTimeout(() => finish(false), 15_000)
  })
}
