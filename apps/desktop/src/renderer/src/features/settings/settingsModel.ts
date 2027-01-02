import { AGENT_LABELS, DEFAULT_CODEX_QUOTA_REFRESH_MINUTES, getLocale, isCodexQuotaRefreshMinutes, laterPresetsField, mergeHiddenModels, readGlobalAccessModes, sanitizeAgentPresets, sanitizeGlobalAccessModesPatch, sanitizeHiddenModels, sanitizeHiddenModelsPatch, sanitizeLaterPresets, t } from '@qn/codex-client'
import { AGENT_CAPABILITIES, DEFAULT_AGENT_CONVERSATION_MODES, isAgentConversationMode, isAgentInstallSource, type AgentInstallSource } from '@qn/protocol'
import type {
  AgentPrefs,
  AppSettings,
  AppSettingsPatch,
  SettingsAgentKind,
  SettingsDensity,
  SettingsMaterial,
  SettingsSendKey,
  SettingsTheme,
  TerminalGpuAcceleration,
} from '../../../../shared/backendApi'
import { DEFAULT_FONT_SIZES, FONT_SIZES_VERSION, resolveFontSizes, sanitizeFontSizes, type FontSizeKey } from '../../../../shared/fontSizes'
import { DEFAULT_FONT_FAMILIES, sanitizeFontFamilies, type FontFamilyKey } from '../../../../shared/fontFamilies'
import { DEFAULT_GLASS_TRANSPARENCY, DEFAULT_RESOURCE_REFRESH_SECONDS, DEFAULT_SESSION_PREVIEW_COUNT, isAutoArchiveDays, isGlassTransparency, isResourceRefreshSeconds, isSessionPreviewCount, isSettingsMaterial, isSettingsSendKey } from '../../../../shared/backendApi'
import { readDefaultAgents, sanitizeDefaultAgentsPatch } from '../../../../shared/defaultAgents'
import { readTerminalHibernate, sanitizeTerminalHibernatePatch, terminalHibernateField } from '../../../../shared/terminalHibernate'
import { readTerminalPrewarm, terminalPrewarmField } from '../../../../shared/terminalPrewarm'
import { sanitizeTerminalShortcutBar, terminalShortcutsField } from '../../../../shared/terminalShortcuts'
import { isWebWorkbench } from '../../lib/webWorkbench'

// 设置的纯逻辑：默认值/白名单/深合并与后端 settings/appSettings.ts 同形（两层各自独立，避免 renderer 打包 Node IO）。
// 界面元数据与搜索索引也放这里，便于单测覆盖合规文案与过滤规则。

export const SETTINGS_AGENTS: readonly SettingsAgentKind[] = ['codex', 'claude', 'pi']

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_TARGET_ID_LENGTH = 256
const MAX_PATH_LENGTH = 1024

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export function isSettingsDensity(value: unknown): value is SettingsDensity {
  return value === 'comfortable' || value === 'compact'
}

export function isSettingsTheme(value: unknown): value is SettingsTheme {
  return value === 'dark' || value === 'gray' || value === 'light'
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
  return Object.create(null) as AppSettings['agents']
}

