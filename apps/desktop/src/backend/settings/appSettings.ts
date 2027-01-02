import { DEFAULT_CODEX_QUOTA_REFRESH_MINUTES, isCodexQuotaRefreshMinutes, laterPresetsField, mergeHiddenModels, readGlobalAccessModes, sanitizeAgentPresets, sanitizeGlobalAccessModesPatch, sanitizeHiddenModels, sanitizeHiddenModelsPatch, sanitizeLaterPresets } from '@qn/codex-client'
import { AGENT_CAPABILITIES, DEFAULT_AGENT_CONVERSATION_MODES, isAgentConversationMode, isAgentInstallSource } from '@qn/protocol'
import type {
  AgentPrefs,
  AppSettings,
  AppSettingsPatch,
  SettingsAgentKind,
  SettingsDensity,
  SettingsTheme,
  TerminalGpuAcceleration,
} from '../../shared/backendApi'
import { DEFAULT_FONT_SIZES, FONT_SIZES_VERSION, resolveFontSizes, sanitizeFontSizes } from '../../shared/fontSizes'
import { DEFAULT_FONT_FAMILIES, sanitizeFontFamilies } from '../../shared/fontFamilies'
import { DEFAULT_GLASS_TRANSPARENCY, DEFAULT_RESOURCE_REFRESH_SECONDS, DEFAULT_SESSION_PREVIEW_COUNT, isAutoArchiveDays, isGlassTransparency, isResourceRefreshSeconds, isSessionPreviewCount, isSettingsMaterial, isSettingsSendKey } from '../../shared/backendApi'
import { readDefaultAgents, sanitizeDefaultAgentsPatch } from '../../shared/defaultAgents'
import { readTerminalHibernate, sanitizeTerminalHibernatePatch, terminalHibernateField } from '../../shared/terminalHibernate'
import { readTerminalPrewarm, terminalPrewarmField } from '../../shared/terminalPrewarm'
import { sanitizeTerminalShortcutBar, terminalShortcutsField } from '../../shared/terminalShortcuts'

// 设置的纯逻辑：默认值、白名单校验、深合并。IO 在 settingsStore.ts，两边共用同一份形状。
// 只保存路径字符串，不读取 CODEX_HOME / CLAUDE_CONFIG_DIR 的内容（合规 §3.2）。

export const SETTINGS_AGENTS: readonly SettingsAgentKind[] = ['codex', 'claude', 'pi']

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_TARGET_ID_LENGTH = 256
const MAX_PATH_LENGTH = 1024

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export { isSettingsSendKey }

export function isSettingsDensity(value: unknown): value is SettingsDensity {
  return value === 'comfortable' || value === 'compact'
}

export function isSettingsTheme(value: unknown): value is SettingsTheme {
  return value === 'dark' || value === 'gray' || value === 'light'
}

/** 终端 GPU 加速档位；补丁必须接受 auto，才能让用户从开或关改回自动。 */
export function isTerminalGpuAcceleration(value: unknown): value is TerminalGpuAcceleration {
  return value === 'auto' || value === 'on' || value === 'off'
}

export function isSettingsAgent(value: unknown): value is SettingsAgentKind {
  return value === 'codex' || value === 'claude' || value === 'pi'
}

export function defaultAppSettings(): AppSettings {
  return {
    general: {
      sendKey: 'enter',
      restoreLastTargetOnStartup: false,
      chatNotifications: false,
      autoArchiveDays: 0,
      sessionPreviewCount: DEFAULT_SESSION_PREVIEW_COUNT,
      codexQuotaRefreshMinutes: DEFAULT_CODEX_QUOTA_REFRESH_MINUTES,
      showTurnDelivery: true,
      showViewedImages: true,
      inlineHtml: true,
      showLater: false,
      showResourceMetrics: true,
      resourceRefreshSeconds: DEFAULT_RESOURCE_REFRESH_SECONDS,
      keepAwake: true,
      globalAccessModes: { codex: 'default', claude: 'default' },
      density: 'comfortable',
      theme: 'dark',
      material: 'standard',
      glassTransparency: DEFAULT_GLASS_TRANSPARENCY,
      ...DEFAULT_FONT_SIZES,
      ...DEFAULT_FONT_FAMILIES,
      fontSizesVersion: FONT_SIZES_VERSION,
    },
    agents: {},
    defaultAgents: Object.create(null),
  }
}

function trimPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length > MAX_PATH_LENGTH || trimmed.includes('\0')) return undefined
  return trimmed
}

function validTargetId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_TARGET_ID_LENGTH &&
    !value.includes('\0') &&
    !FORBIDDEN_KEYS.has(value)
  )
}

function emptyAgentMap(): AppSettings['agents'] {
  // 目标 id 来自线协议，用无原型对象避免 __proto__ 之类键污染全局。
  return Object.create(null) as AppSettings['agents']
}

/** 重建单个 agent 偏好：非法值丢弃，pi 不接受 configDir。 */
export function sanitizeAgentPrefs(agent: SettingsAgentKind, raw: unknown): AgentPrefs {
  const record = isRecord(raw) ? raw : {}
  const prefs: AgentPrefs = {
    enabled: typeof record.enabled === 'boolean' ? record.enabled : true,
  }
  if (agent === 'codex' && record.promptSuggestions === true) prefs.promptSuggestions = true
  // 默认开启，只保存用户关闭的选择。
  if (agent === 'codex' && record.backgroundTasks === false) prefs.backgroundTasks = false
  // 缺省取该 Agent 的默认入口，只保存与默认不同的值。
  if (isAgentConversationMode(record.conversationMode) && AGENT_CAPABILITIES[agent].terminalMode
    && record.conversationMode !== DEFAULT_AGENT_CONVERSATION_MODES[agent]) prefs.conversationMode = record.conversationMode
  if (AGENT_CAPABILITIES[agent].terminalChat && (record.terminalView === 'chat' || record.terminalView === 'terminal')) prefs.terminalView = record.terminalView
  if (AGENT_CAPABILITIES[agent].sdkChat && record.terminalView === 'sdk') prefs.terminalView = 'sdk'
  if (typeof record.path === 'string') {
    const path = trimPath(record.path)
    if (path) prefs.path = path
  }
  if (agent !== 'pi' && typeof record.configDir === 'string') {
    const configDir = trimPath(record.configDir)
    if (configDir) prefs.configDir = configDir
  }
  return prefs
}

