import { encodeAccountInvite, type AccountMember, type AccountStatement } from '@qn/codex-client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { accountConnectionId, joinAccount, leaveAccount, resetAccountForTest, syncRoster } from './account'
import { useAccount } from './accountState'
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
  signed = []
  calls = []
  setGateway(new GatewayClient({ call: native, onStream: () => () => undefined } as unknown as NativeClient))
  resetAccountForTest()
  useApp.setState({ connections: [], activeId: null, booting: false, eventsConnected: false, needsRepair: {} })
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
  await expect(joinAccount(link)).rejects.toThrow('已加入账户')
  await leaveAccount()
  expect(useApp.getState().connections).toEqual([paired])
  expect(storage.get('account')).toBeNull()
  expect(calls.some(({ method }) => method === 'account.reset')).toBe(true)
})
