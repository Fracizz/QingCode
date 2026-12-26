import { describe, expect, it } from 'vitest'
import { ACCOUNT_JOIN_TTL_MS, type AccountJoinDevice, type AccountJoinOpen } from '@qn/protocol'
import { JOIN_LIMIT, JoinRequests, joinCode, joinCommit, newJoinToken } from './joinRequests'

const ACCOUNT = 'account-key'
const NODE = 'a'.repeat(64)
const device: AccountJoinDevice = { member: 'phone', name: 'Pixel', publicKey: 'phone-key' }

function setup() {
  const clock = { now: 1_000 }
  const requests = new JoinRequests(() => clock.now)
  const open = (from: AccountJoinDevice = device) => {
    const nonce = newJoinToken()
    const commit = joinCommit(from, nonce)
    const request: AccountJoinOpen = { kind: 'open', ...from, commit, proof: 'p' }
    const opened = requests.open(ACCOUNT, request)
    return opened && { ...opened, own: nonce, commit }
  }
  return { clock, requests, open }
}

describe('加入申请', () => {
  it('揭示随机数后才显示，两边算出同一组数字', () => {
    const { requests, open } = setup()
    const { id, nonce, own, commit } = open()!
    expect(requests.prompts(ACCOUNT)).toEqual([])
    expect(requests.reveal(ACCOUNT, NODE, id, own)).toBe(true)
    expect(requests.prompts(ACCOUNT)).toMatchObject([{
      id, name: 'Pixel', code: joinCode({ commit, nonce: own, peerNonce: nonce, accountPublicKey: ACCOUNT, fingerprint: NODE }),
    }])
    expect(requests.reveal(ACCOUNT, NODE, id, own)).toBe(false)
  })

  it('揭示的随机数与承诺不符时作废', () => {
    const { requests, open } = setup()
    const { id, own } = open()!
    expect(requests.reveal(ACCOUNT, NODE, id, newJoinToken())).toBe(false)
    expect(requests.reveal(ACCOUNT, NODE, id, own)).toBe(false)
    expect(requests.prompts(ACCOUNT)).toEqual([])
  })

  it('中间人替换公钥、节点指纹或账户后数字不同', () => {
    const own = newJoinToken()
    const base = { commit: joinCommit(device, own), nonce: own, peerNonce: newJoinToken(), accountPublicKey: ACCOUNT, fingerprint: NODE }
    const code = joinCode(base)
    // 数字只有六位，偶然相同的概率为百万分之一，多试几组避免误报。
    const differs = (change: () => Partial<typeof base>) => Array.from({ length: 3 }, () => joinCode({ ...base, ...change() })).some((item) => item !== code)
    expect(differs(() => ({ commit: joinCommit({ ...device, publicKey: 'evil' }, own) }))).toBe(true)
    expect(differs(() => ({ fingerprint: 'b'.repeat(64) }))).toBe(true)
    expect(differs(() => ({ accountPublicKey: 'evil' }))).toBe(true)
    expect(differs(() => ({ peerNonce: newJoinToken() }))).toBe(true)
  })

  it('允许前不能领取，允许后只有同一台设备能领取一次', () => {
    const { requests, open } = setup()
    const { id, own } = open()!
    const claim = { code: id, kind: 'phone' as const, name: device.name, publicKey: device.publicKey }
    expect(requests.take(ACCOUNT, claim)).toBeNull()
    expect(requests.answer(ACCOUNT, id, true)).toBe(false)
    requests.reveal(ACCOUNT, NODE, id, own)
    expect(requests.take(ACCOUNT, claim)).toBe('pending')
    expect(requests.answer(ACCOUNT, id, true)).toBe(true)
    expect(requests.answer(ACCOUNT, id, false)).toBe(false)
    expect(requests.take(ACCOUNT, { ...claim, publicKey: 'evil' })).toBeNull()
    expect(requests.take(ACCOUNT, { ...claim, kind: 'desktop' })).toBeNull()
    expect(requests.take(ACCOUNT, claim)).toBe('approved')
    expect(requests.take(ACCOUNT, claim)).toBeNull()
  })

  it('换账户后已允许的申请作废，过期的不再显示', () => {
    const { clock, requests, open } = setup()
    const first = open()!
    requests.reveal(ACCOUNT, NODE, first.id, first.own)
    requests.answer(ACCOUNT, first.id, true)
    expect(requests.take('other', { code: first.id, kind: 'phone', name: device.name, publicKey: device.publicKey })).toBeNull()
    const second = open()!
    requests.reveal(ACCOUNT, NODE, second.id, second.own)
    clock.now += ACCOUNT_JOIN_TTL_MS
    expect(requests.prompts(ACCOUNT)).toEqual([])
    expect(requests.answer(ACCOUNT, second.id, true)).toBe(false)
  })

  it('同时等待的申请有上限，没有揭示的很快让出名额', () => {
    const { clock, requests, open } = setup()
    for (let index = 0; index < JOIN_LIMIT; index++) expect(open()).not.toBeNull()
    expect(open()).toBeNull()
    clock.now += 60_000
    expect(open()).not.toBeNull()
    expect(requests.prompts(ACCOUNT)).toEqual([])
  })
})
