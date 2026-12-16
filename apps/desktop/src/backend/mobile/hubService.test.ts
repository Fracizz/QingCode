import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HubDevice } from '../../shared/backendApi'
import type { SecretCipher } from '../secretStore'
import { HubClient, HubError } from './hubClient'
import { HubService, isHubLanAddress } from './hubService'

const accountKey = 'a'.repeat(43)
const deviceSecret = 'b'.repeat(43)
const certificate = { cert: 'fixture certificate', key: 'fixture key', fingerprint: 'c'.repeat(64) }
const login = `qnhub://login?host=127.0.0.1&port=16000&fp=${'d'.repeat(64)}&key=${accountKey}`
const id = '1'.repeat(32)
const pairingCode = 'z'.repeat(20)

let directory: string
let clients: HubService[]

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'qingcode-hub-settings-'))
  clients = []
})

afterEach(async () => {
  await Promise.all(clients.map((client) => client.dispose()))
  vi.restoreAllMocks()
  await rm(directory, { recursive: true, force: true })
})

function setup(name = 'Desk') {
  const device: HubDevice = {
    id, name, host: '127.0.0.1', port: 18000, fingerprint: certificate.fingerprint,
    online: false, lastSeenAt: 0, bytes: 0,
  }
  const openHubListener = vi.fn(async () => 11111)
  const closeHubListener = vi.fn(async () => undefined)
  const issueHubCode = vi.fn(() => pairingCode)
  const encode = (value: string) => Buffer.from(value).toString('base64')
  const cipher: SecretCipher = {
    encrypt: vi.fn(async (value: string) => encode(value)),
    decrypt: vi.fn(async (value: string) => Buffer.from(value, 'base64').toString('utf8')),
  }
  vi.spyOn(HubClient.prototype, 'listDevices').mockResolvedValue([device])
  vi.spyOn(HubClient.prototype, 'revokeDevice').mockResolvedValue(undefined)
  const register = vi.spyOn(HubClient.prototype, 'registerDevice').mockResolvedValue({ device, secret: deviceSecret })
  const wait = vi.spyOn(HubClient.prototype, 'waitForStream').mockImplementation((_secret, signal) => new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(null), { once: true })
  }))
  const create = () => {
    const client = new HubService(directory, cipher, name, { openHubListener, closeHubListener, issueHubCode })
    clients.push(client)
    return client
  }
  return { create, device, openHubListener, closeHubListener, issueHubCode, cipher, register, wait }
}

it('keeps secrets in the system cipher, allows pairing while the first poll is pending, and restores the sharing preference', async () => {
  const { create, device, openHubListener, closeHubListener, issueHubCode, cipher, register, wait } = setup()
  const first = create()
  await first.start(certificate)
  expect(await first.login(login)).toEqual({ enabled: false, connection: 'disabled', endpoint: '127.0.0.1:16000' })
  expect(openHubListener).not.toHaveBeenCalled()

  await first.setEnabled(true)
  await vi.waitFor(() => expect(wait).toHaveBeenCalledWith(deviceSecret, expect.any(AbortSignal)))
  expect(openHubListener).toHaveBeenCalledWith(certificate, device)
  expect(first.status()).toMatchObject({ enabled: true, connection: 'connecting', address: '127.0.0.1:18000' })
  const pair = await first.pairingInfo('10.0.0.4:38500')
  expect(pair.link).toContain('lan=10.0.0.4%3A38500')
  expect(pair.link).toContain(`code=${pairingCode}`)
  expect(pair.rows.length).toBeGreaterThan(0)
  expect(pair.text).toContain(pair.link)
  expect(issueHubCode).toHaveBeenCalledOnce()
  expect(cipher.encrypt).toHaveBeenLastCalledWith(expect.stringContaining(deviceSecret), { requireSecureStorage: true })
  const saved = await readFile(join(directory, 'hub.secrets'), 'utf8')
  expect(saved).not.toContain(accountKey)
  expect(saved).not.toContain(deviceSecret)

  await first.dispose()
  expect(wait.mock.calls.at(-1)?.[1].aborted).toBe(true)
  const next = create()
  await next.start(certificate)
  await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(2))
  expect(next.status()).toMatchObject({ enabled: true, address: '127.0.0.1:18000' })
  expect(register).toHaveBeenCalledOnce()
  await next.setEnabled(false)
  expect(await next.devices()).toEqual([device])
  expect(wait.mock.calls.at(-1)?.[1].aborted).toBe(true)
  expect(closeHubListener).toHaveBeenCalled()
  await next.dispose()

  const disabled = create()
  await disabled.start(certificate)
  expect(disabled.status()).toMatchObject({ enabled: false, connection: 'disabled' })
  expect(disabled.status()).not.toHaveProperty('address')
  expect(openHubListener).toHaveBeenCalledTimes(2)
})

