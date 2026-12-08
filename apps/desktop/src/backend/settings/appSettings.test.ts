import { describe, expect, it } from 'vitest'
import { DEFAULT_FONT_SIZES, FONT_SIZES_VERSION } from '../../shared/fontSizes'
import { DEFAULT_FONT_FAMILIES } from '../../shared/fontFamilies'
import {
  defaultAppSettings,
  isSettingsAgent,
  isSettingsDensity,
  isSettingsSendKey,
  mergeAppSettings,
  sanitizeAgentPrefs,
  sanitizeAppSettings,
  sanitizeSettingsPatch,
} from './appSettings'
import { configuredAgentOpen } from '../../shared/agentOpenConfig'
import { injectAgentPath } from '../mobile/gatewayPolicy'

it('Codex 建议默认关闭，按目标保存并由电脑向手机网关注入', () => {
  const defaults = defaultAppSettings()
  const updated = mergeAppSettings(defaults, { agents: { local: {
    codex: { promptSuggestions: true }, claude: { promptSuggestions: true },
  } } })
  expect(configuredAgentOpen('codex', updated.agents.local!.codex!)).toEqual({ agent: 'codex', codexPromptSuggestions: true })
  expect(updated.agents.local?.claude?.promptSuggestions).toBeUndefined()
  const request = { targetId: 'local', method: 'codex.open', params: { agent: 'codex', codexPromptSuggestions: true } }
  expect(injectAgentPath(request, defaults)).toEqual({ ...request, params: { agent: 'codex' } })
  expect(injectAgentPath(request, updated)).toEqual(request)
  const disabled = mergeAppSettings(updated, { agents: { local: { codex: { promptSuggestions: false } } } })
  expect(injectAgentPath(request, disabled)).toEqual({ ...request, params: { agent: 'codex' } })
})

it('按目标和 Agent 保存默认对话方式，只存与默认不同的值', () => {
  const updated = mergeAppSettings(defaultAppSettings(), { agents: { local: {
    claude: { conversationMode: 'chat' }, codex: { conversationMode: 'terminal' }, pi: { conversationMode: 'chat' },
  } } })
  // Claude 默认终端，Codex 与 pi 默认对话。
  expect(updated.agents.local?.claude?.conversationMode).toBe('chat')
  expect(updated.agents.local?.codex?.conversationMode).toBe('terminal')
  expect(updated.agents.local?.pi?.conversationMode).toBeUndefined()
  expect(sanitizeAgentPrefs('pi', { conversationMode: 'shell' }).conversationMode).toBeUndefined()
  expect(sanitizeSettingsPatch({ agents: { local: { pi: { conversationMode: 'nope' } } } }).agents).toBeUndefined()
  const reverted = mergeAppSettings(updated, { agents: { local: { claude: { conversationMode: 'terminal' } } } })
  expect(reverted.agents.local?.claude?.conversationMode).toBeUndefined()
})

it('按目标保存预设并过滤不支持的权限或额外字段', () => {
  const preset = { id: 'review', name: ' 审查 ', agent: 'claude', model: 'sonnet', effort: 'high', accessMode: 'plan' } as const
  const first = mergeAppSettings(defaultAppSettings(), sanitizeSettingsPatch({
    agentPresets: { local: [{ ...preset, configDir: '/private' }, { ...preset, id: 'invalid', agent: 'pi' }] },
  }))
  expect(first.agentPresets).toEqual({ local: [{ ...preset, name: '审查' }] })
  const second = mergeAppSettings(first, { agentPresets: { other: [{ ...preset, agent: 'codex', accessMode: 'default' }] } })
  expect(Object.keys(second.agentPresets ?? {})).toEqual(['local', 'other'])
  const cleared = mergeAppSettings(second, { agentPresets: { local: [] } })
  expect(Object.keys(cleared.agentPresets ?? {})).toEqual(['other'])
})

describe('defaultAppSettings', () => {
  it('给出完整的默认形状，每次返回独立对象', () => {
    const first = defaultAppSettings()
    expect(first).toEqual({
      general: {
        sendKey: 'enter',
        restoreLastTargetOnStartup: false,
        autoArchiveDays: 0,
        sessionPreviewCount: 10,
        codexQuotaRefreshMinutes: 30,
        showTurnDelivery: true,
        keepAwake: true,
        globalAccessModes: { codex: 'default', claude: 'default' },
        density: 'comfortable',
        theme: 'dark',
        ...DEFAULT_FONT_SIZES,
        ...DEFAULT_FONT_FAMILIES,
        fontSizesVersion: FONT_SIZES_VERSION,
      },
      agents: {},
      defaultAgents: {},
    })
    first.general.sendKey = 'ctrlEnter'
    expect(defaultAppSettings().general.sendKey).toBe('enter')
  })

  it('枚举校验只放行列出的值', () => {
    expect(isSettingsSendKey('ctrlEnter')).toBe(true)
    expect(isSettingsSendKey('shiftEnter')).toBe(false)
    expect(isSettingsDensity('compact')).toBe(true)
    expect(isSettingsDensity('dense')).toBe(false)
    expect(isSettingsAgent('pi')).toBe(true)
    expect(isSettingsAgent('unknown')).toBe(false)
  })
})

