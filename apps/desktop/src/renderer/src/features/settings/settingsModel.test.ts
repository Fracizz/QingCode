import { describe, expect, it } from 'vitest'
import { DEFAULT_FONT_SIZES, FONT_SIZES_VERSION } from '../../../../shared/fontSizes'
import { DEFAULT_FONT_FAMILIES } from '../../../../shared/fontFamilies'
import {
  DEFAULT_AGENT_OPTIONS,
  DENSITY_OPTIONS,
  SEND_KEY_OPTIONS,
  SETTINGS_AGENT_INFO,
  SETTINGS_SECTIONS,
  SETTING_ITEMS,
  THEME_OPTIONS,
  agentPrefs,
  defaultAppSettings,
  densityAttribute,
  filterSettings,
  isSettingsSection,
  mergeAppSettings,
  sanitizeAppSettings,
  sanitizeSettingsPatch,
  settingText,
} from './settingsModel'

describe('默认设置与白名单', () => {
  it('可按审批搜索通知开关，只接受布尔值', () => {
    expect(filterSettings('审批').itemIds).toContain('chatNotifications')
    expect(mergeAppSettings(defaultAppSettings(), { general: { chatNotifications: true } }).general.chatNotifications).toBe(true)
    expect(sanitizeSettingsPatch({ general: { chatNotifications: 'true' } })).toEqual({})
  })

  it('设置可以按归档搜索，乐观更新使用相同的天数档位', () => {
    expect(filterSettings('归档').itemIds).toContain('autoArchiveDays')
    expect(mergeAppSettings(defaultAppSettings(), { general: { autoArchiveDays: 7 } }).general.autoArchiveDays).toBe(7)
    expect(sanitizeSettingsPatch({ general: { autoArchiveDays: 99 } })).toEqual({})
  })

  it('默认值完整且各次独立', () => {
    const first = defaultAppSettings()
    expect(first.general).toEqual({
      sendKey: 'enter',
      restoreLastTargetOnStartup: false,
      chatNotifications: false,
      autoArchiveDays: 0,
      sessionPreviewCount: 10,
      codexQuotaRefreshMinutes: 30,
      showTurnDelivery: true,
      showViewedImages: true,
      inlineHtml: true,
      showLater: false,
      showResourceMetrics: true,
      resourceRefreshSeconds: 5,
      keepAwake: true,
      globalAccessModes: { codex: 'default', claude: 'default' },
      density: 'comfortable',
      theme: 'dark',
      material: 'standard',
      glassTransparency: 80,
      ...DEFAULT_FONT_SIZES,
      ...DEFAULT_FONT_FAMILIES,
      fontSizesVersion: FONT_SIZES_VERSION,
    })
    first.agents.local = { codex: { enabled: false } }
    expect(defaultAppSettings().agents).toEqual({})
  })

  it('非法输入回退默认，字段白名单与 pi 的 configDir 限制生效', () => {
    expect(sanitizeAppSettings(null)).toEqual(defaultAppSettings())
    const result = sanitizeAppSettings({
      general: { sendKey: 'bad', density: 'compact', defaultAgent: 'pi', theme: 'sepia' },
      agents: {
        local: {
          codex: { enabled: false, path: '  C:\\bin\\codex.exe  ', configDir: ' D:\\home ', junk: 1 },
          pi: { enabled: true, configDir: 'ignored' },
          other: { enabled: true },
        },
        __proto__: { codex: { enabled: false } },
      },
    })
    expect(result.general).toEqual({
      sendKey: 'enter',
      restoreLastTargetOnStartup: false,
      chatNotifications: false,
      autoArchiveDays: 0,
      sessionPreviewCount: 10,
      codexQuotaRefreshMinutes: 30,
      showTurnDelivery: true,
      showViewedImages: true,
      inlineHtml: true,
      showLater: false,
      showResourceMetrics: true,
      resourceRefreshSeconds: 5,
      keepAwake: true,
      globalAccessModes: { codex: 'default', claude: 'default' },
      density: 'compact',
      theme: 'dark',
      material: 'standard',
      glassTransparency: 80,
      ...DEFAULT_FONT_SIZES,
      ...DEFAULT_FONT_FAMILIES,
      fontSizesVersion: FONT_SIZES_VERSION,
    })
    expect(result.agents.local?.codex).toEqual({
      enabled: false,
      path: 'C:\\bin\\codex.exe',
      configDir: 'D:\\home',
    })
    expect(result.agents.local?.pi).toEqual({ enabled: true })
    expect(result.defaultAgents).toEqual({ local: 'pi' })
    expect(JSON.stringify(result)).not.toContain('junk')
    expect(result.agents['__proto__']).toBeUndefined()
  })

  it('默认对话方式按目标和 Agent 保存，设回对话即清除', () => {
    const updated = mergeAppSettings(defaultAppSettings(), { agents: { ssh1: { pi: { conversationMode: 'terminal' } } } })
    expect(agentPrefs(updated, 'ssh1', 'pi').conversationMode).toBe('terminal')
    expect(agentPrefs(updated, 'local', 'pi').conversationMode).toBeUndefined()
    const reverted = mergeAppSettings(updated, { agents: { ssh1: { pi: { conversationMode: 'chat' } } } })
    expect(agentPrefs(reverted, 'ssh1', 'pi').conversationMode).toBeUndefined()
    expect(sanitizeSettingsPatch({ agents: { ssh1: { pi: { conversationMode: 1 } } } }).agents).toBeUndefined()
  })

  it('补丁只保留已知字段，空字符串用于清空路径', () => {
    expect(filterSettings('每个项目默认显示的对话数').itemIds).toContain('sessionPreviewCount')
    expect(mergeAppSettings(defaultAppSettings(), { general: { sessionPreviewCount: 20 } }).general.sessionPreviewCount).toBe(20)
    expect(sanitizeSettingsPatch({ general: { sessionPreviewCount: 21 } })).toEqual({})
    expect(sanitizeSettingsPatch({ general: { globalAccessModes: { codex: 'bypassPermissions', pi: 'auto' } } })).toEqual({})
    expect(sanitizeSettingsPatch({ general: { globalAccessModes: { claude: 'fullAccess' } } })).toEqual({ general: { globalAccessModes: { claude: 'fullAccess' } } })
    expect(sanitizeSettingsPatch({ general: { density: 'compact', theme: 'light' } })).toEqual({
      general: { density: 'compact', theme: 'light' },
    })
    expect(sanitizeSettingsPatch({ general: { theme: 'sepia' } })).toEqual({})
    expect(sanitizeSettingsPatch({ general: { material: 'glass', glassTransparency: 100 } })).toEqual({
      general: { material: 'glass', glassTransparency: 100 },
    })
    expect(sanitizeSettingsPatch({ general: { material: 'mica', glassTransparency: 105 } })).toEqual({})
    expect(sanitizeSettingsPatch({ general: { glassTransparency: 12 } })).toEqual({})
    expect(filterSettings('透明度').itemIds).toContain('material')
    expect(sanitizeSettingsPatch({ agents: { local: { codex: { path: '' } } } })).toEqual({
      agents: { local: { codex: { path: '' } } },
    })
    expect(sanitizeSettingsPatch('oops')).toEqual({})
  })

  it('新版权限表优先，缺失或损坏的档位使用 Agent 默认', () => {
    expect(sanitizeAppSettings({ general: { globalAccessMode: 'fullAccess', globalAccessModes: { codex: 'auto' } } })
      .general.globalAccessModes).toEqual({ codex: 'auto', claude: 'default' })
    expect(sanitizeAppSettings({ general: { globalAccessMode: 'fullAccess', globalAccessModes: { claude: 'plan' } } })
      .general.globalAccessModes).toEqual({ codex: 'default', claude: 'default' })
  })

  it('深合并保留未提交的字段，且能清空路径', () => {
    const current = sanitizeAppSettings({
      general: { sendKey: 'enter', restoreLastTargetOnStartup: true, defaultAgent: 'claude' },
      agents: { local: { codex: { enabled: false, path: 'C:\\codex.exe', configDir: 'C:\\cfg' } } },
    })
    const next = mergeAppSettings(current, {
      general: { density: 'compact' },
      agents: { local: { codex: { path: 'D:\\codex.exe' } }, 'ssh-1': { pi: { enabled: true } } },
    })
    expect(next.general.restoreLastTargetOnStartup).toBe(true)
    expect(next.agents.local?.codex).toEqual({
      enabled: false,
      path: 'D:\\codex.exe',
      configDir: 'C:\\cfg',
    })
    expect(next.agents['ssh-1']?.pi).toEqual({ enabled: true })
    expect(current.agents.local?.codex?.path).toBe('C:\\codex.exe')

    const cleared = mergeAppSettings(next, { agents: { local: { codex: { path: '' } } } as never })
    expect(cleared.agents.local?.codex?.path).toBeUndefined()
  })

  it('未配置的 agent 默认启用', () => {
    expect(agentPrefs(defaultAppSettings(), 'local', 'claude')).toEqual({ enabled: true })
    expect(densityAttribute('compact')).toBe('compact')
  })

  it('终端 GPU 加速：自动不落盘，开关可往返，补丁写 auto 可清掉已存档位', () => {
    expect(defaultAppSettings().general.terminalGpuAcceleration).toBeUndefined()
    expect(sanitizeAppSettings({ general: { terminalGpuAcceleration: 'gpu' } }).general.terminalGpuAcceleration).toBeUndefined()
    expect(sanitizeSettingsPatch({ general: { terminalGpuAcceleration: 'gpu' } })).toEqual({})
    const on = mergeAppSettings(defaultAppSettings(), { general: { terminalGpuAcceleration: 'on' } })
    expect(sanitizeAppSettings(JSON.parse(JSON.stringify(on))).general.terminalGpuAcceleration).toBe('on')
    expect(sanitizeSettingsPatch({ general: { terminalGpuAcceleration: 'auto' } })).toEqual({ general: { terminalGpuAcceleration: 'auto' } })
    expect('terminalGpuAcceleration' in mergeAppSettings(on, { general: { terminalGpuAcceleration: 'auto' } }).general).toBe(false)
  })
})

