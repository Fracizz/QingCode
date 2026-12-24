import { CONFIG_SECTIONS, MAX_CONFIG_FILE_BYTES, type ConfigSection } from '../shared/configTransfer'
import { backendConfig } from './config'
import { parseConfigFile } from './configTransfer/configFile'
import { describeCurrentConfig, exportConfig, type ConfigTransferDeps } from './configTransfer/exportConfig'
import { importConfig } from './configTransfer/importConfig'
import { describeConfig } from './configTransfer/matchConfig'
import { readProjects } from './projectStore'
import { syncTargetExtraDirs } from './registerData'
import { updateAppSettings } from './registerSettings'
import { RouterError, type BackendRouter } from './router'
import { defaultSecretCipher, type SecretCipher } from './secretStore'
import { readTargets } from './targetStore'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const sectionsOf = (value: unknown): ConfigSection[] =>
  Array.isArray(value) ? CONFIG_SECTIONS.filter((section) => value.includes(section)) : []

const idsOf = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : undefined

function textOf(value: unknown): string {
  if (typeof value !== 'string' || value === '') throw new RouterError('invalid_params', '请选择配置文件')
  if (Buffer.byteLength(value) > MAX_CONFIG_FILE_BYTES) throw new RouterError('invalid_params', '配置文件不能超过 32 MB')
  return value
}

const preferencesOf = (value: unknown): Record<string, string> => Object.fromEntries(
  Object.entries(isRecord(value) ? value : {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))

const passwordOf = (value: unknown): { password?: string } => typeof value === 'string' ? { password: value } : {}

// 「设置 → 导入与导出」。只面向桌面渲染进程，手机网关不转发 config.*。
export function registerConfigTransferMethods(router: BackendRouter, cipher: SecretCipher = defaultSecretCipher()): void {
  const deps = (): ConfigTransferDeps => ({
    userData: backendConfig.userData,
    appVersion: backendConfig.appVersion,
    cipher,
    invoke: (method, params) => router.invoke(method, params),
  })

  router.register('config.describe', async (params) => {
    if (params?.text === undefined) return describeCurrentConfig(deps(), preferencesOf(params?.preferences))
    const { config } = parseConfigFile(textOf(params.text))
    const { userData } = backendConfig
    const [targets, projects] = await Promise.all([readTargets(userData), readProjects(userData)])
    return describeConfig(config, { targets, projects })
  })

  router.register('config.export', (params) => exportConfig(deps(), {
    sections: sectionsOf(params?.sections),
    connectionIds: idsOf(params?.connectionIds),
    projectIds: idsOf(params?.projectIds),
    preferences: preferencesOf(params?.preferences),
    ...passwordOf(params?.password),
  }))

  router.register('config.import', (params) => importConfig({
    ...deps(),
    updateSettings: (update) => updateAppSettings(router, update),
    onProjectsChanged: (projects, targetIds) => {
      for (const targetId of targetIds) {
        router.emit('projects.changed', { targetId })
        void syncTargetExtraDirs(router, targetId, projects)
      }
    },
  }, {
    text: textOf(params?.text),
    sections: sectionsOf(params?.sections),
    conflict: params?.conflict === 'replace' ? 'replace' : 'skip',
    keepTrust: params?.keepTrust === true,
    ...passwordOf(params?.password),
  }))
}
