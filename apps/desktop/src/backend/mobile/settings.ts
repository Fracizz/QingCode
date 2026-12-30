import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { RouterError } from '../router'
import { normalizeMobileWebAddress } from '../../shared/mobileWeb'
import type { SecretCipher } from '../secretStore'
import { loadSecret, readSecretStore, removeSecret, saveSecret } from '../secretStore'
import {
  DEFAULT_PAIRING_PORT,
  formatAddress,
  isValidPairingCode,
  parseAddress,
  parsePort,
} from './link'

export const MOBILE_DIRECTORY_NAME = 'mobile'
export const PAIRING_SECRET_ID = 'mobile.pairing'
const HUB_WEB_SECRET_ID = 'mobile.hubWebPassword'

export type MobileStoredSettings = {
  enabled: boolean
  terminalEnabled?: boolean
  webOrigin?: string
  webHttpEnabled?: boolean
  port: number
  publicAddresses: string[]
}

export type MobileSettingsPatch = {
  enabled?: boolean
  terminalEnabled?: boolean
  webOrigin?: string
  webHttpEnabled?: boolean
  port?: number
  password?: string
  hubWebPassword?: string | null
  publicAddresses?: string[]
}

export type NetworkEntry = {
  address?: string
  family?: string | number
  internal?: boolean
}

export type NetworkInterfacesLike = Readonly<Record<string, readonly NetworkEntry[] | undefined>>

type JsonRecord = Record<string, unknown>

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const DEFAULT_MOBILE_SETTINGS: MobileStoredSettings = {
  enabled: false,
  port: DEFAULT_PAIRING_PORT,
  publicAddresses: [],
}

export function mobileDirectory(userData: string): string {
  return join(userData, MOBILE_DIRECTORY_NAME)
}

export function normalizePublicAddresses(values: readonly unknown[]): string[] | null {
  if (values.length > 32) return null
  const result: string[] = []
  for (const value of values) {
    if (typeof value !== 'string') return null
    const parsed = parseAddress(value.trim())
    if (!parsed || parsed.port === null) return null
    const address = formatAddress(parsed.host, parsed.port)
    if (!result.includes(address)) result.push(address)
  }
  return result
}

export function parseSettings(raw: unknown): MobileStoredSettings {
  const record = isRecord(raw) ? raw : {}
  const addresses = Array.isArray(record.publicAddresses)
    ? normalizePublicAddresses(record.publicAddresses) ?? []
    : []
  const webOrigin = typeof record.webOrigin === 'string' ? normalizeMobileWebAddress(record.webOrigin) : null
  // 旧版选择过独立网页端口的用户，继续在手机网关端口上启用 HTTP。
  const webHttpEnabled = typeof record.webHttpEnabled === 'boolean' ? record.webHttpEnabled : parsePort(record.webHttpPort) !== null
  return {
    enabled: record.enabled === true,
    ...(record.terminalEnabled === true ? { terminalEnabled: true } : {}),
    ...(webOrigin ? { webOrigin } : {}),
    ...(webHttpEnabled ? { webHttpEnabled: true } : {}),
    port: parsePort(record.port) ?? DEFAULT_MOBILE_SETTINGS.port,
    publicAddresses: addresses,
  }
}

function assertHubWebPassword(password: unknown): asserts password is string | null {
  if (password !== null && (typeof password !== 'string' || Array.from(password).length < 6)) {
    throw new RouterError('invalid_params', '网页版密码至少需要 6 个字符')
  }
}

