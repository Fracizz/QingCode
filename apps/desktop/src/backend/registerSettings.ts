import { isDeepStrictEqual } from 'node:util'
import { GLOBAL_ACCESS_AGENTS } from '@qn/codex-client'
import type { AppInfo, AppSettings } from '../shared/backendApi'
import { defaultAppMetricsReader, type AppMetricsReader } from './appMetrics'
import { backendConfig } from './config'
import { detectDisplayServer } from './displayServer'
import { RouterError, type BackendRouter } from './router'
import { mergeAppSettings, sanitizeSettingsPatch } from './settings/appSettings'
import { readAppSettings, writeAppSettings } from './settings/settingsStore'

const APP_NAME = 'QingCode Next'

let pendingSave: Promise<unknown> = Promise.resolve()

/** 设置的唯一写入口：每次更新都基于上一次已保存的值，并通知受影响的缓存。 */
export function updateAppSettings(router: BackendRouter, update: (current: AppSettings) => AppSettings): Promise<AppSettings> {
  const saved = pendingSave.then(async () => {
    const current = await readAppSettings(backendConfig.userData)
    const next = update(current)
    await writeAppSettings(backendConfig.userData, next)
    if (GLOBAL_ACCESS_AGENTS.some((agent) => next.general.globalAccessModes[agent] !== current.general.globalAccessModes[agent])) {
      router.emit('settings.access', { globalAccessModes: next.general.globalAccessModes })
    }
    // 沿用手机已订阅的通知，让默认项、预设、运行配置、隐藏模型和终端快捷键栏的缓存及时失效。
    if (!isDeepStrictEqual(next.defaultAgents, current.defaultAgents) || !isDeepStrictEqual(next.agentPresets, current.agentPresets) ||
        !isDeepStrictEqual(next.agents, current.agents) || !isDeepStrictEqual(next.general.hiddenModels, current.general.hiddenModels) ||
        !isDeepStrictEqual(next.terminalShortcuts, current.terminalShortcuts)) {
      router.emit('settings.defaultAgents', {})
    }
    return next
  })
  pendingSave = saved.catch(() => undefined)
  return saved
}

// T23：应用设置（settings.*）与关于页所需的应用信息（app.info）。
export function registerSettingsMethods(router: BackendRouter, readAppMetrics: AppMetricsReader = defaultAppMetricsReader()): void {
  router.register('settings.get', () => readAppSettings(backendConfig.userData))

  router.register('settings.save', async (params) => {
    if (params === undefined || params === null || typeof params !== 'object' || Array.isArray(params)) {
      throw new RouterError('invalid_params', '设置补丁必须是对象')
    }
    const patch = sanitizeSettingsPatch(params)
    return updateAppSettings(router, (current) => mergeAppSettings(current, patch))
  })

  router.register('app.info', (): AppInfo => {
    const info: AppInfo = { name: APP_NAME, version: backendConfig.appVersion }
    // 只在本机是 Linux 且能判断图形会话时附带字段，Wayland 下终端自动模式回退 DOM。
    const displayServer = detectDisplayServer(process.platform, process.env)
    return displayServer ? { ...info, displayServer } : info
  })

  // 本机应用自身的资源占用，只有 main 能调用 app.getAppMetrics()，经 parentPort 取回汇总。
  router.register('app.metrics', () => readAppMetrics())
}