describe('界面元数据与合规文案', () => {
  it('三个 Agent 的登录说明是静态文案，且包含合规提示', () => {
    expect(SETTINGS_AGENT_INFO.map((item) => item.id)).toEqual(['codex', 'claude', 'pi'])
    expect(SETTINGS_AGENT_INFO[0]?.loginCommand).toBe('codex login')
    expect(SETTINGS_AGENT_INFO[0]?.configEnv).toBe('CODEX_HOME')
    expect(SETTINGS_AGENT_INFO[1]?.loginCommand).toBe('claude')
    expect(SETTINGS_AGENT_INFO[1]?.loginPrefix).toContain('目标机')
    expect(SETTINGS_AGENT_INFO[1]?.loginSuffix).toContain('/login')
    expect(SETTINGS_AGENT_INFO[1]?.configEnv).toBe('CLAUDE_CONFIG_DIR')
    expect(SETTINGS_AGENT_INFO[2]?.loginCommand).toBe('pi')
    expect(SETTINGS_AGENT_INFO[2]?.notes.join(' ')).toContain('Pi 不经审批直接执行工具')
    expect(SETTINGS_AGENT_INFO.every((item) => item.notes.join(' ').includes('不保存任何凭据') || item.id === 'pi')).toBe(true)
  })

  it('表单选项覆盖所有枚举值，主题默认深色并提供灰色、浅色', () => {
    expect(SEND_KEY_OPTIONS.map((item) => item.value)).toEqual(['enter', 'ctrlEnter', 'ctrlEnterNewline'])
    expect(DENSITY_OPTIONS.map((item) => item.value)).toEqual(['comfortable', 'compact'])
    expect(DEFAULT_AGENT_OPTIONS.map((item) => item.value)).toEqual(['auto', 'codex', 'claude', 'pi'])
    expect(THEME_OPTIONS.map((item) => [item.value, item.label])).toEqual([
      ['dark', '深色'],
      ['gray', '灰色'],
      ['light', '浅色'],
    ])
    expect(defaultAppSettings().general.theme).toBe('dark')
  })

  it('终端快捷键栏在终端分区可用标题或英文搜到', () => {
    expect(filterSettings('终端快捷键栏').itemIds).toEqual(['terminalShortcuts'])
    expect(filterSettings('terminal shortcut bar').itemIds).toEqual(['terminalShortcuts'])
    expect(settingText('terminalShortcuts').title).toBe('终端快捷键栏')
    expect(mergeAppSettings(defaultAppSettings(), { terminalShortcuts: { keys: [
      { id: 'a', name: '', text: 'git status', enter: true, shortcut: 'Ctrl+Alt+1' },
    ], hidden: [], collapsed: false } }).terminalShortcuts?.keys[0]?.shortcut).toBe('Ctrl+Alt+1')
  })

  it('分类与设置项一一对应，section 校验只认已知 id', () => {
    expect(SETTINGS_SECTIONS.map((item) => item.id)).toEqual([
      'general', 'appearance', 'agents', 'terminal', 'plugins', 'usage', 'connections', 'mobile', 'transfer', 'storage', 'about',
    ])
    expect(new Set(SETTING_ITEMS.map((item) => item.id)).size).toBe(SETTING_ITEMS.length)
    expect(SETTING_ITEMS.every((item) => SETTINGS_SECTIONS.some((s) => s.id === item.section))).toBe(true)
    expect(filterSettings('存储 日志').itemIds).toEqual(['storage'])
    expect(filterSettings('OpenCode 翻译').itemIds).toEqual([])
    expect(isSettingsSection('agents')).toBe(true)
    expect(isSettingsSection('translation')).toBe(true)
    expect(isSettingsSection('other')).toBe(false)
    expect(isSettingsSection(undefined)).toBe(false)
  })
})

