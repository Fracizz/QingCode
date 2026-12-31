import { createHmac } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { isIPv4 } from 'node:net'
import { join } from 'node:path'
import { encodeWebQr } from '@qn/codex-client'
import type { HubDevice, HubPairingInfo, HubStatus } from '../../shared/backendApi'
import { writeFileAtomically } from '../fileMutation'
import type { SecretCipher } from '../secretStore'
import type { MobileCertificate } from './cert'
import { HubClient, HubError, isHubKey, parseHubDevice, parseHubLoginCode, publicHubHost, type HubCredentials } from './hubClient'
import { runHubRelay, type HubRelay } from './hubRelay'
import { buildConnectionInfo, formatAddress, parseAddress } from './link'

type Registration = { device: HubDevice; secret: string }
type HubConfig = { account: HubCredentials; enabled: boolean; registration?: Registration }
type HubGateway = {
  openHubListener(certificate: MobileCertificate, device: HubDevice): Promise<number>
  closeHubListener(): Promise<void>
  issueHubCode(): string
}

const DISABLED = 'disabled\n'
const SECURE_STORAGE = { requireSecureStorage: true }

export function isHubLanAddress(address: string): boolean {
  const target = parseAddress(address)
  if (!target || target.port === null || !isIPv4(target.host)) return false
  const [first, second = 0] = target.host.split('.').map(Number)
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)
}

function parseStoredConfig(plaintext: string): HubConfig {
  const value = JSON.parse(plaintext) as Partial<HubConfig> | null
  if (!value?.account || typeof value.enabled !== 'boolean') throw new Error()
  const { host, port, fingerprint, key } = value.account
  const params = new URLSearchParams({ host, port: String(port), fp: fingerprint, key })
  const account = parseHubLoginCode(`qnhub://login?${params}`)
  const member = value.account.member
  if (typeof member === 'string' && (member === '' || /^[a-z][a-z0-9_-]{0,39}$/.test(member))) account.member = member
  if (!value.registration) return { account, enabled: value.enabled }
  const { secret, device } = value.registration
  if (!isHubKey(secret)) throw new Error()
  return { account, enabled: value.enabled, registration: { device: parseHubDevice(device), secret } }
}

