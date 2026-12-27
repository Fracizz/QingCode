import { createHash } from 'node:crypto'
import {
  accountJoinCode, accountJoinCodeMessage, accountJoinCommitMessage, accountJoinProofMessage,
  type AccountJoinOpen, type AccountJoinRequest,
} from '@qn/codex-client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as account from './account'
import { cancelJoin, confirmJoin, requestJoin } from './accountRequest'
import { useAccount } from './accountState'
import { GatewayClient, setGateway } from './client'
import { NativeRequestError, type NativeClient } from './native'

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const FP = 'a'.repeat(64)
const PEER_NONCE = 'n'.repeat(32)
const ID = 'i'.repeat(32)
const device = { id: 'd', name: 'PC', host: 'pc.example', port: 443, fingerprint: FP, online: true, lastSeenAt: 0, bytes: 0, user: 'alice' }

let sent: { path: string; body: AccountJoinRequest & Record<string, unknown> }[]
let proofs: string[]
let openError: NativeRequestError | null
let enroll: () => unknown
let devices: object[]
const adopt = vi.spyOn(account, 'adoptAccount')

async function native(method: string, params: Record<string, any> = {}): Promise<unknown> {
  switch (method) {
    case 'hub.devices': return { devices }
    case 'hub.proof': proofs.push(params.data); return { proof: 'p'.repeat(43) }
    case 'account.identity': return { publicKey: 'cGhvbmU', deviceName: 'Pixel' }
    case 'account.request':
      sent.push({ path: params.path, body: params.body })
      if (params.path === '/account/enroll') return enroll()
      if (params.body.kind !== 'open') return { ok: true }
      if (openError) throw openError
      return { id: ID, name: '公司电脑', nonce: PEER_NONCE, accountPublicKey: 'cHVi' }
    default: return null
  }
}

const requests = (kind: string) => sent.filter(({ body }) => body.kind === kind)
const pending = () => { throw new NativeRequestError('等待', 'pending') }

beforeEach(() => {
  vi.useFakeTimers()
  sent = []
  proofs = []
  openError = null
  enroll = pending
  devices = [device, { ...device, fingerprint: 'b'.repeat(64), online: false }]
  adopt.mockReset().mockResolvedValue(undefined)
  account.resetAccountForTest()
  setGateway(new GatewayClient({ call: native, onStream: () => () => undefined } as unknown as NativeClient))
})
afterEach(async () => {
  await cancelJoin()
  setGateway(null)
  vi.useRealTimers()
})

it('先承诺再揭示，算出的数字与电脑一致，只向在线的设备申请', async () => {
  const ticket = await requestJoin()
  const open = requests('open')[0]!.body as AccountJoinOpen
  const { nonce } = requests('reveal')[0]!.body as unknown as { nonce: string }
  expect(sent.map(({ body }) => body.kind)).toEqual(['open', 'reveal'])
  expect(open.commit).toBe(sha256(accountJoinCommitMessage({ member: 'phone', name: 'Pixel', publicKey: 'cGhvbmU' }, nonce)))
  expect(JSON.stringify(open)).not.toContain(nonce)
  expect(proofs).toEqual([accountJoinProofMessage(FP, open.commit)])
  expect(ticket.peers).toEqual([{ name: '公司电脑', code: accountJoinCode(sha256(accountJoinCodeMessage({
    commit: open.commit, nonce, peerNonce: PEER_NONCE, accountPublicKey: 'cHVi', fingerprint: FP,
  }))) }])
})

it('等到电脑允许后才加入，账户与核对时不同则不接受', async () => {
  await requestJoin()
  const joining = confirmJoin()
  await vi.advanceTimersByTimeAsync(2_000)
  expect(adopt).not.toHaveBeenCalled()
  const result = { accountPublicKey: 'cHVi', memberId: 'f'.repeat(32), statements: [] }
  enroll = () => result
  await vi.advanceTimersByTimeAsync(2_000)
  await joining
  expect(adopt).toHaveBeenCalledExactlyOnceWith(result, 'cGhvbmU')
  expect(sent.at(-1)!.body).toMatchObject({ code: ID, kind: 'phone', name: 'Pixel', publicKey: 'cGhvbmU' })

  await requestJoin()
  enroll = () => ({ ...result, accountPublicKey: 'b3RoZXI' })
  await expect(confirmJoin()).rejects.toThrow('账户信息不完整')
  expect(adopt).toHaveBeenCalledTimes(1)
})

it('被拒绝、取消和过期时都不加入', async () => {
  await requestJoin()
  enroll = () => { throw new NativeRequestError('拒绝', 'denied') }
  await expect(confirmJoin()).rejects.toThrow('电脑拒绝了加入申请')

  enroll = pending
  await requestJoin()
  const stopped = expect(confirmJoin()).rejects.toMatchObject({ code: 'cancelled' })
  await vi.advanceTimersByTimeAsync(100)
  await cancelJoin()
  await vi.advanceTimersByTimeAsync(2_000)
  await stopped
  expect(requests('cancel')).toHaveLength(1)

  await requestJoin()
  const expired = expect(confirmJoin()).rejects.toThrow('已过期')
  await vi.advanceTimersByTimeAsync(10 * 60_000 + 2_000)
  await expired
  expect(adopt).not.toHaveBeenCalled()
})

it('说明不能申请的原因，已加入账户时不申请', async () => {
  openError = new NativeRequestError('未找到', 'gateway')
  await expect(requestJoin()).rejects.toThrow('电脑版本过旧')
  openError = new NativeRequestError('两台设备登录的不是同一个 Hub 账号', 'denied')
  await expect(requestJoin()).rejects.toThrow('不是同一个 Hub 账号')
  openError = new NativeRequestError('forbidden', 'forbidden')
  await expect(requestJoin()).rejects.toThrow('没有找到可以批准的电脑')
  devices = []
  await expect(requestJoin()).rejects.toThrow('没有找到可以批准的电脑')
  useAccount.setState({ accountId: 'a' })
  sent = []
  await expect(requestJoin()).rejects.toThrow('已加入账户')
  expect(sent).toEqual([])
})
