import { DEFAULT_LATER_PRESETS } from '@qn/codex-client'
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
import type { AppSettings } from '../../shared/backendApi'
import { injectAgentPath } from '../mobile/gatewayPolicy'

it('Claude 的三种模式按目标存储，旧偏好、其他 Agent 和无效值不能开启 SDK', () => {
  const initial = sanitizeAppSettings({ agents: { local: {
    claude: { conversationMode: 'chat' }, codex: { terminalView: 'sdk' },
  } } })
  expect(initial.agents.local?.claude?.terminalView).toBeUndefined()
  expect(initial.agents.local?.codex?.terminalView).toBeUndefined()
  let settings = initial
  for (const terminalView of ['chat', 'sdk', 'terminal'] as const) {
    const patch = sanitizeSettingsPatch({ agents: { local: { claude: { terminalView } } } })
    settings = sanitizeAppSettings(mergeAppSettings(settings, patch))
    expect(settings.agents.local?.claude?.terminalView).toBe(terminalView)
  }
  expect(sanitizeAgentPrefs('claude', { terminalView: 'unknown' }).terminalView).toBeUndefined()
})

it('Codex 建议默认关闭，按目标保存并由电脑向手机网关注入', () => {
  const defaults = defaultAppSettings()
  const updated = mergeAppSettings(defaults, { agents: { local: {
    codex: { promptSuggestions: true }, claude: { promptSuggestions: true },
  } } })
  expect(configuredAgentOpen('codex', updated.agents.local!.codex!)).toEqual({ agent: 'codex', codexPromptSuggestions: true, codexBackgroundTasks: true })
  expect(updated.agents.local?.claude?.promptSuggestions).toBeUndefined()
  const request = { targetId: 'local', method: 'codex.open', params: { agent: 'codex', codexPromptSuggestions: true, codexBackgroundTasks: true } }
  expect(injectAgentPath(request, defaults)).toEqual({ ...request, params: { agent: 'codex', codexBackgroundTasks: true } })
  expect(injectAgentPath(request, updated)).toEqual(request)
  const disabled = mergeAppSettings(updated, { agents: { local: { codex: { promptSuggestions: false } } } })
  expect(injectAgentPath(request, disabled)).toEqual({ ...request, params: { agent: 'codex', codexBackgroundTasks: true } })
})

