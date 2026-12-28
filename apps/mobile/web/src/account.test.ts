import { encodeAccountInvite, type AccountMember, type AccountStatement } from '@qn/codex-client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { accountConnectionId, joinAccount, joinByPairing, leaveAccount, resetAccountForTest, startAccount, syncRoster } from './account'
import { announceAccountReady, useAccount } from './accountState'
import { GatewayClient, setGateway } from './client'
import { NativeRequestError, type NativeClient } from './native'
import { parseConnections, serializeConnections } from './state'
import { useApp } from './store'

const ACCOUNT = 'a'.repeat(32)
const PHONE = 'f'.repeat(32)
const NODE_A = '1'.repeat(32)
const NODE_B = '2'.repeat(32)
const FP_A = '1'.repeat(64)
const FP_B = '2'.repeat(64)
const link = encodeAccountInvite({ host: 'a.example', port: 443, fp: FP_A, name: '工作电脑', code: 'join-code' })

const sign = (body: object, sig = 'good'): AccountStatement => ({ payload: JSON.stringify({ v: 1, account: ACCOUNT, ...body }), sig })
const member = (value: Partial<AccountMember> & Pick<AccountMember, 'id' | 'kind'>, sig?: string) =>
  sign({ type: 'member', member: { name: value.id.slice(0, 2), seq: 1, addedAt: 1, ...value } }, sig)
const phone = member({ id: PHONE, kind: 'phone', publicKey: 'cGhvbmU' })
const nodeA = member({ id: NODE_A, kind: 'node', fingerprint: FP_A, routes: [{ host: 'a.example', port: 443 }] })
const nodeB = member({ id: NODE_B, kind: 'node', fingerprint: FP_B, routes: [{ host: 'b.example', port: 443 }] })

type Params = Record<string, unknown> & { host?: string; path?: string; token?: string; data?: string; signature?: string }
let storage: Map<string, string | null>
let tokens: Map<string, string>
let statements: AccountStatement[]
let issued: number
let revoked: boolean
let enrollError: NativeRequestError | null
let localNodeId: string | undefined
let signed: string[]
let calls: { method: string; params: Params }[]

async function native(method: string, params: Params = {}): Promise<unknown> {
  calls.push({ method, params })
  switch (method) {
    case 'storage.get': return storage.get(String(params.key)) ?? null
    case 'storage.set': storage.set(String(params.key), params.value as string | null); return { ok: true }
    case 'account.identity': return { publicKey: 'cGhvbmU', deviceName: 'Pixel' }
    case 'account.verify': return { ok: params.signature === 'good' }
    case 'account.sign': signed.push(params.data!); return { signature: 'c2ln' }
    case 'account.reset': return { ok: true }
    case 'probe': return { fingerprint: params.host === 'a.example' ? FP_A : FP_B, version: '1', protocol: 1 }
    case 'account.request':
      if (params.path === '/account/enroll') return { accountPublicKey: 'cHVi', memberId: PHONE, statements }
      if (revoked) throw new NativeRequestError('revoked', 'account_revoked')
      if (params.path === '/account/challenge') return { nonce: 'nonce' }
      if (params.path === '/account/login') {
        const token = `token-${++issued}`
        tokens.set(params.host!, token)
        return { token, statements, lan: [] }
      }
      return { statements, lan: [] }
    case 'rpc':
      if (params.method === 'mobile.account.enroll') {
        if (enrollError) throw enrollError
        return { ok: true, result: { accountPublicKey: 'cHVi', memberId: PHONE, statements, ...(localNodeId ? { localNodeId } : {}) } }
      }
      if (tokens.get(params.host!) !== params.token) throw new NativeRequestError('expired', 'unauthorized')
      return { ok: true, result: params.token }
    default: return null
  }
}

const connection = (id: string) => useApp.getState().connections.find((item) => item.id === accountConnectionId(id))!

