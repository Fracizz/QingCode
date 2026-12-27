import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { accountLoginMessage, type AccountMemberKind } from '@qn/protocol'
import {
  accountIdOf, generateAccountKeyPair, newAccountMemberId, signAccountData, signAccountStatement,
} from '../../../../../packages/server/src/account/crypto'
import { sendError } from '../mobile/gatewayHttp'
import { DeviceStore } from '../mobile/pairing'
import { AccountRoutes } from './accountRoutes'
import { ensureAbortSignalAny } from './abortSignal'

const account = generateAccountKeyPair()
let now = 1_000_000
let root: string
let url: string
const server = createServer()

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'qn-account-routes-'))
  const routes = new AccountRoutes({
    accountPublicKey: account.publicKey, memberId: newAccountMemberId(), name: 'node', fingerprint: 'a'.repeat(64),
    devices: new DeviceStore(join(root, 'devices.json')), statements: [], lan: () => [],
    links: async () => [{ memberId: 'connected', via: 'lan', chatActive: true }],
    merge: async (statements) => statements, grant: async () => 'grant', enroll: async (request) => ({ request }),
    disconnect() {}, now: () => now,
  })
  server.on('request', (req, res) => {
    void routes.handle(req, res, req.url ?? '').catch((error: { status: number; code: string; message: string }) =>
      sendError(res, error.status, error.code, error.message))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})

afterAll(async () => {
  server.close()
  await rm(root, { recursive: true, force: true })
})

const post = async (path: string, body: object, token?: string) => {
  const response = await fetch(url + path, { method: 'POST', body: JSON.stringify(body), headers: token ? { Authorization: `Bearer ${token}` } : {} })
  return { status: response.status, body: await response.json() as Record<string, any> }
}

async function signedLogin() {
  const { body } = await post('/account/challenge', { memberId: 'root' })
  const signature = signAccountData(account.privateKey, accountLoginMessage({
    accountId: accountIdOf(account.publicKey), fingerprint: 'a'.repeat(64), memberId: 'root', nonce: body.nonce,
  }))
  return { memberId: 'root', nonce: body.nonce as string, signature }
}

it('申请加入只转交格式正确的请求', async () => {
  const open = {
    kind: 'open', member: 'phone', name: 'Pixel', publicKey: generateAccountKeyPair().publicKey,
    commit: 'a'.repeat(64), proof: 'p'.repeat(43),
  }
  expect(await post('/account/request', { ...open, extra: 1 })).toEqual({ status: 200, body: { request: open } })
  for (const body of [
    { ...open, publicKey: 'bm90LWEta2V5' }, { ...open, commit: 'short' }, { ...open, name: 'a\nb' }, { ...open, member: 'node' },
    { ...open, node: { fingerprint: 'b'.repeat(64), name: 'n', platform: 'linux' } },
    { kind: 'reveal', id: 'x' }, { kind: 'key', memberId: 'x' }, {},
  ]) expect(await post('/account/request', body)).toMatchObject({ status: 400 })
})

it('账户密钥登录拿到令牌和直连授权', async () => {
  expect(await post('/account/login', await signedLogin()))
    .toMatchObject({ status: 200, body: { directToken: 'grant', desktopName: 'node' } })
})

it('账户密钥只转交名单里的电脑领取，成员按令牌认定', async () => {
  const accountId = accountIdOf(account.publicKey)
  const login = async (kind: AccountMemberKind) => {
    const id = newAccountMemberId()
    const key = generateAccountKeyPair()
    const statements = [signAccountStatement(account.privateKey, {
      v: 1, account: accountId, type: 'member', member: { id, kind, name: kind, publicKey: key.publicKey, seq: 1, addedAt: 1 },
    })]
    const { nonce } = (await post('/account/challenge', { memberId: id })).body
    const signature = signAccountData(key.privateKey, accountLoginMessage({ accountId, fingerprint: 'a'.repeat(64), memberId: id, nonce }))
    return { id, token: (await post('/account/login', { memberId: id, nonce, signature, statements })).body.token as string }
  }
  const desktop = await login('desktop')
  expect(await post('/account/key', { memberId: 'other' }, desktop.token))
    .toEqual({ status: 200, body: { request: { kind: 'key', memberId: desktop.id } } })
  expect((await post('/account/roster', { statements: [] }, desktop.token)).body.links)
    .toEqual([{ memberId: 'connected', via: 'lan', chatActive: true }])
  const phone = await login('phone')
  expect((await post('/account/key', {}, phone.token)).status).toBe(403)
  expect((await post('/account/roster', { statements: [] }, phone.token)).body.links)
    .toEqual([{ memberId: 'connected', via: 'lan' }])
  expect((await post('/account/key', {}, (await post('/account/login', await signedLogin())).body.token)).status).toBe(403)
  expect((await post('/account/key', {})).status).toBe(401)
})

it('nonce 过期后拒绝', async () => {
  const login = await signedLogin()
  now += 60_000
  expect(await post('/account/login', login)).toMatchObject({ status: 401, body: { error: { code: 'account_denied' } } })
})

it('未使用的 nonce 超过上限时淘汰最早的', async () => {
  const oldest = await signedLogin()
  for (let batch = 0; batch < 8; batch++) {
    await Promise.all(Array.from({ length: 64 }, () => post('/account/challenge', { memberId: 'root' })))
  }
  expect((await post('/account/login', oldest)).status).toBe(401)
  expect((await post('/account/login', await signedLogin())).status).toBe(200)
}, 30_000)

it('没有 AbortSignal.any 的运行时用自带实现', () => {
  const target: { any?: (signals: AbortSignal[]) => AbortSignal } = {}
  ensureAbortSignalAny(target)
  const first = new AbortController()
  const second = new AbortController()
  const combined = target.any!([first.signal, second.signal])
  expect(combined.aborted).toBe(false)
  second.abort('reason')
  expect([combined.aborted, combined.reason]).toEqual([true, 'reason'])
  expect(target.any!([second.signal]).aborted).toBe(true)
})
