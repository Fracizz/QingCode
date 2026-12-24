import { createCipheriv, createDecipheriv, randomBytes, scrypt, type ScryptOptions } from 'node:crypto'
import { parseImportedUsageReports, type ImportedUsageReports } from '@qn/codex-client'
import type { AppSettings, DirectTarget, Project, SshTarget } from '../../shared/backendApi'
import { CONFIG_SECTIONS, type ConfigMobileInfo, type ConfigSection } from '../../shared/configTransfer'
import { normalizeKnownHosts, type KnownHosts } from '../hostKeys'
import { parseSettings, type MobileStoredSettings } from '../mobile/settings'
import { isValidPairingCode } from '../mobile/link'
import { normalizeProjects } from '../projectStore'
import { RouterError } from '../router'
import { parseStoredSecret, type StoredSecret } from '../secretStore'
import { sanitizeAppSettings } from '../settings/appSettings'
import { normalizeTargets } from '../targetStore'

// 配置文件的格式、校验与密码加密，不含磁盘 IO。文件内容一律视为不可信输入，逐项走现有白名单重建。

export const CONFIG_FORMAT = 'qingcode-next-config'
export const CONFIG_VERSION = 1

export type ConfigTarget = SshTarget | DirectTarget

export type ConfigMobile = {
  settings: MobileStoredSettings
  fingerprint?: string
  devices: ConfigMobileInfo['devices']
  hub?: ConfigMobileInfo['hub']
}

export type ConfigSecrets = {
  targets: Record<string, StoredSecret>
  pairingPassword?: string
}

/** 密文与参数均为 base64；scrypt 成本由版本固定，不接受文件指定，避免被构造的参数耗尽内存。 */
export type EncryptedSecrets = { count: number; salt: string; iv: string; tag: string; data: string }

export type ConfigFile = {
  format: typeof CONFIG_FORMAT
  version: typeof CONFIG_VERSION
  exportedAt: number
  appVersion: string
  platform: string
  computer: string
  connections?: { targets: ConfigTarget[]; hostKeys: KnownHosts }
  projects?: Project[]
  mobile?: ConfigMobile
  settings?: AppSettings
  preferences?: Record<string, string>
  usage?: Record<string, ImportedUsageReports>
  secrets?: EncryptedSecrets
}

type JsonRecord = Record<string, unknown>

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown, limit = 256): string => typeof value === 'string' ? value.slice(0, limit) : ''
const time = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0

/**
 * 直连加速的授权按客户端签发，复制到另一台电脑后任一端关闭都会影响对方，因此不随配置迁移。
 * 启用状态和自动连接沿用原值。
 */
export function portableTargets(raw: unknown): ConfigTarget[] {
  return normalizeTargets(raw).flatMap((target): ConfigTarget[] => {
    if (target.kind === 'local' || !target.name.trim() || !target.host.trim() ||
      !Number.isInteger(target.port) || target.port < 1 || target.port > 65535) return []
    // 账户互联自动添加的节点由账户名单决定，换一台电脑导入后没有对应的登录身份。
    if (target.kind === 'direct') return target.node ? [] : [target]
    if (!target.username.trim()) return []
    const { direct: _direct, ...rest } = target
    return [rest]
  })
}

function parseMobile(raw: unknown): ConfigMobile | undefined {
  if (!isRecord(raw) || !isRecord(raw.settings)) return undefined
  const devices = (Array.isArray(raw.devices) ? raw.devices : []).filter(isRecord).slice(0, 200)
    .map((device) => ({ name: text(device.name), pairedAt: time(device.pairedAt), lastSeenAt: time(device.lastSeenAt) }))
  const fingerprint = text(raw.fingerprint)
  const endpoint = isRecord(raw.hub) ? text(raw.hub.endpoint) : ''
  return {
    settings: parseSettings(raw.settings),
    devices,
    ...(fingerprint ? { fingerprint } : {}),
    ...(endpoint && isRecord(raw.hub) ? { hub: { endpoint, enabled: raw.hub.enabled === true } } : {}),
  }
}

function parseStrings(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined
  return Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
}

function parseUsage(raw: unknown): ConfigFile['usage'] {
  if (!isRecord(raw)) return undefined
  return Object.fromEntries(Object.entries(raw)
    .map(([id, reports]) => [id, parseImportedUsageReports(reports)] as const)
    .filter(([, reports]) => Object.keys(reports).length > 0))
}

function parseEncrypted(raw: unknown): EncryptedSecrets | undefined {
  if (!isRecord(raw)) return undefined
  const { count, salt, iv, tag, data } = raw
  if (typeof salt !== 'string' || typeof iv !== 'string' || typeof tag !== 'string' || typeof data !== 'string') return undefined
  return { count: typeof count === 'number' && Number.isInteger(count) && count > 0 ? count : 0, salt, iv, tag, data }
}

