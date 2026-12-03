import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { get } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SecretCipher } from '../secretStore'
import type { RouterGateway } from './gateway'
import { parsePairingLink } from './link'
import { DeviceStore, deviceFilePath } from './pairing'
import { MobileService } from './service'
import { mobileDirectory } from './settings'

const cipher: SecretCipher = {
  encrypt: async (text) => Buffer.from(text, 'utf8').toString('base64'),
  decrypt: async (encoded) => Buffer.from(encoded, 'base64').toString('utf8'),
}

const router: RouterGateway = {
  invoke: async () => null,
  onEmit: () => () => undefined,
}

const tempDirs: string[] = []
let activeService: MobileService | null = null

afterEach(async () => {
  await activeService?.dispose().catch(() => undefined)
  activeService = null
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qn-mobile-service-'))
  tempDirs.push(dir)
  return dir
}

async function reservePort() {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('未能保留测试端口')
  return { port: address.port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

function createService(userData: string, webRoot?: string): MobileService {
  activeService = new MobileService({
    userData,
    router,
    cipher,
    bindHost: '127.0.0.1',
    desktopName: 'TestDesktop',
    version: '0.0.1',
    webRoot,
  })
  return activeService
}

describe('MobileService', () => {
  it('生成设置视图、保存加密密码并生成可解析的连接信息', async () => {
    const userData = await tempDir()
    const service = createService(userData)
    await service.start()

    const initial = await service.getSettings()
    expect(initial.enabled).toBe(false)
    expect(initial.hasPassword).toBe(false)
    expect(initial.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(initial.running).toBe(false)
    expect(Array.isArray(initial.lanAddresses)).toBe(true)

    const saved = await service.saveSettings({
      password: 'Pair.Code!',
      publicAddresses: ['frp.example.com:7001', '[::1]:7002'],
    })
    expect(saved.hasPassword).toBe(true)
    expect(saved.publicAddresses).toEqual(['frp.example.com:7001', '[::1]:7002'])
    const settingsRaw = await readFile(join(mobileDirectory(userData), 'settings.json'), 'utf8')
    const secretsRaw = await readFile(join(userData, 'secrets.json'), 'utf8')
    expect(settingsRaw).not.toContain('Pair.Code!')
    expect(secretsRaw).not.toContain('Pair.Code!')

    const info = await service.connectionInfo({ address: 'frp.example.com:7001' })
    expect(info.text).toContain('电脑：TestDesktop')
    expect(info.text).toContain('地址：frp.example.com:7001')
    expect(parsePairingLink(info.link)).toEqual({
      host: 'frp.example.com',
      port: 7001,
      fp: initial.fingerprint,
      name: 'TestDesktop',
      code: 'Pair.Code!',
    })
    await expect(service.connectionInfo({ address: 'bad.example.com:7001' })).rejects.toThrow()
  })

  it('重新生成证书会更换指纹并撤销全部设备', async () => {
    const userData = await tempDir()
    const service = createService(userData)
    await service.start()
    const before = await service.getSettings()

    const external = new DeviceStore(deviceFilePath(mobileDirectory(userData)))
    await external.add({ name: '手机', ip: '127.0.0.1' })
    expect(await service.devices()).toHaveLength(1)

    const result = await service.regenerateCert()
    expect(result.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(result.fingerprint).not.toBe(before.fingerprint)
    expect((await service.getSettings()).fingerprint).toBe(result.fingerprint)
    expect(await new DeviceStore(deviceFilePath(mobileDirectory(userData))).list()).toEqual([])
  })

  it('按 id 撤销设备', async () => {
    const userData = await tempDir()
    const service = createService(userData)
    await service.start()
    const external = new DeviceStore(deviceFilePath(mobileDirectory(userData)))
    const { device } = await external.add({ name: '手机 A', ip: '127.0.0.1' })
    await external.add({ name: '手机 B', ip: '127.0.0.1' })

    await service.revokeDevice({ id: device.id })
    const remaining = await service.devices()
    expect(remaining).toHaveLength(1)
    expect(remaining[0]?.name).toBe('手机 B')
    expect(() => service.revokeDevice({ id: '' })).toThrow()
  })

  it('旧网页配置迁移至 App 端口，并公布已保存的 FRP 网页地址', async () => {
    const userData = await tempDir()
    const service = createService(userData)
    const web = await reservePort()
    try {
      const android = await reservePort()
      await android.close()
      await service.saveSettings({ password: 'Pair.Code!' })
      const settingsFile = join(mobileDirectory(userData), 'settings.json')
      await writeFile(settingsFile, JSON.stringify({ enabled: true, port: android.port, webHttpPort: web.port,
        publicAddresses: ['frp.example.com:7001'] }))
      await service.start()
      const initial = await service.getSettings()
      expect(initial).toMatchObject({ running: true, port: android.port, webHttpEnabled: true })
      expect(initial.webHttpAddresses).toContain('http://frp.example.com:7001/web/')
      expect((await fetch(`http://127.0.0.1:${android.port}/web/session`)).status).toBe(401)
      const disabled = await service.saveSettings({ webHttpEnabled: false })
      expect(disabled.running).toBe(true)
      expect(disabled.webHttpEnabled).toBe(false)
      expect(disabled).not.toHaveProperty('webHttpAddresses')
      expect(await readFile(settingsFile, 'utf8')).not.toContain('webHttpPort')
    } finally {
      await web.close()
    }
  })

  it('保存完整外部链接后在同一端口提供网页', async () => {
    const userData = await tempDir()
    const webRoot = await tempDir()
    await writeFile(join(webRoot, 'index.html'), '<h1>QingCode</h1>')
    const service = createService(userData, webRoot)
    const listener = await reservePort()
    await listener.close()
    await service.saveSettings({ enabled: true, port: listener.port, password: 'Pair.Code!', webHttpEnabled: true })

    const host = 'qingcode.example.test:38500'
    const request = (path: string) => new Promise<{ status?: number; location?: string; body: string }>((resolve, reject) => {
      get({ hostname: '127.0.0.1', port: listener.port, path, headers: { Host: host } }, (response) => {
        response.setEncoding('utf8')
        let body = ''
        response.on('data', (chunk: string) => { body += chunk })
        response.on('end', () => resolve({ status: response.statusCode, location: response.headers.location, body }))
        response.on('error', reject)
      }).on('error', reject)
    })
    expect((await request('/web')).status).toBe(404)
    const saved = await service.saveSettings({ webOrigin: `http://${host}/web` })
    expect(saved).toMatchObject({ running: true, port: listener.port, webOrigin: `http://${host}` })
    expect(await request('/web')).toMatchObject({ status: 308, location: '/web/' })
    expect(await request('/web/')).toMatchObject({ status: 200, body: '<h1>QingCode</h1>' })
    expect((await request('/web/session')).status).toBe(401)
  })
})