describe('filterSettings', () => {
  it('空查询返回全部分类与设置项', () => {
    const result = filterSettings('   ')
    expect(result.empty).toBe(false)
    expect(result.itemIds).toHaveLength(SETTING_ITEMS.length)
    expect(result.sections.map((section) => section.id)).toEqual(SETTINGS_SECTIONS.map((s) => s.id))
  })

  it('按标题或关键字匹配，多关键字按 AND 语义', () => {
    expect(filterSettings('外观 终端').itemIds).toEqual(['showTurnDelivery', 'terminalFontSize'])
    expect(filterSettings('截图').itemIds).toEqual(['showViewedImages'])
    expect(filterSettings('稍后处理').sections).toEqual([{ id: 'general', itemIds: ['showLater', 'laterPresets'] }])
    expect(filterSettings('遥测').itemIds).toEqual(['startup', 'periodic', 'intervalDays'])
    expect(filterSettings('telemetry 15').itemIds).toEqual(['periodic'])
    expect(filterSettings('上次检查').itemIds).toEqual(['softwareUpdate'])
    expect(filterSettings('遥测 每周').itemIds).toEqual(['intervalDays'])
    expect(filterSettings('手动检查').sections).toEqual([{ id: 'about', itemIds: ['softwareUpdate'] }])
    expect(filterSettings('beta').itemIds).toContain('allowBeta')
    expect(filterSettings('启动时检查更新').itemIds).toEqual(['startup'])
    expect(filterSettings('webgl').itemIds).toEqual(['terminalGpuAcceleration'])
    expect(filterSettings('webgl').sections).toEqual([{ id: 'terminal', itemIds: ['terminalGpuAcceleration'] }])
    expect(filterSettings('appearance').sections.map(({ id }) => id)).toEqual(['appearance'])
    expect(filterSettings('快捷键').itemIds).toEqual(['sendKey', 'terminalShortcuts'])
    expect(filterSettings('ctrl+enter').itemIds).toEqual(['sendKey'])
    expect(filterSettings('手机 证书').itemIds).toEqual(['mobile'])
    expect(filterSettings('codex_home').itemIds).toEqual(['agents'])
    expect(filterSettings('字体大小 终端').itemIds).toEqual(['terminalFontSize'])
    expect(filterSettings('终端字体').itemIds).toEqual(['terminalFontSize'])
    expect(filterSettings('左侧 字号').itemIds).toEqual(['sidebarFontSize', 'projectFontSize', 'sessionFontSize'])
    expect(filterSettings('项目 字号').itemIds).toEqual(['projectFontSize'])
    expect(filterSettings('对话列表 字号').itemIds).toEqual(['sessionFontSize'])
    expect(filterSettings('模型 字号').itemIds).toEqual(['uiFontSize'])
    expect(filterSettings('目录树 字号').itemIds).toEqual(['editorFontSize'])
    expect(filterSettings('文件树字号').itemIds).toEqual(['editorFontSize'])
    expect(filterSettings('file tree font size').itemIds).toEqual(['editorFontSize'])
    expect(filterSettings('interface font size').itemIds).toEqual(['uiFontSize'])
    expect(filterSettings('agent codex').sections.map((s) => s.id)).toContain('agents')
    expect(filterSettings('新对话默认 Agent').sections).toEqual([{ id: 'agents', itemIds: ['defaultAgent'] }])
    expect(filterSettings('终端预热').sections).toEqual([{ id: 'terminal', itemIds: ['terminalPrewarm'] }])
    expect(filterSettings('默认聊天').itemIds).toEqual(['terminalView'])
    expect(filterSettings('终端对话默认视图').sections).toEqual([{ id: 'agents', itemIds: ['terminalView'] }])
    expect(filterSettings('在终端中打开').sections).toEqual([{ id: 'terminal', itemIds: ['terminalMode'] }])
  })

  it('中文界面下也能用英文叫法搜到，语言项两种写法都可搜', () => {
    expect(filterSettings('send shortcut').itemIds).toEqual(['sendKey'])
    expect(filterSettings('terminal font').itemIds).toEqual(['terminalFontSize'])
    expect(filterSettings('语言').itemIds).toEqual(['language'])
    expect(filterSettings('language').itemIds).toEqual(['language'])
    expect(filterSettings('标题翻译').itemIds).toEqual([])
    expect(filterSettings('translation title').itemIds).toEqual([])
  })

  it('按关键词分别定位 Agent 插件、离线工具和历史用量', () => {
    expect(filterSettings('已安装插件').itemIds).toEqual(['agent-plugins'])
    expect(filterSettings('ripgrep').itemIds).toEqual(['ripgrep'])
    expect(filterSettings('ccusage').sections).toEqual([
      { id: 'plugins', itemIds: ['ccusage-tool'] },
      { id: 'usage', itemIds: ['ccusage-reports'] },
    ])
    expect(filterSettings('插件').itemIds).toEqual(['agent-plugins', 'ripgrep', 'ccusage-tool'])
    expect(filterSettings('历史用量').sections).toEqual([{ id: 'usage', itemIds: ['ccusage-reports'] }])
  })

  it('设置项按用途归类：显示类在外观，权限在 Agent，启动连接在连接，额度在用量', () => {
    const sectionOf = (id: string) => SETTING_ITEMS.find((item) => item.id === id)?.section
    expect(sectionOf('showTurnDelivery')).toBe('appearance')
    expect(sectionOf('sessionPreviewCount')).toBe('appearance')
    expect(sectionOf('globalAccessModes')).toBe('agents')
    expect(sectionOf('agentInstallSource')).toBe('agents')
    expect(sectionOf('restoreLastTargetOnStartup')).toBe('connections')
    expect(sectionOf('codexQuotaRefreshMinutes')).toBe('usage')
    expect(filterSettings('权限总控').itemIds).toEqual(['globalAccessModes'])
  })

  it('静态说明也参与搜索，组件与索引共用同一份文案', () => {
    expect(filterSettings('npmmirror').itemIds).toEqual(['agentInstallSource'])
    expect(filterSettings('置顶').itemIds).toEqual(['autoArchiveDays'])
    expect(filterSettings('推理摘要').itemIds).toEqual(['chatFontSize'])
    expect(settingText('sessionPreviewCount').description).toContain('显示更多')
    expect(() => settingText('missing')).toThrow()
  })

  it('无匹配时给出空结果', () => {
    const result = filterSettings('完全不存在的关键词')
    expect(result.empty).toBe(true)
    expect(result.sections).toEqual([])
    expect(result.itemIds).toEqual([])
  })
})