/** 把任意 JSON（含损坏/旧版本文件）收敛成完整的 AppSettings，未知字段一律丢弃。 */
export function sanitizeAppSettings(raw: unknown): AppSettings {
  const root = isRecord(raw) ? raw : {}
  const general = isRecord(root.general) ? root.general : {}
  const defaults = defaultAppSettings()
  const agents = emptyAgentMap()
  const rawAgents = isRecord(root.agents) ? root.agents : {}
  for (const [targetId, value] of Object.entries(rawAgents)) {
    if (!validTargetId(targetId) || !isRecord(value)) continue
    const prefs: Partial<Record<SettingsAgentKind, AgentPrefs>> = Object.create(null)
    for (const agent of SETTINGS_AGENTS) {
      const item = value[agent]
      if (isRecord(item)) prefs[agent] = sanitizeAgentPrefs(agent, item)
    }
    agents[targetId] = prefs
  }
  return {
    general: {
      sendKey: isSettingsSendKey(general.sendKey) ? general.sendKey : defaults.general.sendKey,
      // 旧字段默认即为 true，无法区分默认值与主动开启。
      restoreLastTargetOnStartup: general.restoreLastTargetOnStartup === true,
      chatNotifications: general.chatNotifications === true,
      autoArchiveDays: isAutoArchiveDays(general.autoArchiveDays) ? general.autoArchiveDays : defaults.general.autoArchiveDays,
      sessionPreviewCount: isSessionPreviewCount(general.sessionPreviewCount) ? general.sessionPreviewCount : defaults.general.sessionPreviewCount,
      codexQuotaRefreshMinutes: isCodexQuotaRefreshMinutes(general.codexQuotaRefreshMinutes) ? general.codexQuotaRefreshMinutes : defaults.general.codexQuotaRefreshMinutes,
      showTurnDelivery: general.showTurnDelivery !== false,
      showViewedImages: general.showViewedImages !== false,
      inlineHtml: general.inlineHtml !== false,
      showLater: general.showLater === true,
      ...laterPresetsField(general.laterPresets),
      showResourceMetrics: general.showResourceMetrics !== false,
      resourceRefreshSeconds: isResourceRefreshSeconds(general.resourceRefreshSeconds) ? general.resourceRefreshSeconds : defaults.general.resourceRefreshSeconds,
      keepAwake: general.keepAwake !== false,
      density: isSettingsDensity(general.density) ? general.density : defaults.general.density,
      theme: isSettingsTheme(general.theme) ? general.theme : defaults.general.theme,
      material: isSettingsMaterial(general.material) ? general.material : defaults.general.material,
      glassTransparency: isGlassTransparency(general.glassTransparency) ? general.glassTransparency : defaults.general.glassTransparency,
      globalAccessModes: readGlobalAccessModes(general.globalAccessModes, general.globalAccessMode) ?? defaults.general.globalAccessModes,
      ...resolveFontSizes(general),
      ...DEFAULT_FONT_FAMILIES,
      ...sanitizeFontFamilies(general),
      ...hiddenModelsField(sanitizeHiddenModels(general.hiddenModels)),
      // 官方源是默认值，不写入，保持旧设置文件形状。
      ...(general.agentInstallSource === 'china' ? { agentInstallSource: 'china' as const } : {}),
      // 自动是默认值，不写入，保持旧设置文件形状。
      ...terminalGpuField(general.terminalGpuAcceleration),
    },
    agents,
    defaultAgents: readDefaultAgents(root.defaultAgents, general.defaultAgent),
    ...agentPresetField(sanitizeAgentPresets(root.agentPresets)),
    ...terminalPrewarmField(readTerminalPrewarm(root.terminalPrewarm)),
    ...terminalHibernateField(readTerminalHibernate(root.terminalHibernate)),
    ...terminalShortcutsField(sanitizeTerminalShortcutBar(root.terminalShortcuts)),
  }
}

function agentPresetField(value: AppSettings['agentPresets']): Pick<AppSettings, 'agentPresets'> {
  return value ? { agentPresets: value } : {}
}

// 自动是默认值，不写字段，保持旧设置文件形状；非法值也丢弃。
function terminalGpuField(value: unknown): Pick<AppSettings['general'], 'terminalGpuAcceleration'> {
  return value === 'on' || value === 'off' ? { terminalGpuAcceleration: value } : {}
}

// 没有隐藏项时不写字段，保持旧设置文件形状。
function hiddenModelsField(value: AppSettings['general']['hiddenModels']): Pick<AppSettings['general'], 'hiddenModels'> {
  return value ? { hiddenModels: value } : {}
}