beforeEach(() => {
  storage = new Map()
  tokens = new Map()
  statements = [phone, nodeA, nodeB]
  issued = 0
  revoked = false
  enrollError = null
  localNodeId = undefined
  signed = []
  calls = []
  setGateway(new GatewayClient({ call: native, onStream: () => () => undefined } as unknown as NativeClient))
  resetAccountForTest()
  useApp.setState({ connections: [], activeId: null, booting: false, eventsConnected: false, eventsError: null, needsRepair: {}, connectionStatus: {}, page: 'connections' })
})

afterEach(() => {
  setGateway(null)
  vi.restoreAllMocks()
})

it('加入后为每个节点建立连接，签名不通过的节点不接受，重启后仍可读回', async () => {
  statements = [phone, nodeA, member({ id: NODE_B, kind: 'node', fingerprint: FP_B, routes: [{ host: 'b.example', port: 443 }] }, 'bad')]
  await joinAccount(link)
  expect(useApp.getState().connections.map((item) => item.accountNode)).toEqual([NODE_A])
  expect(useAccount.getState()).toMatchObject({ accountId: ACCOUNT, memberId: PHONE, removed: false })
  expect(parseConnections(serializeConnections(useApp.getState().connections))).toEqual(useApp.getState().connections)
  expect(storage.get('connections')).not.toContain('token-')
})

it('账户公钥与本机声明对不上时拒绝加入', async () => {
  statements = [member({ id: PHONE, kind: 'phone', publicKey: 'b3RoZXI' }), nodeA]
  await expect(joinAccount(link)).rejects.toThrow('账户签名校验失败')
  expect(useApp.getState().connections).toEqual([])
  expect(storage.get('account')).toBeUndefined()
})

it('首次访问自动登录并绑定节点指纹，令牌失效时只重新登录一次', async () => {
  await joinAccount(link)
  const gateway = new GatewayClient({ call: native, onStream: () => () => undefined } as unknown as NativeClient)
  const conn = connection(NODE_A)
  await expect(Promise.all([gateway.rpc(conn, 'projects.list'), gateway.rpc(conn, 'targets.list')])).resolves.toEqual(['token-1', 'token-1'])
  expect(signed).toEqual([['qn-account-login-v1', ACCOUNT, FP_A, PHONE, 'nonce'].join('\n')])
  tokens.set('a.example', 'rotated')
  await expect(gateway.rpc(conn, 'projects.list')).resolves.toBe('token-2')
  expect(signed).toHaveLength(2)
})

it('登录时携带自己的声明，未见过这台手机的节点也能确认身份', async () => {
  await joinAccount(link)
  const gateway = new GatewayClient({ call: native, onStream: () => () => undefined } as unknown as NativeClient)
  await gateway.rpc(connection(NODE_B), 'projects.list')
  const login = calls.find(({ params }) => params.path === '/account/login')!
  expect((login.params.body as { statements: AccountStatement[] }).statements).toContainEqual(phone)
})

it('名单撤销某个节点后移除它的连接，旧名单不能让它恢复', async () => {
  await joinAccount(link)
  statements = [phone, nodeA, nodeB, sign({ type: 'revoke', id: NODE_B, seq: 2 })]
  await syncRoster(connection(NODE_A), true)
  expect(useApp.getState().connections.map((item) => item.accountNode)).toEqual([NODE_A])
  statements = [phone, nodeA, nodeB]
  await syncRoster(connection(NODE_A), true)
  expect(useApp.getState().connections.map((item) => item.accountNode)).toEqual([NODE_A])
})