describe('sanitizeAppSettings', () => {
  it('损坏/非对象输入回退默认值', () => {
    expect(sanitizeAppSettings(null)).toEqual(defaultAppSettings())
    expect(sanitizeAppSettings('oops')).toEqual(defaultAppSettings())
    expect(sanitizeAppSettings({ general: 1, agents: [] })).toEqual(defaultAppSettings())
  })

  it('丢弃未知字段、非法值回退、路径去掉首尾空白', () => {
    const result = sanitizeAppSettings({
      general: {
        sendKey: 'ctrlEnter',
        autoConnectLast: true,
        restoreLastTargetOnStartup: 'yes',
        defaultAgent: 'pi',
        globalAccessMode: 'bypassPermissions',
        density: 'compact',
        theme: 'light',
        unknown: 1,
      },
      agents: {
        local: {
          codex: { enabled: false, path: '  C:\\bin\\codex.exe  ', configDir: ' D:\\codex-home ', junk: 1 },
          claude: { enabled: true, configDir: 'D:\\claude-home' },
          pi: { enabled: true, configDir: 'D:\\should-be-dropped', path: '/usr/bin/pi' },
          other: { enabled: true },
        },
        'ssh-1': null,
      },
    })
    expect(result.general).toEqual({
      sendKey: 'ctrlEnter',
      restoreLastTargetOnStartup: false,
      autoArchiveDays: 0,
      sessionPreviewCount: 10,
      codexQuotaRefreshMinutes: 30,
      showTurnDelivery: true,
      keepAwake: true,
      globalAccessModes: { codex: 'default', claude: 'default' },
      density: 'compact',
      theme: 'light',
      ...DEFAULT_FONT_SIZES,
      ...DEFAULT_FONT_FAMILIES,
      fontSizesVersion: FONT_SIZES_VERSION,
    })
    expect(sanitizeAppSettings({ general: { theme: 'sepia' } }).general.theme).toBe('dark')
    expect(result.defaultAgents).toEqual({ local: 'pi' })
    expect(result.agents.local).toEqual({
      codex: { enabled: false, path: 'C:\\bin\\codex.exe', configDir: 'D:\\codex-home' },
      claude: { enabled: true, configDir: 'D:\\claude-home' },
      pi: { enabled: true, path: '/usr/bin/pi' },
    })
    expect(JSON.stringify(result)).not.toContain('should-be-dropped')
    expect(JSON.stringify(result)).not.toContain('junk')
    expect(result.agents['ssh-1']).toBeUndefined()
  })

  it('跳过原型污染键，且不与输入共享引用', () => {
    const raw = JSON.parse(
      '{"agents":{"__proto__":{"codex":{"enabled":false}},"constructor":{"claude":{"enabled":false}}}}',
    ) as unknown
    const result = sanitizeAppSettings(raw)
    expect(result.agents['__proto__']).toBeUndefined()
    expect(result.agents['constructor']).toBeUndefined()
    expect(({} as Record<string, unknown>).enabled).toBeUndefined()
    const source = { agents: { local: { codex: { enabled: false, path: '/bin/codex' } } } }
    const copy = sanitizeAppSettings(source)
    source.agents.local.codex!.enabled = true
    expect(copy.agents.local?.codex?.enabled).toBe(false)
    expect(sanitizeAgentPrefs('pi', { configDir: '/x' })).toEqual({ enabled: true })
  })
})

describe('sanitizeSettingsPatch', () => {
  it('只保留白名单字段，空字符串用于清空路径', () => {
    const patch = sanitizeSettingsPatch({
      general: { sendKey: 'ctrlEnter', density: 'bogus', theme: 'gray' },
      agents: {
        local: {
          codex: { enabled: false, path: '', configDir: '  D:\\home  ', extra: 1 },
          pi: { enabled: true, configDir: 'ignored' },
          nope: { enabled: true },
        },
      },
      extra: true,
    })
    expect(patch).toEqual({
      general: { sendKey: 'ctrlEnter', theme: 'gray' },
      agents: {
        local: {
          codex: { enabled: false, path: '', configDir: 'D:\\home' },
          pi: { enabled: true },
        },
      },
    })
  })

  it('非对象或含无效字段的补丁收敛为空对象', () => {
    expect(sanitizeSettingsPatch(undefined)).toEqual({})
    expect(sanitizeSettingsPatch([])).toEqual({})
    expect(sanitizeSettingsPatch({ general: { sendKey: 1 }, agents: { __proto__: { codex: { enabled: false } } } })).toEqual({})
  })
})