it('Codex 后台任务默认开启，只保存关闭的选择，可重新开启', () => {
  const save = (current: AppSettings, backgroundTasks: boolean) =>
    mergeAppSettings(current, { agents: { local: { codex: { backgroundTasks }, claude: { backgroundTasks } } } })
  const off = save(defaultAppSettings(), false)
  expect(off.agents.local?.codex?.backgroundTasks).toBe(false)
  expect(off.agents.local?.claude?.backgroundTasks).toBeUndefined()
  expect(sanitizeAgentPrefs('codex', JSON.parse(JSON.stringify(off.agents.local!.codex))).backgroundTasks).toBe(false)
  const request = { targetId: 'local', method: 'codex.open', params: { agent: 'codex' } }
  expect(injectAgentPath(request, off)).toEqual(request)
  expect(injectAgentPath(request, save(off, true))).toHaveProperty('params.codexBackgroundTasks', true)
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
        glassTransparency: 40,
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
      theme: 'light',
      material: 'standard',
      glassTransparency: 40,
      ...DEFAULT_FONT_SIZES,
      ...DEFAULT_FONT_FAMILIES,
      fontSizesVersion: FONT_SIZES_VERSION,
    })
    expect(sanitizeAppSettings({ general: { theme: 'sepia' } }).general.theme).toBe('dark')
    expect(sanitizeAppSettings({ general: { material: 'glass', glassTransparency: 0 } }).general).toMatchObject({ material: 'glass', glassTransparency: 0 })
    expect(sanitizeAppSettings({ general: { material: 'mica', glassTransparency: 105 } }).general).toMatchObject({ material: 'standard', glassTransparency: 40 })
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
  it('对话概览卡片默认开启，保存关闭后重新读取仍关闭', () => {
    const saved = mergeAppSettings(defaultAppSettings(), { general: { showTurnDelivery: false } })
    expect(sanitizeAppSettings(JSON.parse(JSON.stringify(saved))).general.showTurnDelivery).toBe(false)
    expect(sanitizeSettingsPatch({ general: { showTurnDelivery: 'false' } })).toEqual({})
    expect(sanitizeAppSettings({}).general.showTurnDelivery).toBe(true)
  })

  it('Agent 查看的图片默认显示，保存关闭后重新读取仍关闭', () => {
    const saved = mergeAppSettings(defaultAppSettings(), { general: { showViewedImages: false } })
    expect(sanitizeAppSettings(JSON.parse(JSON.stringify(saved))).general.showViewedImages).toBe(false)
    expect(sanitizeSettingsPatch({ general: { showViewedImages: 'false' } })).toEqual({})
    expect(sanitizeAppSettings({}).general.showViewedImages).toBe(true)
    expect(sanitizeAppSettings(mergeAppSettings(defaultAppSettings(), sanitizeSettingsPatch({ general: { inlineHtml: false } }))).general.inlineHtml).toBe(false)
  })

  it('稍后处理默认不显示，保存开启后重新读取仍开启', () => {
    expect(sanitizeAppSettings({}).general.showLater).toBe(false)
    const saved = mergeAppSettings(defaultAppSettings(), { general: { showLater: true } })
    expect(sanitizeAppSettings(JSON.parse(JSON.stringify(saved))).general.showLater).toBe(true)
    expect(sanitizeSettingsPatch({ general: { showLater: 'true' } })).toEqual({})
  })

  it('稍后处理的时间选项整份替换，丢弃无效项，恢复默认后不再写入', () => {
    const presets = [{ kind: 'at', day: 'monday', time: '09:30' }, { kind: 'after', minutes: 30 }, { kind: 'after', minutes: 0 }, { kind: 'at', day: 'monday', time: '25:00' }]
    const saved = mergeAppSettings(defaultAppSettings(), sanitizeSettingsPatch({ general: { laterPresets: presets } }))
    expect(sanitizeAppSettings(JSON.parse(JSON.stringify(saved))).general.laterPresets).toEqual([presets[1], presets[0]])
    expect(mergeAppSettings(saved, { general: { laterPresets: [] } }).general.laterPresets).toEqual([])
    expect(mergeAppSettings(saved, { general: { laterPresets: [...DEFAULT_LATER_PRESETS] } }).general).not.toHaveProperty('laterPresets')
    expect(sanitizeSettingsPatch({ general: { laterPresets: 'x' } })).toEqual({})
  })

  it('资源占用默认显示、每 5 秒采样，间隔只接受 3～10 秒', () => {
    expect(sanitizeAppSettings({}).general).toMatchObject({ showResourceMetrics: true, resourceRefreshSeconds: 5 })
    const saved = mergeAppSettings(defaultAppSettings(), { general: { showResourceMetrics: false, resourceRefreshSeconds: 10 } })
    expect(sanitizeAppSettings(JSON.parse(JSON.stringify(saved))).general).toMatchObject({ showResourceMetrics: false, resourceRefreshSeconds: 10 })
    expect(sanitizeSettingsPatch({ general: { resourceRefreshSeconds: 2 } })).toEqual({})
    expect(sanitizeSettingsPatch({ general: { resourceRefreshSeconds: 11 } })).toEqual({})
    expect(sanitizeSettingsPatch({ general: { resourceRefreshSeconds: 4.5, showResourceMetrics: 'no' } })).toEqual({})
    expect(sanitizeAppSettings({ general: { resourceRefreshSeconds: 60 } }).general.resourceRefreshSeconds).toBe(5)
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
      globalAccessModes: { codex: 'auto', claude: 'default' },
      density: 'compact',
      theme: 'dark',
      material: 'standard',
      glassTransparency: 40,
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

describe('终端快捷键栏', () => {
  const bar = {
    keys: [{ id: 'a', name: '压缩', text: '/compact', enter: true, shortcut: 'Ctrl+Alt+1' }],
    hidden: ['a'],
    collapsed: false,
  }

  it('默认省略字段，落盘数据过滤坏键并保留有效隐藏项', () => {
    expect(defaultAppSettings().terminalShortcuts).toBeUndefined()
    const settings = sanitizeAppSettings({ terminalShortcuts: {
      keys: [bar.keys[0], { id: 'bad', text: 'a\nb' }, { ...bar.keys[0], id: 'a' }, { id: 'c', name: 'x', text: 'ls', shortcut: 'Ctrl+C' }],
      hidden: ['a', 'missing', 'a'], collapsed: 'yes', extra: 1,
    } })
    expect(settings.terminalShortcuts).toEqual({
      keys: [bar.keys[0], { id: 'c', name: 'x', text: 'ls', enter: true, shortcut: '' }],
      hidden: ['a'], collapsed: false,
    })
    expect(sanitizeAppSettings({ terminalShortcuts: { keys: [], hidden: [], collapsed: false } }).terminalShortcuts).toBeUndefined()
    expect(sanitizeAppSettings({ terminalShortcuts: { keys: [], hidden: [], collapsed: true } }).terminalShortcuts)
      .toEqual({ keys: [], hidden: [], collapsed: true })
  })

  it('补丁整份替换，默认空栏可清空，非法补丁保持原值', () => {
    const first = mergeAppSettings(defaultAppSettings(), { terminalShortcuts: bar })
    expect(first.terminalShortcuts).toEqual(bar)
    expect(JSON.parse(JSON.stringify(first)).terminalShortcuts.keys[0].shortcut).toBe('Ctrl+Alt+1')
    const empty = { keys: [], hidden: [], collapsed: false }
    expect(sanitizeSettingsPatch({ terminalShortcuts: empty }).terminalShortcuts).toEqual(empty)
    expect(mergeAppSettings(first, { terminalShortcuts: empty }).terminalShortcuts).toBeUndefined()
    expect(sanitizeSettingsPatch({ terminalShortcuts: 'bad' } as never).terminalShortcuts).toBeUndefined()
    expect(mergeAppSettings(first, { terminalShortcuts: 'bad' } as never).terminalShortcuts).toEqual(bar)
    expect(mergeAppSettings(first, {}).terminalShortcuts).toEqual(bar)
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

describe('terminalGpuAcceleration', () => {
  it('缺省即自动，默认设置与落盘形状都不写字段', () => {
    expect(defaultAppSettings().general.terminalGpuAcceleration).toBeUndefined()
    expect('terminalGpuAcceleration' in defaultAppSettings().general).toBe(false)
    expect(sanitizeAppSettings({ general: { terminalGpuAcceleration: 'auto' } })).toEqual(defaultAppSettings())
    expect(JSON.stringify(defaultAppSettings())).not.toContain('terminalGpuAcceleration')
  })

  it.each(['on', 'off'] as const)('%s 可以保存并读回', (mode) => {
    const saved = mergeAppSettings(defaultAppSettings(), { general: { terminalGpuAcceleration: mode } })
    expect(saved.general.terminalGpuAcceleration).toBe(mode)
    expect(JSON.stringify(saved)).toContain(`"terminalGpuAcceleration":"${mode}"`)
    // 模拟落盘后重新读取，字段仍保留。
    const reread = sanitizeAppSettings(JSON.parse(JSON.stringify(saved)))
    expect(reread.general.terminalGpuAcceleration).toBe(mode)
    expect(reread).toEqual(saved)
  })

  it('补丁里的 auto 清掉已存的开或关', () => {
    expect(sanitizeSettingsPatch({ general: { terminalGpuAcceleration: 'auto' } }))
      .toEqual({ general: { terminalGpuAcceleration: 'auto' } })
    for (const mode of ['on', 'off'] as const) {
      const forced = mergeAppSettings(defaultAppSettings(), { general: { terminalGpuAcceleration: mode } })
      const reverted = mergeAppSettings(forced, { general: { terminalGpuAcceleration: 'auto' } })
      expect(reverted.general.terminalGpuAcceleration).toBeUndefined()
      expect('terminalGpuAcceleration' in reverted.general).toBe(false)
      expect(JSON.stringify(reverted)).not.toContain('terminalGpuAcceleration')
    }
  })

  it('非法值被丢弃，且不会覆盖已保存的开', () => {
    const forced = mergeAppSettings(defaultAppSettings(), { general: { terminalGpuAcceleration: 'on' } })
    for (const value of ['turbo', 'AUTO', 1, null, undefined, {}]) {
      expect(sanitizeSettingsPatch({ general: { terminalGpuAcceleration: value } })).toEqual({})
      expect(sanitizeAppSettings({ general: { terminalGpuAcceleration: value } }).general.terminalGpuAcceleration).toBeUndefined()
      expect(mergeAppSettings(forced, { general: { terminalGpuAcceleration: value } } as never).general.terminalGpuAcceleration).toBe('on')
    }
  })
})

it('切回普通终端并关闭预热后，重新加载仍保留选择', () => {
  const updated = mergeAppSettings(defaultAppSettings(), sanitizeSettingsPatch({
    agents: { local: { claude: { terminalView: 'chat' }, codex: { terminalView: 'chat' } } },
  }))
  expect(updated.agents.local?.claude?.terminalView).toBe('chat')
  expect(updated.agents.local?.codex?.terminalView).toBeUndefined()
  const changed = mergeAppSettings(updated, sanitizeSettingsPatch({
    agents: { local: { claude: { terminalView: 'terminal' } } },
    terminalPrewarm: { local: false, remote: true, invalid: 'false' },
  }))
  const restored = sanitizeAppSettings(JSON.parse(JSON.stringify(changed)))
  expect(restored.agents.local?.claude?.terminalView).toBe('terminal')
  expect(restored.terminalPrewarm).toEqual({ local: false, remote: true })
})
