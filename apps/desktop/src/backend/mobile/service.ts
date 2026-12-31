import { hostname, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { redactToken } from '../remoteCommands'
import { RouterError } from '../router'
import { defaultSecretCipher, type SecretCipher } from '../secretStore'
import type {
  HubPairingInfo,
  MobileConnectionInfo,
  MobileDevice,
  MobileRegenerateResult,
  MobileSettings,
  MobileSettingsInput,
} from '../../shared/backendApi'
import { loadOrCreateCertificate, type MobileCertificate } from './cert'
import { MobileGateway, type MobileGatewayOptions, type RouterGateway } from './gateway'
import { HubService, isHubLanAddress } from './hubService'
import { buildConnectionInfo, formatAddress, parseAddress } from './link'
import { DeviceStore, deviceFilePath } from './pairing'
import {
  DEFAULT_MOBILE_SETTINGS,
  MobileSettingsStore,
  lanAddressesFromInterfaces,
  validateSettingsPatch,
  type MobileStoredSettings,
} from './settings'

export type MobileServiceOptions = {
  userData: string
  router: RouterGateway
  cipher?: SecretCipher
  desktopName?: string
  version?: string
  now?: () => number
  lockMs?: number
  heartbeatMs?: number
  bindHost?: string
  webRoot?: string
  workbench?: MobileGatewayOptions['workbench']
  accountEnroll?: MobileGatewayOptions['accountEnroll']
}

function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return redactToken(message).slice(0, 300) || '手机网关不可用'
}

function describeStartError(err: unknown, port: number): string {
  const code = err && typeof err === 'object' && 'code' in err
    ? (err as { code?: unknown }).code
    : undefined
  if (code === 'EADDRINUSE') return `端口 ${port} 已被占用`
  return describeError(err)
}