it('手机被撤销后清空机器，保留单独配对的电脑，并可重新加入', async () => {
  await joinAccount(link)
  const paired = { id: 'pc', name: 'PC', host: 'pc.example', port: 1, fp: '9'.repeat(64), token: 'pair', desktopName: 'PC', createdAt: 1 }
  await useApp.getState().replaceConnections([...useApp.getState().connections, paired])
  revoked = true
  const gateway = new GatewayClient({ call: native, onStream: () => () => undefined } as unknown as NativeClient)
  await expect(gateway.rpc(connection(NODE_A), 'projects.list')).rejects.toMatchObject({ code: 'unauthorized' })
  // 只有一台拒绝时可能是它换了账户，其余机器保留。
  expect(useApp.getState().connections).toHaveLength(3)
  await expect(gateway.rpc(connection(NODE_B), 'projects.list')).rejects.toMatchObject({ code: 'unauthorized' })
  expect(useApp.getState().connections).toEqual([paired])
  expect(useAccount.getState().removed).toBe(true)
  revoked = false
  await joinAccount(link)
  expect(useApp.getState().connections).toHaveLength(3)
  // 再扫同一账户的加入码直接沿用，其他账户的才拒绝。
  await expect(joinAccount(link)).resolves.toBeUndefined()
  await expect(joinAccount(encodeAccountInvite({ host: 'c.example', port: 443, fp: '3'.repeat(64), name: 'C', code: 'join-code' }))).rejects.toThrow('已加入账户')
  await leaveAccount()
  expect(useApp.getState().connections).toEqual([paired])
  expect(storage.get('account')).toBeNull()
  expect(calls.some(({ method }) => method === 'account.reset')).toBe(true)
})

const pairedPc = (pairingId: string) => ({
  id: 'pc', name: 'PC', host: 'pc.example', port: 1, fp: '9'.repeat(64), token: 'pair', desktopName: 'PC', createdAt: 1, pairingId,
})
const enrolls = () => calls.filter(({ params }) => params.method === 'mobile.account.enroll').map(({ params }) => params.params)

it('已配对的电脑能管理账户时免扫码加入，当前电脑不变', async () => {
  const pc = pairedPc('p1')
  useApp.setState({ connections: [pc], activeId: 'pc' })
  await joinByPairing(pc)
  expect(useAccount.getState()).toMatchObject({ accountId: ACCOUNT, memberId: PHONE })
  expect(useApp.getState().connections.map((item) => item.accountNode)).toEqual([undefined, NODE_A, NODE_B])
  expect(useApp.getState().activeId).toBe('pc')
  await joinByPairing(pc)
  expect(enrolls()).toEqual([{ name: 'Pixel', publicKey: 'cGhvbmU' }])
})

it('电脑没有账户时保持原样，之后可以再试', async () => {
  const pc = pairedPc('p1')
  useApp.setState({ connections: [pc] })
  enrollError = new NativeRequestError('none', 'not_found')
  await expect(joinByPairing(pc)).rejects.toThrow('none')
  expect(useAccount.getState().accountId).toBeNull()
  enrollError = null
  await joinByPairing(pc)
  expect(useAccount.getState().accountId).toBe(ACCOUNT)
})

it('扫码加入的手机只登记配对关系', async () => {
  const pc = pairedPc('p1')
  useApp.setState({ connections: [pc] })
  await joinAccount(link)
  await joinByPairing(pc)
  expect(enrolls()).toEqual([{ name: 'Pixel', publicKey: 'cGhvbmU', accountId: ACCOUNT }])
})

it('主动退出后不会被自动加回，重新配对后才会', async () => {
  const pc = pairedPc('p1')
  useApp.setState({ connections: [pc] })
  await joinByPairing(pc)
  await leaveAccount()
  await joinByPairing(pc)
  expect(useAccount.getState().accountId).toBeNull()
  await joinByPairing(pairedPc('p2'))
  expect(useAccount.getState().accountId).toBe(ACCOUNT)
})

it('连上配对的电脑时自动尝试加入，电脑稍后才有账户时收到通知再加入', async () => {
  const pc = pairedPc('p1')
  enrollError = new NativeRequestError('none', 'not_found')
  const stop = startAccount()
  try {
    useApp.setState({ connections: [pc], activeId: 'pc', eventsConnected: true })
    await vi.waitFor(() => expect(enrolls()).toHaveLength(1))
    expect(useAccount.getState().accountId).toBeNull()
    enrollError = null
    // 上一次尝试收尾后才会发起新的请求。
    await vi.waitFor(() => {
      announceAccountReady()
      expect(useAccount.getState().accountId).toBe(ACCOUNT)
    })
  } finally {
    stop()
  }
})

