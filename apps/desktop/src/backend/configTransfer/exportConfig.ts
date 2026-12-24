import { hostname } from 'node:os'
import { LOCAL_TARGET, type AppSettings, type HubStatus, type MobileDevice, type MobileSettings } from '../../shared/backendApi'
import {
  CONFIG_SECTIONS, MAX_CONFIG_FILE_BYTES, MIN_CONFIG_PASSWORD_LENGTH,
  type ConfigExportParams, type ConfigExportResult, type ConfigIssue, type ConfigOverview, type ConfigSection,
} from '../../shared/configTransfer'
import { hostKeyId, readKnownHosts } from '../hostKeys'
import { PAIRING_SECRET_ID, parseSettings } from '../mobile/settings'
import { readProjects } from '../projectStore'
import { readImportedUsageReports } from '../registerUsageReports'
import { RouterError } from '../router'
import { loadSecret, readSecretStore, type SecretCipher } from '../secretStore'
import { readAppSettings } from '../settings/settingsStore'
import { readTargets } from '../targetStore'
import {
  CONFIG_FORMAT, CONFIG_VERSION, countSecrets, encryptSecrets, portableTargets, secretBinding,
  type ConfigFile, type ConfigMobile, type ConfigSecrets,
} from './configFile'
import { describeConfig } from './matchConfig'

export type ConfigTransferDeps = {
  userData: string
  appVersion: string
  cipher: SecretCipher
  /** 经 router 调用 mobile.*，由网关服务串行处理设置变更 */
  invoke: (method: string, params?: unknown) => Promise<unknown>
}

async function collectMobile(invoke: ConfigTransferDeps['invoke']): Promise<ConfigMobile> {
  const settings = await invoke('mobile.getSettings') as MobileSettings
  // 设备与 Hub 仅供查看，读取失败不影响导出。
  const [devices, hub] = await Promise.all([
    (invoke('mobile.devices') as Promise<MobileDevice[]>).catch(() => []),
    (invoke('mobile.hubStatus') as Promise<HubStatus>).catch(() => undefined),
  ])
  return {
    settings: parseSettings(settings),
    ...(settings.fingerprint ? { fingerprint: settings.fingerprint } : {}),
    devices: devices.map(({ name, pairedAt, lastSeenAt }) => ({ name, pairedAt, lastSeenAt })),
    ...(hub?.endpoint ? { hub: { endpoint: hub.endpoint, enabled: hub.enabled } } : {}),
  }
}

/** 只留下所选目标的 Agent 偏好等设置；与目标无关的设置原样保留。 */
function settingsForTargets(settings: AppSettings, has: (targetId: string) => boolean): AppSettings {
  const pick = <T>(record: Record<string, T> | undefined): Record<string, T> =>
    Object.fromEntries(Object.entries(record ?? {}).filter(([targetId]) => has(targetId)))
  return {
    ...settings,
    agents: pick(settings.agents),
    defaultAgents: pick(settings.defaultAgents),
    agentPresets: pick(settings.agentPresets),
    terminalPrewarm: pick(settings.terminalPrewarm),
    terminalHibernate: pick(settings.terminalHibernate),
  }
}