/** 统一串行化设置、证书、设备与监听器的变更，避免并发启停互相覆盖。 */
export class MobileService {
  private readonly userData: string
  private readonly ready: boolean
  private readonly desktopName: string
  private readonly settings: MobileSettingsStore
  private readonly deviceStore: DeviceStore
  private readonly gateway: MobileGateway
  readonly hub: HubService
  private certificate: MobileCertificate | null = null
  private stateError: string | undefined
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly options: MobileServiceOptions) {
    this.userData = options.userData
    this.ready = options.userData.trim() !== ''
    this.desktopName = options.desktopName?.trim() || hostname().trim() || 'QingCode'
    const cipher = options.cipher ?? defaultSecretCipher()
    this.settings = new MobileSettingsStore(options.userData, cipher)
    this.deviceStore = new DeviceStore(deviceFilePath(this.settings.directory), options.now)
    this.gateway = new MobileGateway({
      router: options.router,
      devices: this.deviceStore,
      getPairingCode: () => this.settings.getPassword(),
      hubLoginProof: (message) => this.hub.loginProof(message),
      getHubWebPassword: () => this.settings.getHubWebPassword(),
      desktopName: this.desktopName,
      version: options.version ?? '0.0.1',
      hubWebDirectory: this.settings.directory,
      webPushDirectory: this.settings.directory,
      operationDirectory: join(this.settings.directory, 'operations'),
      ...(options.now ? { now: options.now } : {}),
      ...(options.lockMs !== undefined ? { lockMs: options.lockMs } : {}),
      ...(options.heartbeatMs !== undefined ? { heartbeatMs: options.heartbeatMs } : {}),
      ...(options.bindHost ? { bindHost: options.bindHost } : {}),
      ...(options.webRoot ? { webRoot: options.webRoot } : {}),
      ...(options.workbench ? { workbench: options.workbench } : {}),
      ...(options.accountEnroll ? { accountEnroll: options.accountEnroll } : {}),
    })
    this.hub = new HubService(this.ready ? this.settings.directory : '', cipher, this.desktopName, this.gateway)
  }

  hubWeb() {
    return this.gateway.hubWebStatus
  }

  async start(): Promise<void> {
    try {
      await this.enqueue(async () => {
        await this.applySafely()
        if (this.ready) await this.hub.start(await this.certificateNow())
      })
    } catch (err) {
      this.stateError = describeError(err)
    }
  }

  getSettings(): Promise<MobileSettings> {
    return this.enqueue(() => this.snapshot())
  }

  getHubPairingInfo(): Promise<HubPairingInfo> {
    return this.enqueue(() => {
      const port = this.gateway.boundPort
      const lan = port ? lanAddressesFromInterfaces(networkInterfaces(), port).find(isHubLanAddress) : undefined
      return this.hub.pairingInfo(lan)
    })
  }

  saveSettings(params: MobileSettingsInput): Promise<MobileSettings> {
    const patch = validateSettingsPatch(params)
    return this.enqueue(async () => {
      this.assertReady()
      if (patch.hubWebPassword !== undefined) {
        await this.settings.setHubWebPassword(patch.hubWebPassword)
        if (Object.keys(patch).length === 1) return this.snapshot()
      }
      const current = await this.settings.read()
      const webOrigin = patch.webOrigin ?? current.webOrigin
      const next: MobileStoredSettings = {
        enabled: patch.enabled ?? current.enabled,
        terminalEnabled: patch.terminalEnabled ?? current.terminalEnabled ?? false,
        ...(webOrigin ? { webOrigin } : {}),
        webHttpEnabled: patch.webHttpEnabled ?? current.webHttpEnabled ?? false,
        port: patch.port ?? current.port,
        publicAddresses: patch.publicAddresses ?? current.publicAddresses,
      }
      if (patch.password !== undefined) await this.settings.setPassword(patch.password)
      await this.settings.write(next)
      await this.applySafely()
      return this.snapshot()
    })
  }

  connectionInfo(params: { address: string }): Promise<MobileConnectionInfo> {
    const address = typeof params?.address === 'string' ? params.address.trim() : ''
    if (!address) throw new RouterError('invalid_params', '请选择连接地址')
    return this.enqueue(async () => {
      this.assertReady()
      const parsed = parseAddress(address)
      if (!parsed || parsed.port === null) {
        throw new RouterError('invalid_params', '连接地址必须是有效的 host:port')
      }
      const canonical = formatAddress(parsed.host, parsed.port)
      const settings = await this.settings.read()
      const allowed = new Set(
        [
          ...settings.publicAddresses,
          ...lanAddressesFromInterfaces(networkInterfaces(), settings.port),
        ].map((value) => value.toLowerCase())
      )
      if (!allowed.has(canonical.toLowerCase())) {
        throw new RouterError('invalid_params', '请选择局域网地址或已添加的对外地址')
      }
      let code: string | null
      try {
        code = await this.settings.getPassword()
      } catch {
        throw new RouterError('unavailable', '无法读取配对密码，请在电脑上重新设置')
      }
      if (!code) throw new RouterError('pairing_unavailable', '请先设置配对密码')
      const certificate = await this.certificateNow()
      return buildConnectionInfo({
        host: parsed.host,
        port: parsed.port,
        fp: certificate.fingerprint,
        name: this.desktopName,
        code,
      })
    })
  }

  devices(): Promise<MobileDevice[]> {
    return this.enqueue(async () => {
      this.assertReady()
      const devices = await this.deviceStore.list()
      return devices.map((device) => ({ ...device, online: this.gateway.isDeviceOnline(device.id) }))
    })
  }

  revokeDevice(params: { id: string }): Promise<void> {
    const id = typeof params?.id === 'string' ? params.id.trim() : ''
    if (!id) throw new RouterError('invalid_params', '设备 id 无效')
    return this.enqueue(async () => {
      this.assertReady()
      await this.deviceStore.revoke(id)
      this.gateway.disconnectDevice(id)
    })
  }

  setDeviceWorkbench(params: { id: string; enabled: boolean }): Promise<void> {
    const id = typeof params?.id === 'string' ? params.id.trim() : ''
    if (!id || typeof params.enabled !== 'boolean') throw new RouterError('invalid_params', '设备 id 无效')
    return this.enqueue(async () => {
      this.assertReady()
      if (!await this.deviceStore.setWorkbench(id, params.enabled)) throw new RouterError('not_found', '设备已撤销')
      if (!params.enabled) this.gateway.closeDeviceWorkbench(id)
    })
  }

  regenerateCert(): Promise<MobileRegenerateResult> {
    return this.enqueue(async () => {
      this.assertReady()
      await this.deviceStore.revokeAll()
      this.gateway.disconnectAllDevices()
      const certificate = await this.regenerateCertificate()
      await this.hub.replaceCertificate(certificate)
      await this.applySafely()
      return { fingerprint: certificate.fingerprint }
    })
  }

  dispose(): Promise<void> {
    return this.enqueue(async () => {
      await this.hub.dispose()
      await this.gateway.stop()
    })
  }

  private assertReady(): void {
    if (!this.ready) throw new RouterError('unavailable', 'userData 路径未配置')
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.queue.catch(() => undefined).then(fn)
    this.queue = task.then(() => undefined, () => undefined)
    return task
  }

  private async certificateNow(): Promise<MobileCertificate> {
    this.assertReady()
    if (!this.certificate) {
      this.certificate = await loadOrCreateCertificate(this.settings.directory, {
        commonName: this.desktopName,
      })
    }
    return this.certificate
  }

  private async regenerateCertificate(): Promise<MobileCertificate> {
    this.assertReady()
    const certificate = await loadOrCreateCertificate(this.settings.directory, {
      replace: true,
      commonName: this.desktopName,
    })
    this.certificate = certificate
    return certificate
  }

  private async snapshot(): Promise<MobileSettings> {
    let settings: MobileStoredSettings = {
      ...DEFAULT_MOBILE_SETTINGS,
      publicAddresses: [],
    }
    let passwords = { hasPassword: false, hasHubWebPassword: false }
    if (this.ready) {
      settings = await this.settings.read()
      passwords = await this.settings.passwordStatus()
      if (!this.certificate) {
        try {
          this.certificate = await this.certificateNow()
        } catch (err) {
          this.stateError ??= describeError(err)
        }
      }
    }
    const lanAddresses = lanAddressesFromInterfaces(networkInterfaces(), settings.port)
    const webHttpEnabled = settings.webHttpEnabled === true
    return {
      enabled: settings.enabled,
      terminalEnabled: settings.terminalEnabled === true,
      ...(settings.webOrigin ? { webOrigin: settings.webOrigin } : {}),
      webHttpEnabled,
      ...(webHttpEnabled && this.gateway.running ? {
        webHttpAddresses: [...new Set([...lanAddresses, ...settings.publicAddresses])].map((address) => `http://${address}/web/`),
      } : {}),
      port: settings.port,
      ...passwords,
      publicAddresses: [...settings.publicAddresses],
      lanAddresses,
      fingerprint: this.certificate?.fingerprint ?? '',
      running: this.gateway.running,
      ...(this.stateError ? { error: this.stateError } : {}),
    }
  }

  private async applySafely(): Promise<void> {
    try {
      await this.applyNow()
    } catch (err) {
      this.stateError = describeError(err)
      await this.gateway.stop().catch(() => undefined)
    }
  }

  private async applyNow(): Promise<void> {
    const settings = await this.settings.read()
    this.gateway.setTerminalEnabled(settings.terminalEnabled === true)
    this.gateway.setWebOrigin(settings.enabled ? settings.webOrigin ?? '' : '')
    this.gateway.configureWebHttp(settings.enabled && settings.webHttpEnabled === true, settings.publicAddresses)
    const certificate = await this.certificateNow()
    if (!settings.enabled) {
      await this.gateway.stop()
      this.stateError = undefined
      return
    }
    let code: string | null
    try {
      code = await this.settings.getPassword()
    } catch {
      code = null
      this.stateError = '无法读取配对密码，请在电脑上重新设置'
      await this.gateway.stop()
      return
    }
    if (!code) {
      this.stateError = '请先设置配对密码'
      await this.gateway.stop()
      return
    }
    try {
      await this.gateway.start(settings.port, certificate)
      this.stateError = undefined
    } catch (err) {
      await this.gateway.stop().catch(() => undefined)
      this.stateError = describeStartError(err, settings.port)
    }
  }
}
