// 申请加入账户：手机登录 Hub 后向在线的电脑申请，两边核对同一组数字后才加入。
import {
  t, ACCOUNT_JOIN_TTL_MS, accountJoinCode, accountJoinCodeMessage, accountJoinCommitMessage, accountJoinProofMessage,
  ownHubDevices, parseAccountJoinOpened, type AccountJoinDevice, type AccountJoinRequest,
} from '@qn/codex-client'
import { accountRequest, adoptAccount, loadAccount, type Endpoint, type Enrolled } from './account'
import { useAccount } from './accountState'
import { callDevice } from './client'
import { NativeRequestError } from './native'
import { errorCode, friendlyError } from './state'

const POLL_MS = 2_000

type HubDevice = { host: string; port: number; fingerprint: string; online: boolean; user?: string }
type Peer = { endpoint: Endpoint; id: string; name: string; code: string; accountPublicKey: string }
type Application = { device: AccountJoinDevice; peers: Peer[]; expiresAt: number }
export type JoinTicket = { peers: { name: string; code: string }[]; expiresAt: number }

let application: Application | undefined

const joined = () => {
  const { accountId, removed } = useAccount.getState()
  return accountId !== null && !removed
}
const cancelled = () => new NativeRequestError(t('已取消加入申请'), 'cancelled')

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function randomToken(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))).replace(/\+/g, '-').replace(/\//g, '_')
}

const send = (endpoint: Endpoint, body: AccountJoinRequest) => accountRequest<unknown>(endpoint, '/account/request', body)

async function apply(device: AccountJoinDevice, { host, port, fingerprint }: HubDevice): Promise<Peer> {
  const endpoint = { host, port, fp: fingerprint }
  const nonce = randomToken()
  const commit = await sha256(accountJoinCommitMessage(device, nonce))
  // 登录 key 留在原生层，页面只拿到这一次申请的证明。
  const { proof } = await callDevice<{ proof: string }>('hub.proof', { data: accountJoinProofMessage(fingerprint, commit) })
  const opened = parseAccountJoinOpened(await send(endpoint, { kind: 'open', ...device, commit, proof }))
  if (!opened) throw new NativeRequestError(t('电脑返回的账户信息不完整，请重试。'), 'invalid')
  await send(endpoint, { kind: 'reveal', id: opened.id, nonce })
  const { id, name, accountPublicKey } = opened
  const code = accountJoinCode(await sha256(accountJoinCodeMessage({
    commit, nonce, peerNonce: opened.nonce, accountPublicKey, fingerprint,
  })))
  return { endpoint, id, name, code, accountPublicKey }
}

function failure(errors: readonly unknown[]): Error {
  const find = (...codes: string[]) => errors.find((err) => codes.includes(errorCode(err)))
  if (find('not_found', 'gateway', 'invalid_code')) {
    return new NativeRequestError(t('电脑版本过旧，请更新电脑上的 QingCode 和 Server 后重试，或在电脑上点「添加手机」扫码。'), 'unsupported')
  }
  const refused = find('unavailable') ?? find('denied')
  return new NativeRequestError(refused ? friendlyError(refused, t('加入失败，请重试。'))
    : t('没有找到可以批准的电脑。请打开电脑上的 QingCode，并登录同一个 Hub。'), 'unavailable')
}

/** Hub 给出的地址和指纹可能被替换，靠用户核对数字发现。 */
export async function requestJoin(): Promise<JoinTicket> {
  await cancelJoin()
  await loadAccount()
  if (joined()) throw new NativeRequestError(t('这台手机已加入账户，请先退出再加入其他账户。'), 'conflict')
  const { devices } = await callDevice<{ devices: HubDevice[] }>('hub.devices', {})
  const { publicKey, deviceName } = await callDevice<{ publicKey: string; deviceName?: string }>('account.identity', {}, 60_000)
  const device: AccountJoinDevice = { member: 'phone', name: deviceName || t('手机'), publicKey }
  const results = await Promise.allSettled(ownHubDevices(devices).filter((item) => item.online).slice(0, 64).map((item) => apply(device, item)))
  const peers = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : [])
  if (!peers.length) throw failure(results.flatMap((result) => result.status === 'rejected' ? [result.reason as unknown] : []))
  application = { device, peers, expiresAt: Date.now() + ACCOUNT_JOIN_TTL_MS }
  return { peers: peers.map(({ name, code }) => ({ name, code })), expiresAt: application.expiresAt }
}

/** 用户确认两边数字一致后调用，等任意一台电脑允许。 */
export async function confirmJoin(): Promise<void> {
  const current = application
  if (!current) throw new NativeRequestError(t('加入申请已失效，请重新申请'), 'invalid')
  const { device } = current
  let reason = t('加入申请已过期，请重新申请')
  while (current.peers.length && Date.now() < current.expiresAt) {
    for (const peer of [...current.peers]) {
      // 等待期间可能已扫码加入。
      if (joined()) return cancelJoin()
      try {
        const result = await accountRequest<Enrolled>(peer.endpoint, '/account/enroll', {
          code: peer.id, kind: device.member, name: device.name, publicKey: device.publicKey,
        })
        if (application !== current) throw cancelled()
        // 用户核对的数字只对应这个账户。
        if (result.accountPublicKey !== peer.accountPublicKey) {
          throw new NativeRequestError(t('电脑返回的账户信息不完整，请重试。'), 'invalid')
        }
        current.peers = current.peers.filter((item) => item !== peer)
        await cancelJoin()
        return await adoptAccount(result, device.publicKey)
      } catch (err) {
        if (application !== current) throw errorCode(err) ? err : cancelled()
        const code = errorCode(err)
        // 断线和电脑暂时没有回应时继续等。
        if (['pending', 'unavailable', 'network', 'timeout'].includes(code)) continue
        reason = code === 'denied' ? t('电脑拒绝了加入申请')
          : code === 'invalid_code' ? t('加入申请已失效，请重新申请') : friendlyError(err, t('加入失败，请重试。'))
        current.peers = current.peers.filter((item) => item !== peer)
      }
    }
    if (current.peers.length) await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    if (application !== current) throw cancelled()
  }
  await cancelJoin()
  throw new NativeRequestError(reason, 'denied')
}

/** 撤回还没处理的申请，电脑上的提示随之消失。 */
export async function cancelJoin(): Promise<void> {
  const current = application
  application = undefined
  await Promise.allSettled((current?.peers ?? []).map((peer) => send(peer.endpoint, { kind: 'cancel', id: peer.id })))
}