export function validateSettingsPatch(raw: unknown): MobileSettingsPatch {
  if (raw === undefined || raw === null) return {}
  if (!isRecord(raw)) throw new RouterError('invalid_params', '手机连接设置无效')
  const patch: MobileSettingsPatch = {}
  if ('enabled' in raw) {
    if (typeof raw.enabled !== 'boolean') throw new RouterError('invalid_params', '启用开关必须是布尔值')
    patch.enabled = raw.enabled
  }
  if ('terminalEnabled' in raw) {
    if (typeof raw.terminalEnabled !== 'boolean') throw new RouterError('invalid_params', '手机终端开关必须是布尔值')
    patch.terminalEnabled = raw.terminalEnabled
  }
  if ('webOrigin' in raw) {
    const origin = typeof raw.webOrigin === 'string' ? normalizeMobileWebAddress(raw.webOrigin) : null
    if (origin === null) throw new RouterError('invalid_params', '请输入 HTTP 或 HTTPS 网站地址或网页入口，例如 http://qingcode.example.com/web/')
    patch.webOrigin = origin
  }
  if ('webHttpEnabled' in raw) {
    if (typeof raw.webHttpEnabled !== 'boolean') throw new RouterError('invalid_params', '网页 HTTP 开关必须是布尔值')
    patch.webHttpEnabled = raw.webHttpEnabled
  }
  if ('port' in raw) {
    const port = parsePort(raw.port)
    if (port === null) throw new RouterError('invalid_params', '端口必须是 1–65535 的整数')
    patch.port = port
  }
  if ('password' in raw) {
    if (typeof raw.password !== 'string' || !isValidPairingCode(raw.password)) {
      throw new RouterError('invalid_params', '配对密码需为 6–20 位且不含空白字符')
    }
    patch.password = raw.password
  }
  if ('hubWebPassword' in raw) {
    assertHubWebPassword(raw.hubWebPassword)
    patch.hubWebPassword = raw.hubWebPassword
  }
  if ('publicAddresses' in raw) {
    if (!Array.isArray(raw.publicAddresses)) {
      throw new RouterError('invalid_params', '对外地址必须是 host:port 列表')
    }
    const addresses = normalizePublicAddresses(raw.publicAddresses)
    if (addresses === null) {
      throw new RouterError('invalid_params', '对外地址必须是有效的 host:port，最多 32 条')
    }
    patch.publicAddresses = addresses
  }
  return patch
}

/** os.networkInterfaces() 的非内部 IPv4，转换成手机可粘贴的 host:port。 */
export function lanAddressesFromInterfaces(
  interfaces: NetworkInterfacesLike,
  port: number
): string[] {
  const addresses = new Set<string>()
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      const family = entry.family as string | number | undefined
      const isIPv4 = family === 'IPv4' || family === 4 || String(family) === '4'
      if (!isIPv4 || entry.internal || !entry.address) continue
      addresses.add(formatAddress(entry.address, port))
    }
  }
  return [...addresses].sort()
}

export async function readSettings(directory: string): Promise<MobileStoredSettings> {
  try {
    const text = await readFile(join(directory, 'settings.json'), 'utf8')
    return parseSettings(JSON.parse(text) as unknown)
  } catch {
    return { ...DEFAULT_MOBILE_SETTINGS, publicAddresses: [] }
  }
}

const writeListeners = new Set<(directory: string) => void>()

/** 账户节点的手机终端开关跟随电脑，写入后通知订阅者。 */
export function onMobileSettingsWritten(listener: (directory: string) => void): () => void {
  writeListeners.add(listener)
  return () => { writeListeners.delete(listener) }
}

export async function writeSettings(
  directory: string,
  settings: MobileStoredSettings
): Promise<void> {
  const normalized = parseSettings(settings)
  const file = join(directory, 'settings.json')
  const tmp = `${file}.tmp`
  await mkdir(directory, { recursive: true })
  await writeFile(tmp, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await rename(tmp, file)
  for (const listener of writeListeners) listener(directory)
}

export class MobileSettingsStore {
  readonly directory: string

  constructor(
    private readonly userData: string,
    private readonly cipher: SecretCipher
  ) {
    this.directory = mobileDirectory(userData)
  }

  read(): Promise<MobileStoredSettings> {
    return readSettings(this.directory)
  }

  write(settings: MobileStoredSettings): Promise<void> {
    return writeSettings(this.directory, settings)
  }

  async passwordStatus() {
    const store = await readSecretStore(this.userData)
    return {
      hasPassword: Boolean(store[PAIRING_SECRET_ID]),
      hasHubWebPassword: Boolean(store[HUB_WEB_SECRET_ID]),
    }
  }

  async getHubWebPassword(): Promise<string | null> {
    const secret = await loadSecret(HUB_WEB_SECRET_ID, { userData: this.userData, cipher: this.cipher })
    return secret?.password ?? null
  }

  async setHubWebPassword(password: string | null): Promise<void> {
    assertHubWebPassword(password)
    const options = { userData: this.userData, cipher: this.cipher }
    if (password === null) return removeSecret(HUB_WEB_SECRET_ID, options)
    await saveSecret(HUB_WEB_SECRET_ID, { password }, options)
  }

  async getPassword(): Promise<string | null> {
    const secret = await loadSecret(PAIRING_SECRET_ID, {
      userData: this.userData,
      cipher: this.cipher,
    })
    const code = secret?.password
    return code && isValidPairingCode(code) ? code : null
  }

  async setPassword(code: string): Promise<void> {
    if (!isValidPairingCode(code)) {
      throw new RouterError('invalid_params', '配对密码需为 6–20 位且不含空白字符')
    }
    await saveSecret(PAIRING_SECRET_ID, { password: code }, {
      userData: this.userData,
      cipher: this.cipher,
    })
  }
}