async function collectConfig(
  deps: ConfigTransferDeps,
  { sections, connectionIds, projectIds, preferences = {} }: Omit<ConfigExportParams, 'password'>,
): Promise<{ config: ConfigFile; issues: ConfigIssue[] }> {
  const { userData } = deps
  const has = (section: ConfigSection) => sections.includes(section)
  const issues: ConfigIssue[] = []
  // 只挑选部分连接时，其余连接的地址、设置和报表都不写入文件。
  const picked = has('connections') && connectionIds ? new Set([LOCAL_TARGET.id, ...connectionIds]) : undefined
  const saved = await readTargets(userData)
  // 账户节点的连接、项目、设置和报表都不随配置文件带走。
  const nodes = new Set(saved.flatMap((target) => target.kind === 'direct' && target.node ? [target.id] : []))
  const hasTarget = (id: string) => !nodes.has(id) && (!picked || picked.has(id))
  const targets = saved.filter(({ id }) => hasTarget(id))
  const config: ConfigFile = {
    format: CONFIG_FORMAT,
    version: CONFIG_VERSION,
    exportedAt: Date.now(),
    appVersion: deps.appVersion,
    platform: process.platform,
    computer: hostname(),
  }
  if (has('connections')) {
    const connections = portableTargets(targets)
    const hosts = new Set(connections.flatMap((target) => target.kind === 'ssh' ? [hostKeyId(target.host, target.port)] : []))
    const hostKeys = Object.entries(await readKnownHosts(userData)).filter(([host]) => !picked || hosts.has(host))
    config.connections = { targets: connections, hostKeys: Object.fromEntries(hostKeys) }
  }
  if (has('projects')) {
    const projects = (await readProjects(userData)).filter(({ targetId }) => !nodes.has(targetId))
    config.projects = projectIds ? projects.filter(({ id }) => projectIds.includes(id)) : projects
  }
  if (has('mobile')) config.mobile = await collectMobile(deps.invoke)
  if (has('settings')) config.settings = settingsForTargets(await readAppSettings(userData), hasTarget)
  if (has('preferences')) config.preferences = preferences
  if (has('usage')) {
    const usage: NonNullable<ConfigFile['usage']> = {}
    for (const target of targets) {
      try {
        const reports = await readImportedUsageReports(userData, target.id)
        if (Object.keys(reports).length > 0) usage[target.id] = reports
      } catch {
        issues.push({ kind: 'usage', name: target.name, reason: '无法读取已导入的用量报表' })
      }
    }
    config.usage = usage
  }
  return { config, issues }
}

/** 可随所选内容导出的密码：SSH 密码与口令、直连令牌、手机配对密码。 */
async function secretIds(userData: string, config: ConfigFile): Promise<Array<{ id: string; name: string }>> {
  const store = await readSecretStore(userData)
  return [
    ...(config.connections?.targets ?? []),
    ...(config.mobile ? [{ id: PAIRING_SECRET_ID, name: '手机配对密码' }] : []),
  ].filter(({ id }) => Object.hasOwn(store, id)).map(({ id, name }) => ({ id, name }))
}

/** 导出前查看这台电脑上的配置明细。 */
export async function describeCurrentConfig(deps: ConfigTransferDeps, preferences: Record<string, string>): Promise<ConfigOverview> {
  const { config } = await collectConfig(deps, { sections: [...CONFIG_SECTIONS], preferences })
  const secrets = await secretIds(deps.userData, config)
  const overview = describeConfig(config, { targets: [LOCAL_TARGET], projects: [] }, secrets.length)
  return {
    ...overview,
    connections: overview.connections.map((item) => ({ ...item, hasSecret: secrets.some(({ id }) => id === item.id) })),
  }
}

export async function exportConfig(deps: ConfigTransferDeps, params: ConfigExportParams): Promise<ConfigExportResult> {
  if (params.sections.length === 0) throw new RouterError('invalid_params', '请至少选择一项要导出的内容')
  const { password } = params
  if (password !== undefined && password.length < MIN_CONFIG_PASSWORD_LENGTH) {
    throw new RouterError('invalid_params', '加密口令至少 8 个字符')
  }
  const { config, issues } = await collectConfig(deps, params)
  if (password !== undefined) {
    const secrets: ConfigSecrets = { targets: {} }
    for (const { id, name } of await secretIds(deps.userData, config)) {
      try {
        const secret = await loadSecret(id, { userData: deps.userData, cipher: deps.cipher })
        if (id === PAIRING_SECRET_ID) {
          if (secret?.password) secrets.pairingPassword = secret.password
          continue
        }
        // directToken 属于直连加速授权，与连接里的 direct 字段一同留在原电脑。
        const { directToken: _directToken, ...rest } = secret ?? {}
        if (Object.keys(rest).length > 0) secrets.targets[id] = rest
      } catch {
        issues.push({ kind: 'secret', name, reason: '无法读取已保存的密码' })
      }
    }
    if (countSecrets(secrets) > 0) {
      config.secrets = await encryptSecrets(secrets, password, secretBinding(config.connections))
    }
  }
  const text = `${JSON.stringify(config, null, 2)}\n`
  if (Buffer.byteLength(text) > MAX_CONFIG_FILE_BYTES) {
    throw new RouterError('invalid_params', '配置文件超过 32 MB，请取消选择用量报表后重试')
  }
  return { text, overview: describeConfig(config, { targets: [LOCAL_TARGET], projects: [] }), skipped: issues }
}