it('stops on revoked credentials and registers again only after the user enables sharing', async () => {
  const { create, register, wait } = setup()
  wait.mockRejectedValueOnce(new HubError('Hub 拒绝了访问请求。', 401))
  const client = create()
  await client.start(certificate)
  await client.login(login)
  await client.setEnabled(true)
  await vi.waitFor(() => expect(client.status().connection).toBe('revoked'))
  expect(client.status()).not.toHaveProperty('address')
  expect(register).toHaveBeenCalledOnce()
  await client.setEnabled(false)
  await client.setEnabled(true)
  await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(2))
  expect(register).toHaveBeenCalledTimes(2)
  await client.revoke(id)
  expect(client.status()).toEqual({ enabled: false, connection: 'disabled', endpoint: '127.0.0.1:16000' })
})

it('omits the LAN hint when it exceeds QR capacity and keeps the one-time pairing code', async () => {
  const { create, wait, issueHubCode } = setup('机'.repeat(54))
  const client = create()
  await client.start(certificate)
  await client.login(login)
  await client.setEnabled(true)
  await vi.waitFor(() => expect(wait).toHaveBeenCalled())
  const pair = await client.pairingInfo('192.168.200.123:38500')
  expect(pair.link).not.toContain('&lan=')
  expect(pair.link).toContain(`code=${pairingCode}`)
  expect(pair.rows.length).toBeGreaterThan(0)
  expect(issueHubCode).toHaveBeenCalledOnce()
})

it('removes local credentials and stops sharing even when logout cannot revoke the Hub entry', async () => {
  const { create, wait } = setup()
  const client = create()
  await client.start(certificate)
  await client.login(login)
  await client.setEnabled(true)
  await vi.waitFor(() => expect(wait).toHaveBeenCalled())
  vi.mocked(HubClient.prototype.revokeDevice).mockRejectedValueOnce(new HubError('无法连接到 Hub。'))
  expect(await client.logout()).toEqual({ enabled: false, connection: 'disabled', error: '已退出 Hub。本机注册未撤销，请用其他客户端清理。' })
  expect(wait.mock.calls.at(-1)?.[1].aborted).toBe(true)
  await expect(readFile(join(directory, 'hub.secrets'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('allows only RFC1918 IPv4 addresses as LAN hints', () => {
  expect(['10.5.3.2:80', '172.16.0.2:80', '172.31.3.2:80', '192.168.0.1:80'].every(isHubLanAddress)).toBe(true)
  expect(['127.0.0.1:80', '169.254.1.2:80', '172.15.0.2:80', '172.32.0.2:80', '100.64.1.2:80', '[fc00::1]:80', '10.20.0.2']
    .some(isHubLanAddress)).toBe(false)
})

it('keeps sharing off after a restart when the keyring was locked during shutdown', async () => {
  const { create, wait, cipher } = setup()
  const client = create()
  await client.start(certificate)
  await client.login(login)
  await client.setEnabled(true)
  await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce())
  vi.mocked(cipher.encrypt).mockRejectedValueOnce(new Error('locked'))
  await client.setEnabled(false)
  await client.dispose()
  const restored = create()
  await restored.start(certificate)
  expect(restored.status()).toMatchObject({ enabled: false, connection: 'disabled', deviceId: id })
  expect(wait).toHaveBeenCalledOnce()
  await restored.setEnabled(true)
  await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(2))
})
