// 配对记录与账户的联动：解除配对先生效，再把手机移出账户。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MobileDevice } from '../shared/backendApi'
import type { AccountPairings } from './account/core'
import { HubService } from './mobile/hubService'
import { DeviceStore, deviceFilePath } from './mobile/pairing'
import { mobileDirectory } from './mobile/settings'
import { registerMobileMethods } from './registerMobile'
import { BackendRouter } from './router'

const config = vi.hoisted(() => ({ userData: '', appVersion: '0.0.1', mobileWebRoot: '', workbenchRoot: '' }))
vi.mock('./config', () => ({ backendConfig: config }))
vi.mock('./secretStore', async (original) => ({
  ...await original<typeof import('./secretStore')>(),
  defaultSecretCipher: () => ({
    encrypt: async (text: string) => Buffer.from(text).toString('base64'),
    decrypt: async (value: string) => Buffer.from(value, 'base64').toString(),
  }),
}))

let router: BackendRouter
let pairings: AccountPairings
let ids: string[]
const pairingsRevoked = vi.fn<(ids: string[]) => Promise<void>>()
const devices = async () =>
  (await router.invoke('mobile.devices', undefined) as MobileDevice[]).map((device) => device.id)

beforeEach(async () => {
  config.userData = await mkdtemp(join(tmpdir(), 'qn-register-mobile-'))
  const store = new DeviceStore(deviceFilePath(mobileDirectory(config.userData)))
  ids = [(await store.add({ name: 'a', ip: '' })).device.id, (await store.add({ name: 'b', ip: '' })).device.id]
  router = new BackendRouter()
  pairings = registerMobileMethods(router, { enrollPhone: async () => null, pairingsRevoked }).pairings
  await router.invoke('mobile.hubStatus', undefined)
  // 账户服务会在处理期间回头查询和解除配对，两边的队列不能互相等待。
  pairingsRevoked.mockReset().mockImplementation(async (revoked) => {
    for (const id of revoked) {
      expect(await pairings.pairedAt(id)).toBeNull()
      await pairings.revoke(id)
    }
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(config.userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('配对与账户联动', () => {
  it('撤销配对后把这条配对交给账户；账户出错时配对仍已解除', async () => {
    const [first, second] = ids as [string, string]
    await expect(pairings.pairedAt(first)).resolves.toEqual(expect.any(Number))
    await router.invoke('mobile.revokeDevice', { id: first })
    expect(pairingsRevoked).toHaveBeenCalledWith([first])

    pairingsRevoked.mockRejectedValueOnce(new Error('账户不可用'))
    await expect(router.invoke('mobile.revokeDevice', { id: second })).rejects.toThrow('配对已解除')
    expect(await devices()).toEqual([])
  })

  it('账户移除手机时直接解除配对，不反过来再通知账户', async () => {
    await pairings.revoke(ids[0]!)
    expect(await devices()).toEqual([ids[1]])
    expect(pairingsRevoked).not.toHaveBeenCalled()
  })

  it('重新生成证书等于解除全部配对', async () => {
    await router.invoke('mobile.regenerateCert', undefined)
    expect([...pairingsRevoked.mock.calls[0]![0]].sort()).toEqual([...ids].sort())

    pairingsRevoked.mockRejectedValueOnce(new Error('账户不可用'))
    await new DeviceStore(deviceFilePath(mobileDirectory(config.userData))).add({ name: 'c', ip: '' })
    await expect(router.invoke('mobile.regenerateCert', undefined)).rejects.toThrow('配对已解除')
    expect(await devices()).toEqual([])
  })

  it('证书重新生成到一半失败时，已经解除的配对照样移出账户', async () => {
    vi.spyOn(HubService.prototype, 'replaceCertificate').mockRejectedValueOnce(new Error('中继停止失败'))
    await expect(router.invoke('mobile.regenerateCert', undefined)).rejects.toThrow('中继停止失败')
    expect(await devices()).toEqual([])
    expect([...pairingsRevoked.mock.calls[0]![0]].sort()).toEqual([...ids].sort())
  })
})