const named = (name: string, seq: number) =>
  member({ id: NODE_A, kind: 'node', name, seq, fingerprint: FP_A, routes: [{ host: 'a.example', port: 443 }] })
const pcNow = () => useApp.getState().connections.find((item) => item.id === 'pc')!

it('账户节点同步 SSH 连接名，手动设备名随下一次名单刷新生效', async () => {
  const node = { id: NODE_A, kind: 'node' as const, fingerprint: FP_A, routes: [{ host: 'a.example', port: 443 }] }
  const nameSource = { sshDesktopId: '3'.repeat(32) }
  statements = [phone, member({ ...node, name: '编译机', nameSource })]
  await joinAccount(link)
  expect(connection(NODE_A).name).toBe('编译机')
  statements = [phone, member({ ...node, name: '编译机二号', seq: 2, nameSource })]
  await syncRoster(connection(NODE_A), true)
  expect(connection(NODE_A).name).toBe('编译机二号')
  statements = [phone, member({ ...node, name: '手动设备名', seq: 3, nameSource: 'manual' })]
  await syncRoster(connection(NODE_A), true)
  expect(connection(NODE_A).name).toBe('手动设备名')
})

it('配对的电脑与它的账户节点对应起来，改名后跟随，单独改过的名称保留', async () => {
  const pc = pairedPc('p1')
  statements = [phone, named('PC', 1), nodeB]
  localNodeId = NODE_A
  useApp.setState({ connections: [pc] })
  await joinByPairing(pc)
  expect(pcNow()).toMatchObject({ linkedNode: NODE_A, name: 'PC' })
  expect(parseConnections(serializeConnections(useApp.getState().connections))).toEqual(useApp.getState().connections)

  statements = [phone, named('办公室', 2), nodeB]
  await joinByPairing(pcNow(), true)
  expect(connection(NODE_A).name).toBe('办公室')
  expect(pcNow()).toMatchObject({ name: '办公室', desktopName: '办公室' })

  await useApp.getState().replaceConnections(useApp.getState().connections.map((item) => item.id === 'pc' ? { ...item, name: '我的叫法' } : item))
  statements = [phone, named('主力机', 3), nodeB]
  await joinByPairing(pcNow(), true)
  expect(connection(NODE_A).name).toBe('主力机')
  expect(pcNow().name).toBe('我的叫法')

  // 电脑降级后不再告知节点，恢复分开显示。
  localNodeId = undefined
  await joinByPairing(pcNow(), true)
  expect(pcNow().linkedNode).toBeUndefined()
})

it('列表页上配对连接确认离线时临时改用账户连接，看对话时不切换', async () => {
  const pc = { ...pairedPc('p1'), linkedNode: NODE_A }
  await joinAccount(link)
  const activate = vi.fn(async () => {})
  const refreshStatuses = vi.fn(async () => {})
  useApp.setState({ connections: [pc, ...useApp.getState().connections], activeId: 'pc', activate, refreshStatuses, page: 'chat' })
  const stop = startAccount()
  try {
    const nodeId = accountConnectionId(NODE_A)
    useApp.setState({ eventsError: '连不上' })
    useApp.setState({ connectionStatus: { pc: 'offline', [nodeId]: 'online' } })
    expect(activate).not.toHaveBeenCalled()
    useApp.setState({ connectionStatus: {}, page: 'workspace' })
    expect(refreshStatuses).toHaveBeenCalledOnce()
    useApp.setState({ connectionStatus: { pc: 'checking', [nodeId]: 'checking' } })
    expect(refreshStatuses).toHaveBeenCalledOnce()
    useApp.setState({ connectionStatus: { pc: 'offline', [nodeId]: 'online' } })
    expect(activate).toHaveBeenCalledWith(nodeId, 'workspace', { restore: false, temporary: true })
  } finally {
    stop()
  }
})