export class HubService {
  private readonly file: string
  private config: HubConfig | null = null
  private certificate: MobileCertificate | null = null
  private controller: AbortController | null = null
  private listening = false
  private portal = false
  private joinKey?: string
  private joinTargets = new Set<string>()
  private connection: HubStatus['connection'] = 'disabled'
  private error: string | undefined
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly directory: string,
    private readonly cipher: SecretCipher,
    private readonly desktopName: string,
    private readonly gateway: HubGateway,
  ) {
    this.file = join(directory, 'hub.secrets')
  }

  start(certificate: MobileCertificate): Promise<void> {
    return this.enqueue(async () => {
      this.certificate = certificate
      try {
        const saved = await readFile(this.file, 'utf8')
        const disabled = saved.startsWith(DISABLED)
        const encrypted = disabled ? saved.slice(DISABLED.length) : saved
        const config = parseStoredConfig(await this.cipher.decrypt(encrypted, SECURE_STORAGE))
        this.config = disabled ? { ...config, enabled: false } : config
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.error = '无法从系统凭据存储读取已保存的 Hub 登录信息。'
        }
      }
      this.resume()
    })
  }

  replaceCertificate(certificate: MobileCertificate): Promise<void> {
    return this.enqueue(async () => {
      await this.stopRelay()
      this.certificate = certificate
      this.resume()
    })
  }

  status(): HubStatus {
    const { account, registration, enabled } = this.config ?? {}
    const device = registration?.device
    return {
      ...(account ? { endpoint: formatAddress(account.host, account.port) } : {}),
      ...(account?.member !== undefined ? { member: account.member } : {}),
      ...(device ? { deviceId: device.id } : {}),
      ...(account && (device || this.portal) ? { hubFingerprint: account.fingerprint } : {}),
      ...(account && this.portal ? { portal: true } : {}),
      ...(device && enabled && this.listening && device.fingerprint === this.certificate?.fingerprint
        ? { address: formatAddress(publicHubHost(device), device.port) }
        : {}),
      enabled: enabled === true,
      connection: this.connection,
      ...(this.error ? { error: this.error } : {}),
    }
  }

  login(code: unknown): Promise<HubStatus> {
    return this.enqueue(async () => {
      if (this.config) throw new HubError('请先退出登录，再连接其他 Hub 账号。')
      const { account, client } = await HubClient.signIn(code)
      this.portal = client.portal
      this.joinKey = client.joinKey
      this.joinTargets = client.joinTargets
      if (client.member !== undefined) account.member = client.member
      await this.save({ account, enabled: false })
      this.error = undefined
      return this.status()
    })
  }

  async devices(): Promise<HubDevice[]> {
    const config = this.config
    if (!config) return []
    const client = new HubClient(config.account)
    const devices = await client.listDevices(config.account.key)
    if (this.config?.account !== config.account) return []
    if (client.member !== undefined) config.account.member = client.member
    this.portal = client.portal
    this.joinKey = client.joinKey
    this.joinTargets = client.joinTargets
    if (this.listening && devices.some((device) => device.id === this.config?.registration?.device.id && device.online)) {
      this.connection = 'online'
      this.error = undefined
    }
    return devices
  }

  /** 账户互联：节点连接 Hub 所需的地址与证书指纹。登录 key 不对外。 */
  accountHub(): { host: string; port: number; fingerprint: string } | undefined {
    if (!this.config) return undefined
    const { host, port, fingerprint } = this.config.account
    return { host, port, fingerprint }
  }

  /** 账户互联：证明本机持有同一个 Hub 登录码，不交出登录 key。没有登录时返回 undefined。 */
  loginProof(message: string, target?: string): string | undefined {
    if (this.config && this.joinKey && target && this.joinTargets.has(target)) {
      return createHmac('sha256', this.joinKey).update(message).digest('base64url')
    }
    return this.config ? createHmac('sha256', this.config.account.key).update(message).digest('base64url') : undefined
  }

  private joinRefreshAt = 0

  async alternateJoinProof(message: string): Promise<string | undefined> {
    const account = this.config?.account
    if (!account) return
    if (!this.joinKey && Date.now() >= this.joinRefreshAt) {
      this.joinRefreshAt = Date.now() + 30_000
      await this.devices().catch(() => undefined)
    }
    if (account !== this.config?.account || !this.joinKey) return
    return createHmac('sha256', this.joinKey).update(message).digest('base64url')
  }

  /** 账户互联：用本机的 Hub 登录为一台机器登记设备，返回只属于该设备的密钥。撤销沿用 revoke。 */
  registerNode(node: { name: string; fingerprint: string }): Promise<Registration> {
    return this.enqueue(async () => {
      const config = this.requireAccount()
      return new HubClient(config.account).registerDevice(config.account.key, node)
    })
  }

  setEnabled(enabled: boolean): Promise<HubStatus> {
    return this.enqueue(async () => {
      if (typeof enabled !== 'boolean') throw new HubError('请选择是否通过 Hub 共享这台电脑。')
      const config = this.requireAccount()
      if (enabled) {
        if (this.connection === 'revoked') {
          await this.save({ account: config.account, enabled: true })
        } else if (!config.enabled) {
          await this.save({ ...config, enabled: true })
        }
        this.resume()
      } else {
        // 等待状态发现撤销后，关闭再启用必须申请新的设备凭据。
        const keepRegistration = this.connection === 'revoked' ? {} : { registration: config.registration }
        const next = { account: config.account, enabled: false, ...keepRegistration }
        this.connection = 'disabled'
        this.error = undefined
        await this.stopRelay()
        this.config = next
        await this.save(next)
      }
      return this.status()
    })
  }

  revoke(id: string): Promise<HubStatus> {
    return this.enqueue(async () => {
      if (typeof id !== 'string' || !id.trim() || id.length > 128) throw new HubError('请选择有效的 Hub 设备。')
      const config = this.requireAccount()
      await new HubClient(config.account).revokeDevice(config.account.key, id)
      if (config.registration?.device.id === id) {
        await this.stopRelay()
        this.connection = 'disabled'
        this.error = undefined
        await this.save({ account: config.account, enabled: false })
      }
      return this.status()
    })
  }

  logout(): Promise<HubStatus> {
    return this.enqueue(async () => {
      const config = this.config
      this.connection = 'disabled'
      this.error = undefined
      await this.stopRelay()
      if (config) this.config = { ...config, enabled: false }
      try {
        await rm(this.file, { force: true })
      } catch {
        throw new HubError('无法移除已保存的 Hub 登录信息。')
      }
      this.config = null
      this.portal = false
      this.joinKey = undefined
      this.joinTargets.clear()
      if (config?.registration) {
        const { account, registration } = config
        await new HubClient(account).revokeDevice(account.key, registration.device.id, AbortSignal.timeout(2_000)).catch((error: unknown) => {
          if (!(error instanceof HubError) || error.status !== 404) {
            this.error = '已退出 Hub。本机注册未撤销，请用其他客户端清理。'
          }
        })
      }
      return this.status()
    })
  }

  pairingInfo(lan?: string): Promise<HubPairingInfo> {
    return this.enqueue(async () => {
      const device = this.config?.registration?.device
      if (!device || !this.status().address || this.connection === 'offline') {
        throw new HubError('请等待这台电脑连接到 Hub。')
      }
      const code = this.gateway.issueHubCode()
      const info = { host: device.host, port: device.port, fp: device.fingerprint, name: this.desktopName, code }
      let output = buildConnectionInfo(info, lan)
      let rows = encodeWebQr(output.link)
      // 局域网提示超出二维码容量时，保留公网连接和同一枚一次性配对码。
      if (!rows && lan) {
        output = buildConnectionInfo(info)
        rows = encodeWebQr(output.link)
      }
      // 链接保留设备路由标识，展示给用户的地址使用可拨号的 IP。
      return { ...output, text: output.text.replace(formatAddress(device.host, device.port), formatAddress(publicHubHost(device), device.port)), rows: rows ?? [] }
    })
  }

  dispose(): Promise<void> {
    return this.enqueue(() => this.stopRelay())
  }

  private requireAccount(): HubConfig {
    if (!this.config) throw new HubError('请先登录 QingCode Hub。')
    return this.config
  }

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(action, action)
    this.queue = pending.then(() => undefined, () => undefined)
    return pending
  }

  private async save(config: HubConfig): Promise<void> {
    if (!this.directory) throw new HubError('系统存储不可用。')
    try {
      const encrypted = await this.cipher.encrypt(JSON.stringify(config), SECURE_STORAGE)
      await writeFileAtomically(this.file, encrypted)
      this.config = config
    } catch {
      // 密钥环临时不可用也要让关闭共享在重启后生效。前缀只能关闭，不能授权开启。
      if (!config.enabled && this.config?.account === config.account) {
        try {
          const previous = await readFile(this.file, 'utf8')
          if (!previous.startsWith(DISABLED)) await writeFileAtomically(this.file, DISABLED + previous)
          this.config = config
          return
        } catch {
          // 目录也无法写入时向用户报告，当前进程中的转发已经停止。
        }
      }
      throw new HubError('无法在安全的系统凭据存储中保存 Hub 登录信息。')
    }
  }

  private resume(): void {
    if (this.controller || !this.config?.enabled || !this.certificate) return
    const controller = new AbortController()
    this.controller = controller
    this.connection = 'connecting'
    this.error = undefined
    void this.runRelay(controller)
  }

  private async stopRelay(): Promise<void> {
    this.controller?.abort()
    this.controller = null
    this.listening = false
    await this.gateway.closeHubListener()
  }

  private async prepareRelay(controller: AbortController): Promise<HubRelay | undefined> {
    if (this.controller !== controller || !this.certificate) return
    const config = this.requireAccount()
    const certificate = this.certificate
    const client = new HubClient(config.account)
    let registration = config.registration
    if (registration?.device.fingerprint !== certificate.fingerprint) {
      if (registration) {
        await client.revokeDevice(config.account.key, registration.device.id).catch((error: unknown) => {
          if (!(error instanceof HubError) || error.status !== 404) throw error
        })
      }
      registration = await client.registerDevice(config.account.key, { name: this.desktopName, fingerprint: certificate.fingerprint })
      try {
        await this.save({ ...config, registration })
      } catch (error) {
        await client.revokeDevice(config.account.key, registration.device.id).catch(() => undefined)
        throw error
      }
    }
    const port = await this.gateway.openHubListener(certificate, registration.device)
    this.listening = true
    return { client, secret: registration.secret, port }
  }

  private runRelay(controller: AbortController): Promise<void> {
    return runHubRelay(controller.signal, {
      prepare: () => this.enqueue(() => this.prepareRelay(controller)),
      online: () => {
        this.connection = 'online'
        this.error = undefined
      },
      offline: (error) => {
        this.connection = 'offline'
        this.error = error instanceof HubError ? error.message : '无法启动 Hub 中继。'
      },
      denied: () => this.enqueue(async () => {
        if (this.controller !== controller) return
        this.connection = 'revoked'
        this.error = 'Hub 拒绝了访问请求。请检查 Hub 账号，再重新启用共享。'
        await this.stopRelay()
        // 服务端撤销后清除本机的设备授权，避免随后轮换证书时重新注册。
        if (this.config) {
          const next = { account: this.config.account, enabled: false }
          this.config = next
          await this.save(next)
        }
      }),
    })
  }
}
