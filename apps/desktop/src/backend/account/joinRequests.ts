// 其他设备的加入申请：核对承诺、算出验证数字、限制次数。只在内存里，重启后需重新申请。
import { createHash, randomBytes } from 'node:crypto'
import {
  ACCOUNT_JOIN_TTL_MS, accountJoinCode, accountJoinCodeMessage, accountJoinCommitMessage,
  type AccountEnrollRequest, type AccountJoinDevice, type AccountJoinOpen,
} from '@qn/protocol'
import type { AccountJoinPrompt } from '../../shared/backendApi'

export const JOIN_LIMIT = 4
/** 期间被拒绝或放着不管的申请达到次数后暂停接收，避免登录码泄露时反复弹窗。 */
export const JOIN_REFUSAL_LIMIT = 5
export const JOIN_REFUSAL_WINDOW_MS = 10 * 60_000
/** 没有揭示随机数的申请不会显示，只短暂占用名额。 */
const REVEAL_TTL_MS = 60_000

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')
export const newJoinToken = (): string => randomBytes(24).toString('base64url')
export const joinCommit = (device: AccountJoinDevice, nonce: string): string => sha256(accountJoinCommitMessage(device, nonce))
export const joinCode = (input: Parameters<typeof accountJoinCodeMessage>[0]): string => accountJoinCode(sha256(accountJoinCodeMessage(input)))

type Entry = {
  device: AccountJoinDevice
  commit: string
  nonce: string
  /** 揭示后才有，此时才显示给用户 */
  code?: string
  answer?: 'approved' | 'denied'
  expiresAt: number
}

export class JoinRequests {
  private readonly entries = new Map<string, Entry>()
  private refusals: number[] = []
  private accountPublicKey: string | undefined

  constructor(private readonly now: () => number) {}

  /** 换了账户后，之前的申请连同已允许的都作废。 */
  private sync(accountPublicKey: string): void {
    if (this.accountPublicKey !== accountPublicKey) this.entries.clear()
    this.accountPublicKey = accountPublicKey
    const now = this.now()
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt > now) continue
      this.entries.delete(id)
      if (entry.code && !entry.answer) this.refusals.push(entry.expiresAt)
    }
    this.refusals = this.refusals.filter((at) => at > now - JOIN_REFUSAL_WINDOW_MS)
  }

  /** 名额用完或暂停接收时返回 null。 */
  open(accountPublicKey: string, request: AccountJoinOpen): { id: string; nonce: string } | null {
    this.sync(accountPublicKey)
    const waiting = [...this.entries.values()].filter((entry) => !entry.answer).length
    if (waiting >= JOIN_LIMIT || this.refusals.length >= JOIN_REFUSAL_LIMIT) return null
    const { member, name, publicKey, node, commit } = request
    const id = newJoinToken()
    const nonce = newJoinToken()
    this.entries.set(id, {
      device: { member, name, publicKey, ...(node ? { node } : {}) }, commit, nonce, expiresAt: this.now() + REVEAL_TTL_MS,
    })
    return { id, nonce }
  }

  /** 揭示的随机数必须与先前的承诺相符，且只能揭示一次。 */
  reveal(accountPublicKey: string, fingerprint: string, id: string, nonce: string): boolean {
    this.sync(accountPublicKey)
    const entry = this.entries.get(id)
    if (!entry || entry.code) return false
    if (joinCommit(entry.device, nonce) !== entry.commit) {
      this.entries.delete(id)
      return false
    }
    entry.code = joinCode({ commit: entry.commit, nonce, peerNonce: entry.nonce, accountPublicKey, fingerprint })
    entry.expiresAt = this.now() + ACCOUNT_JOIN_TTL_MS
    return true
  }

  /** 申请方撤回。反复申请再撤回也会弹窗，同样计数。 */
  cancel(id: string): void {
    const entry = this.entries.get(id)
    if (!entry) return
    this.entries.delete(id)
    if (entry.code && !entry.answer) this.refusals.push(this.now())
  }

  answer(accountPublicKey: string, id: string, allow: boolean): boolean {
    this.sync(accountPublicKey)
    const entry = this.entries.get(id)
    if (!entry?.code || entry.answer) return false
    entry.answer = allow ? 'approved' : 'denied'
    if (!allow) this.refusals.push(this.now())
    else this.refusals = []
    return true
  }

  /** 申请方来领取结果。获准的申请只能领取一次，且必须与申请时是同一台设备。 */
  take(accountPublicKey: string, request: AccountEnrollRequest): 'approved' | 'denied' | 'pending' | null {
    this.sync(accountPublicKey)
    const entry = this.entries.get(request.code)
    if (!entry?.code) return null
    const { device } = entry
    if (device.member !== request.kind || device.publicKey !== request.publicKey || device.name !== request.name ||
        device.node?.fingerprint !== request.node?.fingerprint || device.node?.name !== request.node?.name ||
        device.node?.platform !== request.node?.platform) return null
    if (!entry.answer) return 'pending'
    this.entries.delete(request.code)
    return entry.answer
  }

  prompts(accountPublicKey: string): AccountJoinPrompt[] {
    this.sync(accountPublicKey)
    return [...this.entries].flatMap(([id, { device, code, answer, expiresAt }]) => code && !answer ? [{
      id, kind: device.member, name: device.name, code, expiresAt,
      ...(device.node ? { platform: device.node.platform } : {}),
    }] : [])
  }
}