function sanitizeAgentPrefs(agent: SettingsAgentKind, raw: unknown): AgentPrefs {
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

export function isTerminalGpuAcceleration(value: unknown): value is TerminalGpuAcceleration {
  return value === 'auto' || value === 'on' || value === 'off'
}

function terminalGpuField(value: unknown): Pick<AppSettings['general'], 'terminalGpuAcceleration'> {
  return value === 'on' || value === 'off' ? { terminalGpuAcceleration: value } : {}
}

// 没有隐藏项时不写字段，保持旧设置文件形状。
function hiddenModelsField(value: AppSettings['general']['hiddenModels']): Pick<AppSettings['general'], 'hiddenModels'> {
  return value ? { hiddenModels: value } : {}
}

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
  // 补丁要能写入 auto，用户才能从开或关改回自动；合并后由 sanitizeAppSettings 省略。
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

/** 乐观更新与后端深合并保持同一语义，失败时可用原对象原样回滚。 */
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
  for (const [targetId, prefs] of Object.entries(base.agents)) agents[targetId] = { ...prefs }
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

/** 未配置过的 agent 默认启用；关闭后不应出现在新建对话的选择器里。 */
export function agentPrefs(settings: AppSettings, targetId: string, agent: SettingsAgentKind): AgentPrefs {
  return settings.agents[targetId]?.[agent] ?? { enabled: true }
}

// ---------- 界面元数据 ----------

export type SettingsAgentInfo = {
  id: SettingsAgentKind
  label: string
  /** 官方多配置方式的环境变量名，pi 没有 */
  configEnv?: 'CODEX_HOME' | 'CLAUDE_CONFIG_DIR'
  loginPrefix: string
  loginCommand: string
  loginSuffix: string
  /** 自动解析不到时的补充说明；填了自定义路径时不显示 */
  missingHint?: string
  notes: readonly string[]
}

/** 静态登录说明：不检测凭据、不提供登录入口（合规 §3.2 / §3.3 / §5）。 */
export const SETTINGS_AGENT_INFO: readonly SettingsAgentInfo[] = [
  {
    id: 'codex',
    label: AGENT_LABELS.codex,
    configEnv: 'CODEX_HOME',
    loginPrefix: t('在终端运行'),
    loginCommand: 'codex login',
    loginSuffix: t('完成登录。'),
    missingHint: t('QingCode 通过 Codex CLI 对话。只装了 Codex 桌面版时，通常还要单独安装 CLI，两者可以共存。'),
    notes: [t('认证由用户本人在官方程序里完成，QingCode 不保存任何凭据。')],
  },
  {
    id: 'claude',
    label: AGENT_LABELS.claude,
    configEnv: 'CLAUDE_CONFIG_DIR',
    loginPrefix: t('在目标机的终端运行'),
    loginCommand: 'claude',
    loginSuffix: t('，然后在官方程序中运行 /login。'),
    notes: [t('认证由用户本人在官方程序里完成，QingCode 不保存任何凭据。')],
  },
  {
    id: 'pi',
    label: AGENT_LABELS.pi,
    loginPrefix: t('在终端运行'),
    loginCommand: 'pi',
    loginSuffix: t('完成提供方配置。'),
    notes: [t('Pi 不经审批直接执行工具。')],
  },
]

export const AGENT_INSTALL_SOURCE_OPTIONS: ReadonlyArray<{ value: AgentInstallSource; label: string }> = [
  { value: 'official', label: t('官方源') },
  { value: 'china', label: t('npm 镜像') },
]

export const SEND_KEY_OPTIONS: ReadonlyArray<{ value: SettingsSendKey; label: string }> = [
  { value: 'enter', label: t('Enter 发送（Shift+Enter 换行）') },
  { value: 'ctrlEnter', label: t('Ctrl+Enter 发送（Enter 换行）') },
  { value: 'ctrlEnterNewline', label: t('Enter 发送（Ctrl+Enter 换行）') },
]

export const SEND_KEY_BINDINGS = {
  enter: { send: 'Enter', newline: 'Shift+Enter', alternate: 'Ctrl+Enter' },
  ctrlEnter: { send: 'Ctrl+Enter', newline: 'Enter', alternate: 'Ctrl+Shift+Enter' },
  ctrlEnterNewline: { send: 'Enter', newline: 'Ctrl+Enter', alternate: 'Ctrl+Shift+Enter' },
} satisfies Record<SettingsSendKey, { send: string; newline: string; alternate: string }>

export const TERMINAL_GPU_OPTIONS: ReadonlyArray<{ value: TerminalGpuAcceleration; label: string }> = [
  { value: 'auto', label: t('自动') },
  { value: 'on', label: t('开') },
  { value: 'off', label: t('关') },
]

/** 行说明随当前档位变化，直接说明终端实际会怎样渲染。 */
export function terminalGpuDescription(mode: TerminalGpuAcceleration): string {
  if (mode === 'on') return t('始终尝试使用 WebGL 渲染终端；失败或 GPU 上下文丢失时回退 DOM。')
  if (mode === 'off') return t('不使用 WebGL，终端用 DOM 渲染，兼容性最好。')
  return t('自动模式会尝试使用 WebGL，并针对不受支持或有风险的渲染器使用 DOM 回退。')
}

export const DENSITY_OPTIONS: ReadonlyArray<{ value: SettingsDensity; label: string }> = [
  { value: 'comfortable', label: t('舒适') },
  { value: 'compact', label: t('紧凑') },
]

export const FONT_SIZE_SETTINGS: ReadonlyArray<{
  id: FontSizeKey
  title: string
  /** 「字体与字号」小节内的行标题，只写作用区域，行内同时放字体与字号控件。 */
  area: string
  description: string
  keywords: readonly string[]
} & ({ familyId: FontFamilyKey; familyTitle: string } | { familyId?: never; familyTitle?: never })> = [
  { id: 'uiFontSize', title: t('界面字号'), area: t('界面'), description: t('菜单、按钮、弹窗、模型选择和设置页等界面文字，立即生效。'), keywords: ['界面', '模型', '菜单', '按钮', 'interface', 'ui', 'model', 'menu', 'button'] }, // i18n-ignore: 搜索关键词，两种语言都要能匹配
  { id: 'chatFontSize', title: t('对话字号'), area: t('对话'), familyId: 'chatFontFamily', familyTitle: t('对话字体'), description: t('用户消息、回复正文和推理摘要。'), keywords: ['对话', '聊天', '消息', 'chat', '对话字号', 'chat font size', 'conversation', 'message'] }, // i18n-ignore: 搜索关键词，两种语言都要能匹配
  { id: 'composerFontSize', title: t('输入框字号'), area: t('输入框'), familyId: 'composerFontFamily', familyTitle: t('输入框字体'), description: t('主对话和侧边聊天的消息输入框，以及编辑历史消息时的输入框。'), keywords: ['输入框', '编辑消息', 'composer', '输入框字号', 'composer font size', 'input'] }, // i18n-ignore: 搜索关键词，两种语言都要能匹配
  { id: 'editorFontSize', title: t('文件与差异字号'), area: t('文件与差异'), familyId: 'editorFontFamily', familyTitle: t('文件与差异字体'), description: t('代码编辑器、文件预览和差异内容。字号也应用于文件树。'), keywords: ['文件', '编辑器', '代码', '差异', 'editor', 'diff', '文件与差异字号', 'file and diff font size', 'code', '文件树', '文件树字号', '目录树', '目录树字号', '资源管理器', 'file tree', 'directory tree', 'file explorer'] }, // i18n-ignore: 搜索关键词，两种语言都要能匹配
  { id: 'terminalFontSize', title: t('终端字号'), area: t('终端'), familyId: 'terminalFontFamily', familyTitle: t('终端字体'), description: t('集成终端的命令输入和输出。'), keywords: ['终端', '命令行', 'terminal', '终端字号', 'terminal font size'] }, // i18n-ignore: 搜索关键词，两种语言都要能匹配
  { id: 'sidebarFontSize', title: t('侧栏导航字号'), area: t('侧栏导航'), familyId: 'sidebarFontFamily', familyTitle: t('侧栏导航字体'), description: t('左侧的目标切换器、新对话、已归档对话、定时任务和底部入口。'), keywords: ['左侧', '侧栏', '导航', '目标', 'sidebar', '侧栏导航字号', 'sidebar navigation font size', 'target'] }, // i18n-ignore: 搜索关键词，两种语言都要能匹配
  { id: 'projectFontSize', title: t('项目字号'), area: t('项目列表'), familyId: 'projectFontFamily', familyTitle: t('项目字体'), description: t('左侧项目列表中的项目名称和重命名输入框。'), keywords: ['左侧', '侧栏', '项目', 'project', '项目字号', 'project font size', 'sidebar'] }, // i18n-ignore: 搜索关键词，两种语言都要能匹配
  { id: 'sessionFontSize', title: t('对话列表字号'), area: t('对话列表'), familyId: 'sessionFontFamily', familyTitle: t('对话列表字体'), description: t('左侧对话列表中的对话标题、时间和重命名输入框，以及归档列表中的对话标题。'), keywords: ['左侧', '侧栏', '对话', '历史', 'thread', 'session', '对话列表字号', 'session font size', 'sidebar', 'history'] }, // i18n-ignore: 搜索关键词，两种语言都要能匹配
]

export const THEME_OPTIONS: ReadonlyArray<{ value: SettingsTheme; label: string }> = [
  { value: 'dark', label: t('深色') },
  { value: 'gray', label: t('灰色') },
  { value: 'light', label: t('浅色') },
]

export const MATERIAL_OPTIONS: ReadonlyArray<{ value: SettingsMaterial; label: string }> = [
  { value: 'standard', label: t('标准') },
  { value: 'glass', label: t('玻璃') },
]

export const DEFAULT_AGENT_OPTIONS: ReadonlyArray<{ value: SettingsAgentKind | 'auto'; label: string }> = [
  { value: 'auto', label: t('自动选择可用 Agent') },
  ...SETTINGS_AGENTS.map((value) => ({ value, label: AGENT_LABELS[value] })),
]

export const LANGUAGE_TITLE = '语言 / Language' // i18n-ignore: 双语标题，任何界面语言下都认得出

export type SettingsSectionId = 'general' | 'appearance' | 'agents' | 'translation' | 'terminal' | 'connections' | 'plugins' | 'usage' | 'mobile' | 'transfer' | 'storage' | 'about'

// i18n-ignore: “连接”作动词时译为 Connect，分区名和侧栏入口单独用 Connections
export const CONNECTIONS_LABEL = getLocale() === 'en' ? 'Connections' : '连接'

// i18n-ignore: 英文分区名沿用单数 Agent，与资源面板“智能体”的译文 Agents 不同
const AGENTS_LABEL = getLocale() === 'en' ? 'Agent' : '智能体'

/** 配对、授权和配置文件只能在电脑上管理，浏览器工作台不显示。 */
const DESKTOP_ONLY_SECTIONS: ReadonlySet<SettingsSectionId> = new Set(['mobile', 'transfer', 'storage', 'translation'])

/** Temporarily hide the beta translation settings menu entry without removing direct access. */
const HIDDEN_SECTIONS: ReadonlySet<SettingsSectionId> = new Set(['translation'])

export type SettingsSection = {
  id: SettingsSectionId
  label: string
  description: string
  /** 两种语言的分区名，供命令面板搜索 */
  keywords: readonly string[]
}

const ALL_SETTINGS_SECTIONS: ReadonlyArray<SettingsSection> = ([
  { id: 'general', label: t('通用'), description: t('语言、通知、消息发送与对话管理'), keywords: ['通用', 'general'] }, // i18n-ignore: 搜索关键词，两种语言都能匹配
  { id: 'appearance', label: t('外观'), description: t('主题、对话显示、侧栏与底栏、字体'), keywords: ['外观', 'appearance'] }, // i18n-ignore: 双语分类关键词
  { id: 'agents', label: AGENTS_LABEL, description: t('默认权限、安装源，以及各目标的默认 Agent、对话预设与可执行文件'), keywords: ['智能体', 'agent'] }, // i18n-ignore: 搜索关键词，两种语言都要能匹配
  { id: 'translation', label: t('消息翻译（beta）'), description: t('为每台目标机配置消息、对话标题和智能体回复的翻译。'), keywords: ['翻译', '智能体回复使用翻译', '回复翻译方式', '手动翻译', '按需翻译', '标题翻译', 'title', 'translation', 'agent replies', 'opencode'] }, // i18n-ignore: bilingual search
  { id: 'terminal', label: t('终端'), description: t('快捷键栏、各目标在终端中打开的 Agent、终端预热与空闲休眠'), keywords: ['终端', 'terminal'] }, // i18n-ignore: 搜索关键词，两种语言都能匹配
  { id: 'plugins', label: t('插件'), description: t('管理目标机的 Codex 插件和离线工具'), keywords: ['插件', 'plugin'] }, // i18n-ignore: 搜索关键词
  { id: 'usage', label: t('账户与额度'), description: t('目标机的 Agent 账户、订阅额度和历史用量'), keywords: ['用量', '额度', 'usage', 'quota'] }, // i18n-ignore: 搜索关键词
  { id: 'connections', label: CONNECTIONS_LABEL, description: t('从这台电脑连接本机和远程主机，管理启动时的自动连接'), keywords: ['远程连接', '连接', 'connections'] }, // i18n-ignore: 搜索关键词，两种语言都要能匹配
  { id: 'mobile', label: t('远程访问'), description: t('让手机和其他设备访问这台电脑：我的设备、QingCode Hub 与直连'), keywords: ['手机连接', '账户', '我的设备', 'account', 'hub', '直连', '网页', '远程访问', '移动端访问', 'mobile'] }, // i18n-ignore: 搜索关键词，两种语言都要能匹配
  { id: 'transfer', label: t('导入与导出'), description: t('备份或迁移连接、项目、远程访问和应用设置'), keywords: ['导入', '导出', '备份', 'import', 'export', 'backup'] }, // i18n-ignore: 搜索关键词，两种语言都要能匹配
  { id: 'storage', label: t('存储与清理'), description: t('管理这台电脑上的诊断日志、下载缓存和临时文件'), keywords: ['存储', '清理', 'storage', 'cleanup'] }, // i18n-ignore: 双语搜索
  { id: 'about', label: t('关于'), description: t('版本、软件更新与第三方声明'), keywords: ['关于', 'about', '软件更新', 'software update'] }, // i18n-ignore: 搜索关键词，两种语言都要能匹配
] as const).filter(({ id }) => !isWebWorkbench() || !DESKTOP_ONLY_SECTIONS.has(id))

export const SETTINGS_SECTIONS: ReadonlyArray<SettingsSection> = ALL_SETTINGS_SECTIONS.filter(({ id }) => !HIDDEN_SECTIONS.has(id))

export function settingsSection(id: SettingsSectionId): SettingsSection | undefined {
  return ALL_SETTINGS_SECTIONS.find((section) => section.id === id)
}

export function isSettingsSection(value: unknown): value is SettingsSectionId {
  return ALL_SETTINGS_SECTIONS.some((section) => section.id === value)
}

export type SettingItem = {
  id: string
  section: SettingsSectionId
  title: string
  /** 静态说明同时用于界面和搜索；随状态变化的说明由组件自行渲染。 */
  description?: string
  keywords: readonly string[]
}

// 数组顺序即同一分区内的搜索结果顺序。
const ALL_SETTING_ITEMS: readonly SettingItem[] = [
  {
    id: 'language',
    section: 'general',
    title: LANGUAGE_TITLE,
    description: t('切换后重新加载界面。'),
    keywords: ['语言', '中文', '英文', '国际化', '跟随系统', 'language', 'chinese', 'english', 'locale', 'system'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'chatNotifications',
    section: 'general',
    title: t('是否通知消息'),
    description: t('对话完成、失败或需要审批、回答时发送系统通知。窗口在前台且侧栏已标出新结果时，完成不再通知。'),
    keywords: ['消息通知', '提醒', '审批', '回答', 'notifications', 'approval', 'alert'], // i18n-ignore: 双语搜索关键词
  },
  {
    id: 'sendKey',
    section: 'general',
    title: t('发送快捷键'),
    description: t('设置对话输入框的发送和换行按键。'),
    keywords: ['enter', 'ctrl+enter', 'shift+enter', '发送', '换行', '快捷键', 'send', 'new line', 'key', '发送快捷键', 'send shortcut'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'runningSend',
    section: 'general',
    title: t('运行中发送'),
    keywords: ['运行中', '引导', '排队', '插入', '打断', 'steer', 'queue', 'insert', 'interrupt', '运行中发送', 'send while running'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'composerShortcuts',
    section: 'general',
    title: t('输入框快捷标签'),
    description: t('在主对话输入框上方显示常用文字。拖动调整顺序，或聚焦拖柄后按 Alt+↑/↓。'),
    keywords: ['快捷标签', '常用文字', '一键发送', 'composer shortcuts', 'quick text'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'terminalShortcuts',
    section: 'terminal',
    title: t('终端快捷键栏'),
    description: t('添加发送到终端的自定义键，可设置名称、文本、回车和组合键。'),
    keywords: ['终端快捷键栏', '自定义键', '组合键', '发送后回车', 'terminal shortcut bar', 'custom keys', 'key binding'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'autoArchiveDays',
    section: 'general',
    title: t('自动归档不活跃的对话'),
    description: t('本机目标连接就绪时，定期归档超过所选天数未更新的对话，保留置顶和正在使用的对话。'),
    keywords: ['归档', '对话管理', '聊天', '本机', 'archive', '自动归档不活跃的对话', 'auto-archive inactive sessions', 'chat', 'local'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'showLater',
    section: 'general',
    title: t('稍后处理'),
    description: t('在对话菜单中显示「稍后处理」，把对话移入项目的「稍后」分组，到时标为未读。关闭后，分组中的对话回到原位置。'),
    keywords: ['稍后', '稍后处理', '提醒', '对话管理', 'later', 'snooze', 'remind', 'reminder'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'laterPresets',
    section: 'general',
    title: t('时间选项'),
    description: t('「稍后处理」菜单中的时间，按先后排列。星期几指今天之后最近的一天。'),
    keywords: ['稍后', '稍后处理', '提醒', '自定义时间', 'later', 'snooze', 'remind', 'presets', 'time options'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'theme',
    section: 'appearance',
    title: t('主题'),
    description: t('深色为默认；灰色整体抬亮一档，浅色为白底。立即生效。'),
    keywords: ['主题', '深色', '灰色', '浅色', '外观', '配色', 'theme', 'dark', 'gray', 'light', 'appearance', 'color'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'material',
    section: 'appearance',
    title: t('材质'),
    description: t('选「玻璃」后，窗口各区域透出底层柔光，菜单、弹窗和输入框透出后方内容。系统开启减少透明度或高对比度时自动用实色。'),
    keywords: ['材质', '玻璃', '毛玻璃', '磨砂', '液态玻璃', '透明度', '半透明', '模糊', 'material', 'glass', 'frosted', 'transparency', 'translucent', 'blur'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'density',
    section: 'appearance',
    title: t('界面密度'),
    description: t('紧凑模式缩小界面间距，字体大小可单独调整。'),
    keywords: ['密度', '舒适', '紧凑', '界面', 'density', 'compact', '界面密度', 'interface density', 'comfortable'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'showTurnDelivery',
    section: 'appearance',
    title: t('对话概览卡片'),
    description: t('主对话或终端聊天足够宽时，在右侧显示待处理事项、子代理、本次对话的文件改动和最近的验证结果。点卡片顶部可收起。'),
    keywords: ['对话', '概览', '本轮', '交付', '待处理', '后台任务', '文件改动', '验证', '布局', 'conversation overview', 'turn', 'delivery', 'background tasks', 'summary', 'verification', 'layout'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'showViewedImages',
    section: 'appearance',
    title: t('显示 Agent 查看的图片'),
    description: t('在对话的工具步骤下方显示 Agent 读取的图片和工具返回的截图。关闭后不再读取这些图片，Agent 生成的图片仍会显示。'),
    keywords: ['图片', '截图', '缩略图', '预览', '对话', '布局', 'viewed images', 'screenshot', 'thumbnail', 'preview', 'layout'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'inlineHtml',
    section: 'appearance',
    title: t('在回复中显示网页'),
    description: t('Agent 可以用图表、示意图或可操作的原型说明内容，直接显示在回复里。页面不能联网。每个对话会多用约 200 token 告诉 Agent 这项功能，生成页面另计。关闭后只显示链接。'),
    keywords: ['网页', '图表', '原型', '可视化', '内联', '对话', '布局', 'html', 'inline page', 'chart', 'mockup', 'visualization', 'token', 'layout'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'sessionPreviewCount',
    section: 'appearance',
    title: t('每个项目默认显示的对话数'),
    description: t('侧栏每个项目先列出的对话数，其余可点「显示更多」展开。'),
    keywords: ['侧栏', '对话数', '显示更多', '布局', 'sidebar', 'session preview', 'default sessions per project', 'layout'], // i18n-ignore: 搜索关键词，两种语言都能匹配
  },
  {
    id: 'showResourceMetrics',
    section: 'appearance',
    title: t('底栏资源占用'),
    description: t('底栏显示目标机的 CPU 和内存占用，磁盘占用超过 95% 时显示警告。点开可查看各磁盘、项目和 Agent 的明细。关闭后停止采样。'),
    keywords: ['资源', 'CPU', '内存', '磁盘', 'disk', '底栏', '状态栏', '占用', 'resource', 'memory', 'status bar', 'usage'], // i18n-ignore: 搜索关键词，两种语言都能匹配
  },
  {
    id: 'resourceRefreshSeconds',
    section: 'appearance',
    title: t('资源占用刷新间隔'),
    description: t('底栏资源占用与资源面板的采样间隔，仅在窗口可见时采样。'),
    keywords: ['资源', 'CPU', '内存', '刷新', '间隔', 'resource', 'memory', 'refresh', 'interval'], // i18n-ignore: 搜索关键词，两种语言都能匹配
  },
  ...FONT_SIZE_SETTINGS.map(({ id, title, familyTitle, keywords }) => ({
    id,
    section: 'appearance' as const,
    title,
    keywords: ['字体', '字体与字号', '字体大小', '字号', 'font size', ...keywords, ...(familyTitle ? [familyTitle, 'font family'] : [])], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  })),
  {
    id: 'terminalGpuAcceleration',
    section: 'terminal',
    title: t('GPU 加速'),
    description: t('已打开和新打开的终端的渲染器行为。'),
    keywords: ['终端', '渲染', '渲染器', '显卡', '硬件加速', 'gpu', 'gpu 加速', 'webgl', 'dom', 'terminal', 'renderer', 'rendering', 'acceleration', 'graphics'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'globalAccessModes',
    section: 'agents',
    title: t('默认权限'),
    description: t('未单独设置权限的对话继承对应 Agent 的档位，桌面和手机同步生效。'),
    keywords: ['权限', '总控', '权限总控', '继承', '访问模式', '请求批准', '替我批准', '自动', '完全访问', '跳过审批', 'permission', 'access', 'default permissions', 'access mode', 'ask for approval', 'approve for me', 'full access', 'Codex', 'Claude'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'agentInstallSource',
    section: 'agents',
    title: t('Agent 安装源'),
    description: t('未安装的 Agent 可在下方目标中点击安装，使用目标机上的 npm。npm 镜像为 npmmirror 同步源。'),
    keywords: ['安装', '安装源', '镜像', 'npm', 'install', 'mirror', 'registry', 'npmmirror', 'install source'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'defaultAgent',
    section: 'agents',
    title: t('新对话默认 Agent'),
    keywords: ['默认', '新对话', 'codex', 'claude', 'pi', 'agent', '新对话默认 Agent', 'default agent for new sessions'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'terminalView',
    section: 'agents',
    title: t('Claude 对话模式'),
    description: t('SDK（默认）使用与 Codex 相同的对话页，由官方 Agent SDK 驱动。终端聊天以聊天界面操作官方 CLI，可随时切回终端。终端直接显示官方 CLI 原界面。手机沿用此设置，切换后已打开的终端保持运行。'),
    keywords: ['SDK', '终端对话默认视图', '默认聊天', '默认模式', '终端聊天', 'Claude 默认视图', 'default view', 'terminal chat'], // i18n-ignore: 搜索关键词
  },
  {
    id: 'agentPresets',
    section: 'agents',
    title: t('对话预设'),
    keywords: ['模型', '推理强度', '访问模式', 'agent', 'preset', 'model', 'effort'], // i18n-ignore: 搜索关键词
  },
  {
    id: 'translation',
    section: 'translation',
    title: t('配置节点翻译服务'),
    keywords: ['翻译模型', '自动翻译', '消息翻译', '密钥', 'OpenCode', 'API Key', 'translation', 'translate'], // i18n-ignore: bilingual search
  },
  {
    id: 'agents',
    section: 'agents',
    title: t('Agent 可用性与路径'),
    keywords: [
      'agent', 'codex', 'claude', 'pi', '启用', '可执行文件', '路径', '检测', '版本', // i18n-ignore: 搜索关键词，两种语言都要能匹配
      'codex_home', 'claude_config_dir', '登录', '凭据', '审批', 'probe', // i18n-ignore: 搜索关键词，两种语言都要能匹配
      '重启', '强制重启', 'restart', 'force restart', // i18n-ignore: 搜索关键词，两种语言都要能匹配
      'Agent 可用性与路径', 'agent availability and paths', 'enable', 'executable', 'version', 'sign in', 'credentials', 'approval', // i18n-ignore: 搜索关键词，两种语言都要能匹配
    ],
  },
  {
    id: 'terminalMode',
    section: 'terminal',
    title: t('在终端中打开'),
    description: t('勾选的 Agent 新建对话时在项目终端里运行官方程序，输入和审批都在终端里完成。'),
    keywords: ['终端聊天', 'terminal chat', '终端模式', '对话模式', '命令行', 'agent', 'codex', 'claude', 'pi', 'open in terminal', 'terminal mode', 'cli'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'terminalPrewarm',
    section: 'terminal',
    title: t('终端预热'),
    description: t('后台为当前项目准备终端和勾选的 Agent。Windows 目标连接就绪后，Claude 就会在专用目录预热，打开时自动切到当前项目。'),
    keywords: ['预热', '启动', '加速', 'prewarm', 'warm up', 'startup'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'terminalHibernate',
    section: 'terminal',
    title: t('空闲终端自动休眠'),
    description: t('终端里的 Agent 等待输入超过所选时长后自动结束，释放内存。正在工作或等待审批的不受影响。对话记录会保留，可从对话列表查看，也可在终端中继续。'),
    keywords: ['休眠', '空闲', '内存', '释放', '自动结束', 'hibernate', 'idle', 'memory', 'sleep'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'keepAwake',
    section: 'connections',
    title: t('Agent 工作时阻止系统休眠'),
    description: t('有对话在运行或终端里的 Agent 正在工作时，阻止电脑自动休眠，避免远程连接中断。屏幕仍可按系统设置关闭。'),
    keywords: ['休眠', '睡眠', '待机', '防休眠', '保持唤醒', 'sleep', 'suspend', 'keep awake', 'power'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'restoreLastTargetOnStartup',
    section: 'connections',
    title: t('启动时自动连接上次使用的目标'),
    description: t('开启后启动时连接并切换到上次使用的目标。SSH 主机还需在下方列表中勾选该主机的「启动时自动连接」。'),
    keywords: ['启动', '自动连接', '本机', '目标', '开机', 'startup', 'local', 'reconnect', '启动时自动连接上次使用的目标', 'connect to the last target on startup', 'auto connect'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'connections',
    section: 'connections',
    title: t('已保存的连接'),
    keywords: ['连接', '目标', '本机', '禁用', '启用', 'local', 'disable', 'enable', 'ssh', '主机', '新增连接', '添加 SSH 连接', 'add connection', 'add ssh connection', '编辑', '删除', '地址', 'connection', '直连', '已保存的连接', 'saved connections', 'target', 'host', 'edit', 'delete', 'address', 'direct', '强制更新 Server', 'force update server', '启动时自动连接', 'connect on startup'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'agent-plugins',
    section: 'plugins',
    title: t('Codex 插件'),
    keywords: ['codex', 'agent plugin', '已安装插件', 'installed plugins', 'Agent 插件'], // i18n-ignore: 搜索关键词
  },
  {
    id: 'ripgrep',
    section: 'plugins',
    title: 'ripgrep (rg)',
    keywords: ['插件', '工具', '离线', '文件搜索', 'plugin', 'tool', 'offline', 'file search', 'ripgrep', 'rg'], // i18n-ignore: 搜索关键词
  },
  {
    id: 'ccusage-tool',
    section: 'plugins',
    title: t('ccusage 离线工具'),
    keywords: ['ccusage', '离线工具', 'offline tool'], // i18n-ignore: 搜索关键词
  },
  {
    id: 'codexQuotaRefreshMinutes',
    section: 'usage',
    title: t('Codex 和 Pi 额度自动刷新间隔'),
    description: t('仅在界面可见且目标活跃时自动刷新。Pi 仅支持 OpenCode Go 额度。'),
    keywords: ['额度', '刷新', '间隔', 'quota', 'refresh', 'interval', 'Codex', 'Pi', 'OpenCode Go'], // i18n-ignore: 搜索关键词，两种语言都能匹配
  },
  {
    id: 'subscription-quota',
    section: 'usage',
    title: t('订阅额度'),
    keywords: ['账户', '账号', '登录', '登出', '邮箱', 'account', 'login', 'logout', 'email', 'sign in', 'sign out', '账号额度', '配额', '剩余额度', '重置时间', 'subscription', 'quota', 'rate limits'], // i18n-ignore: bilingual search
  },
  {
    id: 'ccusage-reports',
    section: 'usage',
    title: t('ccusage 用量报表'),
    description: t('优先读取所选目标机已安装的 ccusage，也可导入逐日 JSON 报表。'),
    keywords: ['ccusage', '用量报表', '历史用量', 'usage report', 'token'], // i18n-ignore: 搜索关键词
  },
  {
    id: 'mobile',
    section: 'mobile',
    title: t('远程访问'),
    keywords: ['手机', '配对', '网关', '证书', '地址', 'frp', '设备', '密码', 'mobile', '手机连接', 'hub', '直连', '网页', '远程访问', '移动端访问', 'pairing', 'gateway', 'certificate', 'address', 'device', 'password', 'phone', '账户', '我的设备', '加入码', '恢复码', '开机自启', 'account', 'my machines', 'recovery code', 'autostart'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'storage',
    section: 'storage',
    title: t('存储与清理'),
    keywords: ['缓存', '日志', '临时文件', '保留天数', '空间', '下载', 'cache', 'logs', 'retention', 'disk'], // i18n-ignore: 双语搜索
  },
  {
    id: 'exportConfig',
    section: 'transfer',
    title: t('导出配置'),
    description: t('把所选内容保存为一个 JSON 文件，可在这台或另一台电脑上导入。'),
    keywords: ['导出配置', '备份', '迁移', '换电脑', 'export', 'backup', 'migrate', 'settings file'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'importConfig',
    section: 'transfer',
    title: t('导入配置'),
    description: t('选择文件后先显示明细，确认后才写入。'),
    keywords: ['导入配置', '恢复', '还原', '迁移', 'import', 'restore', 'migrate', 'settings file'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
  {
    id: 'softwareUpdate',
    section: 'about',
    title: t('软件更新'),
    description: t('检查时会从 GitHub 和已配置的发布镜像获取版本信息，在本机比较版本。发现新版本后，由你决定是否下载和安装。'),
    keywords: ['检查更新', '手动检查', '上次检查', '下次检查', '检查结果', 'check for updates'], // i18n-ignore: 双语搜索关键词
  },
  {
    id: 'allowBeta',
    section: 'about',
    title: t('允许获取 Beta 版'),
    description: t('开启后，手动和自动检查都会包含 Beta 版。关闭后只检查正式版，不会降级。'),
    keywords: ['测试版', '预发布', 'beta'], // i18n-ignore: 双语搜索关键词
  },
  {
    id: 'startup',
    section: 'about',
    title: t('启动时检查更新'),
    description: t('每次重新启动应用时检查更新。'),
    keywords: ['遥测', 'telemetry', '启动时检查更新', '自动检查更新', 'check for updates on startup'], // i18n-ignore: 双语搜索关键词
  },
  {
    id: 'periodic',
    section: 'about',
    title: t('定期检查更新'),
    description: t('默认每 6 小时检查一次。自动检查失败时，15 分钟后仅重试一次。'),
    keywords: ['遥测', 'telemetry', '定时检查更新', '自动检查更新', '定期检查更新', 'periodic updates'], // i18n-ignore: 双语搜索关键词
  },
  {
    id: 'intervalDays',
    section: 'about',
    title: t('检查频率'),
    keywords: ['遥测', 'telemetry', '检查更新', '检查频率', '每 6 小时', '每天', '每三天', '每周', 'daily', 'every three days', 'weekly', 'update frequency'], // i18n-ignore: 双语搜索关键词
  },
  {
    id: 'about',
    section: 'about',
    title: t('关于'),
    keywords: ['关于', '版本', '第三方', '开源', 'qingcode', 'openai', 'anthropic', 'about', 'version', 'third-party', 'open source'], // i18n-ignore: 搜索关键词，两种语言都要能匹配
  },
]

export const SETTING_ITEMS: readonly SettingItem[] = ALL_SETTING_ITEMS.filter((item) => !HIDDEN_SECTIONS.has(item.section))

/** 组件按 id 取静态标题与说明，界面文字与搜索索引同源。 */
export function settingText(id: string): { title: string; description?: string } {
  const item = SETTING_ITEMS.find((entry) => entry.id === id)
  if (!item) throw new Error(`unknown setting item: ${id}`)
  return item
}

export type SettingsFilter = {
  query: string
  sections: Array<{ id: SettingsSectionId; itemIds: string[] }>
  itemIds: string[]
  empty: boolean
}

/** 多关键字按 AND 匹配分区名、标题、说明和关键字；空查询返回全部。 */
export function filterSettings(query: string): SettingsFilter {
  const normalized = query.trim().toLowerCase()
  const tokens = normalized ? normalized.split(/\s+/) : []
  const matches = (item: SettingItem): boolean => {
    if (tokens.length === 0) return true
    const section = SETTINGS_SECTIONS.find(({ id }) => id === item.section)
    const font = FONT_SIZE_SETTINGS.find(({ id }) => id === item.id)
    const description = item.description ?? font?.description ?? ''
    const haystack = `${section?.label} ${section?.keywords.join(' ')} ${item.title} ${description} ${item.keywords.join(' ')}`.toLowerCase()
    return tokens.every((token) => haystack.includes(token))
  }
  const itemIds = SETTING_ITEMS.filter(matches).map((item) => item.id)
  const sections = SETTINGS_SECTIONS.map((section) => ({
    id: section.id,
    itemIds: itemIds.filter((id) => SETTING_ITEMS.some((item) => item.id === id && item.section === section.id)),
  })).filter((section) => section.itemIds.length > 0)
  return { query: normalized, sections, itemIds, empty: sections.length === 0 }
}

/** 界面密度只提供 token 钩子，具体 CSS 由宿主在 html[data-density] 下定义。 */
export function densityAttribute(density: SettingsDensity): SettingsDensity {
  return density
}