export type ParsedConfig = {
  config: ConfigFile
  /** 加密时绑定的连接原文，解密时据此发现地址被改动 */
  binding: string
}

/** 密码与连接地址绑定：改动文件里的主机地址后无法解密，避免把密码发给被替换的主机。 */
export function secretBinding(connections: unknown): string {
  return JSON.stringify(connections ?? null)
}

export function parseConfigFile(source: string): ParsedConfig {
  let raw: unknown
  try {
    raw = JSON.parse(source.replace(/^\uFEFF/, ''))
  } catch {
    // 统一由下面的格式错误提示，避免把文件内容带进错误消息。
  }
  if (!isRecord(raw) || raw.format !== CONFIG_FORMAT) {
    throw new RouterError('invalid_params', '这不是 QingCode Next 配置文件')
  }
  if (raw.version !== CONFIG_VERSION) {
    throw new RouterError('invalid_params', '配置文件来自其他版本，请升级 QingCode Next 后重试')
  }
  const connections = isRecord(raw.connections) ? raw.connections : undefined
  const projects = Array.isArray(raw.projects) ? normalizeProjects(raw.projects) : undefined
  const mobile = parseMobile(raw.mobile)
  const preferences = parseStrings(raw.preferences)
  const usage = parseUsage(raw.usage)
  const secrets = parseEncrypted(raw.secrets)
  return {
    binding: secretBinding(raw.connections),
    config: {
      format: CONFIG_FORMAT,
      version: CONFIG_VERSION,
      exportedAt: time(raw.exportedAt),
      appVersion: text(raw.appVersion, 64),
      platform: text(raw.platform, 64),
      computer: text(raw.computer),
      ...(connections ? {
        connections: {
          targets: portableTargets(connections.targets),
          hostKeys: Object.fromEntries(Object.entries(normalizeKnownHosts(connections.hostKeys))
            .filter(([, fingerprint]) => /^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint))),
        },
      } : {}),
      ...(projects ? { projects } : {}),
      ...(mobile ? { mobile } : {}),
      ...(isRecord(raw.settings) ? { settings: sanitizeAppSettings(raw.settings) } : {}),
      ...(preferences ? { preferences } : {}),
      ...(usage ? { usage } : {}),
      ...(secrets ? { secrets } : {}),
    },
  }
}

export function configSections(config: ConfigFile): ConfigSection[] {
  return CONFIG_SECTIONS.filter((section) => config[section] !== undefined)
}

const SCRYPT: ScryptOptions = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // 同一口令在不同输入法下可能产生不同的 Unicode 组合形式。
    scrypt(password.normalize('NFKC'), salt, 32, SCRYPT, (error, key) => error ? reject(error) : resolve(key))
  })
}

export function countSecrets(secrets: ConfigSecrets): number {
  return Object.keys(secrets.targets).length + (secrets.pairingPassword ? 1 : 0)
}

export async function encryptSecrets(secrets: ConfigSecrets, password: string, binding: string): Promise<EncryptedSecrets> {
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', await deriveKey(password, salt), iv)
  cipher.setAAD(Buffer.from(binding))
  const data = Buffer.concat([cipher.update(JSON.stringify(secrets), 'utf8'), cipher.final()])
  return {
    count: countSecrets(secrets),
    salt: salt.toString('base64'), iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64'),
  }
}

export async function decryptSecrets(encrypted: EncryptedSecrets, password: string, binding: string): Promise<ConfigSecrets> {
  let raw: unknown
  try {
    const key = await deriveKey(password, Buffer.from(encrypted.salt, 'base64'))
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(encrypted.iv, 'base64'), { authTagLength: 16 })
    decipher.setAAD(Buffer.from(binding))
    decipher.setAuthTag(Buffer.from(encrypted.tag, 'base64'))
    raw = JSON.parse(Buffer.concat([decipher.update(Buffer.from(encrypted.data, 'base64')), decipher.final()]).toString('utf8'))
  } catch {
    throw new RouterError('config_password', '加密口令不正确，或文件中的连接已被修改')
  }
  const record = isRecord(raw) ? raw : {}
  const targets: Record<string, StoredSecret> = {}
  for (const [id, value] of Object.entries(isRecord(record.targets) ? record.targets : {})) {
    const secret = parseStoredSecret(value)
    if (secret) targets[id] = secret
  }
  const { pairingPassword } = record
  return {
    targets,
    ...(typeof pairingPassword === 'string' && isValidPairingCode(pairingPassword) ? { pairingPassword } : {}),
  }
}