describe('mergeAppSettings', () => {
  it('本轮交付卡片默认开启，保存关闭后重新读取仍关闭', () => {
    const saved = mergeAppSettings(defaultAppSettings(), { general: { showTurnDelivery: false } })
    expect(sanitizeAppSettings(JSON.parse(JSON.stringify(saved))).general.showTurnDelivery).toBe(false)
    expect(sanitizeSettingsPatch({ general: { showTurnDelivery: 'false' } })).toEqual({})
    expect(sanitizeAppSettings({}).general.showTurnDelivery).toBe(true)
  })

  it('保存有效的归档期限并忽略非法补丁', () => {
    const enabled = mergeAppSettings(defaultAppSettings(), { general: { autoArchiveDays: 90 } })
    expect(enabled.general.autoArchiveDays).toBe(90)
    expect(sanitizeSettingsPatch({ general: { autoArchiveDays: '90' } })).toEqual({})
    expect(mergeAppSettings(enabled, { general: { autoArchiveDays: 0 } }).general.autoArchiveDays).toBe(0)
  })

  it('general 与 agent 偏好分别深合并，不覆盖未提交的字段', () => {
    const current = sanitizeAppSettings({
      general: { sendKey: 'enter', restoreLastTargetOnStartup: true, defaultAgent: 'claude', density: 'comfortable' },
      agents: {
        local: { codex: { enabled: false, path: 'C:\\codex.exe', configDir: 'C:\\cfg' } },
        'ssh-1': { claude: { enabled: true, path: '/opt/claude' } },
      },
    })
    const next = mergeAppSettings(current, {
      general: { density: 'compact', globalAccessModes: { codex: 'auto' } },
      agents: {
        local: { codex: { path: 'D:\\new\\codex.exe' } },
        'ssh-2': { pi: { enabled: true } },
      },
    })
    expect(next.general).toEqual({
      sendKey: 'enter',
      restoreLastTargetOnStartup: true,
      autoArchiveDays: 0,
      sessionPreviewCount: 10,
      codexQuotaRefreshMinutes: 30,
      showTurnDelivery: true,
      keepAwake: true,
      globalAccessModes: { codex: 'auto', claude: 'default' },
      density: 'compact',
      theme: 'dark',
      ...DEFAULT_FONT_SIZES,
      ...DEFAULT_FONT_FAMILIES,
      fontSizesVersion: FONT_SIZES_VERSION,
    })
    expect(next.agents.local?.codex).toEqual({
      enabled: false,
      path: 'D:\\new\\codex.exe',
      configDir: 'C:\\cfg',
    })
    expect(next.agents['ssh-1']?.claude).toEqual({ enabled: true, path: '/opt/claude' })
    expect(next.agents['ssh-2']?.pi).toEqual({ enabled: true })
    expect(next.defaultAgents).toEqual({ local: 'claude' })
    // 原对象不被改动（乐观更新失败时可安全回滚）。
    expect(current.general.density).toBe('comfortable')
    expect(current.agents.local?.codex?.path).toBe('C:\\codex.exe')
  })

  it('空字符串清空路径；未知字段与 pi 的 configDir 不落盘', () => {
    const current = sanitizeAppSettings({
      agents: { local: { codex: { enabled: false, path: 'C:\\codex.exe' }, pi: { enabled: true } } },
    })
    const next = mergeAppSettings(current, {
      agents: {
        local: {
          codex: { path: '' },
          pi: { configDir: 'C:\\pi-home', unknown: 1 },
        },
      },
    } as never)
    expect(next.agents.local?.codex).toEqual({ enabled: false })
    expect(next.agents.local?.pi).toEqual({ enabled: true })
  })

  it('合并不合法补丁时保持原值', () => {
    const current = defaultAppSettings()
    expect(mergeAppSettings(current, { general: { sendKey: 'bad' } } as never)).toEqual(defaultAppSettings())
    expect(mergeAppSettings(current, {})).toEqual(defaultAppSettings())
  })

  it('字号独立保存，旧设置和无效字号使用默认值', () => {
    const current = sanitizeAppSettings({ general: { chatFontSize: 18, composerFontSize: -1 } })
    expect(current.general).toMatchObject({ ...DEFAULT_FONT_SIZES, chatFontSize: 18 })
    const next = mergeAppSettings(current, {
      general: { editorFontSize: 16, chatFontSize: 100 },
    })
    expect(next.general).toMatchObject({ ...DEFAULT_FONT_SIZES, chatFontSize: 18, editorFontSize: 16 })
  })
})

describe('hiddenModels', () => {
  it('默认不写字段，按 Agent 合并补丁，空数组清空', () => {
    expect(defaultAppSettings().general.hiddenModels).toBeUndefined()
    const first = mergeAppSettings(defaultAppSettings(), { general: { hiddenModels: { claude: ['default'] } } })
    expect(first.general.hiddenModels).toEqual({ claude: ['default'] })
    const second = mergeAppSettings(first, { general: { hiddenModels: { codex: ['gpt-5'] } } })
    expect(second.general.hiddenModels).toEqual({ claude: ['default'], codex: ['gpt-5'] })
    const cleared = mergeAppSettings(second, { general: { hiddenModels: { claude: [], codex: [] } } })
    expect('hiddenModels' in cleared.general).toBe(false)
  })

  it('落盘数据里的坏名单被丢弃', () => {
    const settings = sanitizeAppSettings({ general: { hiddenModels: { claude: [1, '', 'haiku'], gpt: ['x'] } } })
    expect(settings.general.hiddenModels).toEqual({ claude: ['haiku'] })
  })
})