/** 校验并裁剪 settings.save 的补丁；空字符串表示清空该路径。 */
export function sanitizeSettingsPatch(raw: unknown): AppSettingsPatch {
  const root = isRecord(raw) ? raw : {}
  const patch: AppSettingsPatch = {}
  const general = isRecord(root.general) ? root.general : {}
  const nextGeneral: NonNullable<AppSettingsPatch['general']> = {
    ...sanitizeFontSizes(general),
    ...sanitizeFontFamilies(general),
  }
  if (isSettingsSendKey(general.sendKey)) nextGeneral.sendKey = general.sendKey
  if (typeof general.restoreLastTargetOnStartup === 'boolean') nextGeneral.restoreLastTargetOnStartup = general.restoreLastTargetOnStartup
  if (typeof general.chatNotifications === 'boolean') nextGeneral.chatNotifications = general.chatNotifications
  if (isAutoArchiveDays(general.autoArchiveDays)) nextGeneral.autoArchiveDays = general.autoArchiveDays
  if (isSessionPreviewCount(general.sessionPreviewCount)) nextGeneral.sessionPreviewCount = general.sessionPreviewCount
  if (isCodexQuotaRefreshMinutes(general.codexQuotaRefreshMinutes)) nextGeneral.codexQuotaRefreshMinutes = general.codexQuotaRefreshMinutes
  if (typeof general.showTurnDelivery === 'boolean') nextGeneral.showTurnDelivery = general.showTurnDelivery
  if (typeof general.showViewedImages === 'boolean') nextGeneral.showViewedImages = general.showViewedImages
  if (typeof general.inlineHtml === 'boolean') nextGeneral.inlineHtml = general.inlineHtml
  if (typeof general.showLater === 'boolean') nextGeneral.showLater = general.showLater
  // 整份替换。补丁要能写入默认列表来恢复默认，合并后由 sanitizeAppSettings 省略。
  const laterPresets = sanitizeLaterPresets(general.laterPresets)
  if (laterPresets) nextGeneral.laterPresets = laterPresets
  if (typeof general.showResourceMetrics === 'boolean') nextGeneral.showResourceMetrics = general.showResourceMetrics
  if (isResourceRefreshSeconds(general.resourceRefreshSeconds)) nextGeneral.resourceRefreshSeconds = general.resourceRefreshSeconds
  if (typeof general.keepAwake === 'boolean') nextGeneral.keepAwake = general.keepAwake
  const globalAccessModes = sanitizeGlobalAccessModesPatch(general.globalAccessModes)
  if (globalAccessModes) nextGeneral.globalAccessModes = globalAccessModes
  if (isSettingsDensity(general.density)) nextGeneral.density = general.density
  if (isSettingsTheme(general.theme)) nextGeneral.theme = general.theme
  if (isSettingsMaterial(general.material)) nextGeneral.material = general.material
  if (isGlassTransparency(general.glassTransparency)) nextGeneral.glassTransparency = general.glassTransparency
  // 补丁里出现的 Agent 整份替换，空数组表示清空。
  const hiddenModels = sanitizeHiddenModelsPatch(general.hiddenModels)
  if (hiddenModels) nextGeneral.hiddenModels = hiddenModels
  if (isAgentInstallSource(general.agentInstallSource)) nextGeneral.agentInstallSource = general.agentInstallSource
  // 补丁要能写入 auto，用户才能从开/关改回自动；合并后由 sanitizeAppSettings 省略。
  if (isTerminalGpuAcceleration(general.terminalGpuAcceleration)) nextGeneral.terminalGpuAcceleration = general.terminalGpuAcceleration
  if (Object.keys(nextGeneral).length > 0) patch.general = nextGeneral

  const rawAgents = isRecord(root.agents) ? root.agents : {}
  const agents = Object.create(null) as NonNullable<AppSettingsPatch['agents']>
  let hasAgents = false
  for (const [targetId, value] of Object.entries(rawAgents)) {
    if (!validTargetId(targetId) || !isRecord(value)) continue
    const target = Object.create(null) as NonNullable<AppSettingsPatch['agents']>[string]
    let hasPrefs = false
    for (const agent of SETTINGS_AGENTS) {
      const item = value[agent]
      if (!isRecord(item)) continue
      const prefs: Partial<AgentPrefs> = {}
      if (typeof item.enabled === 'boolean') prefs.enabled = item.enabled
      if (agent === 'codex' && typeof item.promptSuggestions === 'boolean') prefs.promptSuggestions = item.promptSuggestions
      if (agent === 'codex' && typeof item.backgroundTasks === 'boolean') prefs.backgroundTasks = item.backgroundTasks
      if (isAgentConversationMode(item.conversationMode)) prefs.conversationMode = item.conversationMode
      if (item.terminalView === 'sdk' || item.terminalView === 'chat' || item.terminalView === 'terminal') prefs.terminalView = item.terminalView
      if (typeof item.path === 'string') {
        const path = trimPath(item.path)
        if (path !== undefined) prefs.path = path
      }
      if (agent !== 'pi' && typeof item.configDir === 'string') {
        const configDir = trimPath(item.configDir)
        if (configDir !== undefined) prefs.configDir = configDir
      }
      if (Object.keys(prefs).length > 0) {
        target[agent] = prefs
        hasPrefs = true
      }
    }
    if (hasPrefs) {
      agents[targetId] = target
      hasAgents = true
    }
  }
  if (hasAgents) patch.agents = agents
  const defaultAgents = sanitizeDefaultAgentsPatch(root.defaultAgents)
  if (Object.keys(defaultAgents).length > 0) patch.defaultAgents = defaultAgents
  Object.assign(patch, agentPresetField(sanitizeAgentPresets(root.agentPresets, { keepEmpty: true })))
  const terminalPrewarm = readTerminalPrewarm(root.terminalPrewarm)
  if (Object.keys(terminalPrewarm).length > 0) patch.terminalPrewarm = terminalPrewarm
  const terminalHibernate = sanitizeTerminalHibernatePatch(root.terminalHibernate)
  if (Object.keys(terminalHibernate).length > 0) patch.terminalHibernate = terminalHibernate
  // 空栏也是有效补丁（清空所有自定义键），因此按字段是否出现判断，不能按对象内容过滤。
  if (Object.hasOwn(root, 'terminalShortcuts') && (isRecord(root.terminalShortcuts) || root.terminalShortcuts === null)) {
    patch.terminalShortcuts = sanitizeTerminalShortcutBar(root.terminalShortcuts)
  }
  return patch
}

/** 深合并三层（general / targetId / agent），结果再过一次白名单，保证落盘形状干净。 */
export function mergeAppSettings(current: AppSettings, patch: AppSettingsPatch): AppSettings {
  const base = sanitizeAppSettings(current)
  const delta = sanitizeSettingsPatch(patch)
  const general = {
    ...base.general, ...delta.general,
    globalAccessModes: { ...base.general.globalAccessModes, ...delta.general?.globalAccessModes },
  }
  // hiddenModels 按 Agent 合并，而不是整张表覆盖。
  general.hiddenModels = mergeHiddenModels(base.general.hiddenModels, delta.general?.hiddenModels)
  const agents = emptyAgentMap()
  for (const [targetId, prefs] of Object.entries(base.agents)) {
    agents[targetId] = { ...prefs }
  }
  for (const [targetId, patchPrefs] of Object.entries(delta.agents ?? {})) {
    const existing = agents[targetId] ?? {}
    const merged: Partial<Record<SettingsAgentKind, AgentPrefs>> = { ...existing }
    for (const agent of SETTINGS_AGENTS) {
      const change = patchPrefs[agent]
      if (!change) continue
      merged[agent] = { ...(existing[agent] ?? { enabled: true }), ...change }
    }
    agents[targetId] = merged
  }
  return sanitizeAppSettings({ general, agents, defaultAgents: { ...base.defaultAgents, ...delta.defaultAgents },
    agentPresets: { ...base.agentPresets, ...delta.agentPresets },
    terminalPrewarm: { ...base.terminalPrewarm, ...delta.terminalPrewarm },
    terminalHibernate: { ...base.terminalHibernate, ...delta.terminalHibernate },
    // 快捷键栏整份替换；补丁里的默认空栏会清掉旧键，再在落盘时省略字段。
    terminalShortcuts: delta.terminalShortcuts ?? base.terminalShortcuts })
}
