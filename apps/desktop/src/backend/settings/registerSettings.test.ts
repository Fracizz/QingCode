import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings } from '../../shared/backendApi'
import { DEFAULT_FONT_SIZES, FONT_SIZES_VERSION } from '../../shared/fontSizes'
import { DEFAULT_FONT_FAMILIES } from '../../shared/fontFamilies'
import { backendConfig } from '../config'
import { detectDisplayServer } from '../displayServer'
import { registerSettingsMethods } from '../registerSettings'
import { BackendRouter, RouterError } from '../router'

let userData = ''
let originalUserData = ''
let originalVersion = ''

beforeEach(async () => {
  userData = await mkdtemp(join(tmpdir(), 'qn-register-settings-'))
  originalUserData = backendConfig.userData
  originalVersion = backendConfig.appVersion
  backendConfig.userData = userData
  backendConfig.appVersion = '9.8.7'
})

afterEach(async () => {
  backendConfig.userData = originalUserData
  backendConfig.appVersion = originalVersion
  await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

const router = (): BackendRouter => {
  const instance = new BackendRouter()
  registerSettingsMethods(instance, async () => {
    const usage = { cpu: null, memory: 1, processes: 1 }
    return { main: usage, renderer: usage, other: usage }
  })
  return instance
}

describe('registerSettingsMethods', () => {
  it('app.metrics 转交 main 取得的汇总', async () => {
    const result = await router().invoke('app.metrics', undefined) as { main: unknown }
    expect(result.main).toEqual({ cpu: null, memory: 1, processes: 1 })
  })

  it('settings.get 返回默认值，app.info 带回应用版本', async () => {
    const instance = router()
    expect(await instance.invoke('settings.get', undefined)).toEqual({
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
        glassTransparency: 80,
        ...DEFAULT_FONT_SIZES,
        ...DEFAULT_FONT_FAMILIES,
        fontSizesVersion: FONT_SIZES_VERSION,
      },
      agents: {},
      defaultAgents: {},
    })
    // 不同主机上的图形会话变量不同，按同一纯函数算出期望值。
    const displayServer = detectDisplayServer(process.platform, process.env)
    expect(await instance.invoke('app.info', undefined)).toEqual({
      name: 'QingCode',
      version: '9.8.7',
      ...(displayServer ? { displayServer } : {}),
    })
  })

  it('app.info 仅在 Linux 图形会话里填写 displayServer', async () => {
    const instance = router()
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    try {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
      vi.stubEnv('XDG_SESSION_TYPE', 'x11')
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0')
      vi.stubEnv('DISPLAY', ':0')
      expect(await instance.invoke('app.info', undefined)).toEqual({
        name: 'QingCode',
        version: '9.8.7',
        displayServer: 'wayland',
      })
      vi.stubEnv('WAYLAND_DISPLAY', '')
      expect(await instance.invoke('app.info', undefined)).toEqual({
        name: 'QingCode',
        version: '9.8.7',
        displayServer: 'x11',
      })
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0')
      expect(await instance.invoke('app.info', undefined)).toEqual({
        name: 'QingCode',
        version: '9.8.7',
      })
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform)
      vi.unstubAllEnvs()
    }
  })

  it.each(['ctrlEnter', 'ctrlEnterNewline'] as const)('settings.save 深合并、白名单过滤并原子落盘（%s）', async (sendKey) => {
    const instance = router()
    const events: unknown[] = []
    instance.onEmit((name, payload) => events.push({ name, payload }))
    const first = (await instance.invoke('settings.save', {
      general: { sendKey, restoreLastTargetOnStartup: true, globalAccessModes: { codex: 'auto' } },
      agents: { local: { codex: { enabled: false, path: 'C:\\bin\\codex.exe' } } },
    })) as AppSettings
    expect(first.general).toMatchObject({ sendKey, restoreLastTargetOnStartup: true, density: 'comfortable' })
    expect(first.agents.local?.codex).toEqual({ enabled: false, path: 'C:\\bin\\codex.exe' })

    const second = (await instance.invoke('settings.save', {
      general: { density: 'compact', chatNotifications: true, autoArchiveDays: 90, theme: 'light', accentColor: 'pink' },
      agents: { local: { codex: { path: 'D:\\codex.exe' } }, 'ssh-1': { pi: { enabled: true } } },
    })) as AppSettings
    expect(second.general.sendKey).toBe(sendKey)
    expect(second.general.restoreLastTargetOnStartup).toBe(true)
    expect(second.general.density).toBe('compact')
    expect(second.agents.local?.codex).toEqual({ enabled: false, path: 'D:\\codex.exe' })
    expect(second.agents['ssh-1']?.pi).toEqual({ enabled: true })
    expect(JSON.stringify(second)).not.toContain('accentColor')

    expect(await instance.invoke('settings.get', undefined)).toEqual(second)
    const text = await readFile(join(userData, 'settings.json'), 'utf8')
    expect(JSON.parse(text)).toMatchObject({ general: { density: 'compact', chatNotifications: true, autoArchiveDays: 90, theme: 'light' } })
    expect(events).toEqual([
      { name: 'settings.access', payload: { globalAccessModes: { codex: 'auto', claude: 'default' } } },
      { name: 'settings.defaultAgents', payload: {} },
      { name: 'settings.defaultAgents', payload: {} },
    ])
  })

  it('并发保存字体和字号时合并有效设置，字体可恢复默认', async () => {
    const instance = router()
    await Promise.all([
      instance.invoke('settings.save', { general: { uiFontSize: 20, sidebarFontSize: 18, projectFontSize: 20, projectFontFamily: ' 微软雅黑 ' } }),
      instance.invoke('settings.save', { general: { uiFontSize: 21, sessionFontSize: 16, projectFontSize: 25, sessionFontFamily: 'Arial', sidebarFontFamily: 42 } }),
    ])
    const saved = {
      ...DEFAULT_FONT_SIZES,
      ...DEFAULT_FONT_FAMILIES,
      uiFontSize: 20, sidebarFontSize: 18, projectFontSize: 20, sessionFontSize: 16,
      projectFontFamily: '微软雅黑', sessionFontFamily: 'Arial',
    }
    expect(await instance.invoke('settings.get', undefined)).toMatchObject({ general: saved })
    expect(JSON.parse(await readFile(join(userData, 'settings.json'), 'utf8'))).toMatchObject({ general: saved })
    expect(await instance.invoke('settings.save', { general: { projectFontFamily: '' } }))
      .toMatchObject({ general: { ...saved, projectFontFamily: '' } })
  })

  it('把旧权限总控迁移到两个 Agent，并发修改分别保存', async () => {
    await writeFile(join(userData, 'settings.json'), '{"general":{"globalAccessMode":"auto"}}')
    const instance = router()
    expect(await instance.invoke('settings.get', undefined)).toMatchObject({
      general: { globalAccessModes: { codex: 'auto', claude: 'auto' } },
    })
    await Promise.all([
      instance.invoke('settings.save', { general: { globalAccessModes: { codex: 'default' } } }),
      instance.invoke('settings.save', { general: { globalAccessModes: { claude: 'fullAccess', pi: 'auto' } } }),
    ])
    const saved = JSON.parse(await readFile(join(userData, 'settings.json'), 'utf8'))
    expect(saved.general.globalAccessModes).toEqual({ codex: 'default', claude: 'fullAccess' })
    expect(saved.general).not.toHaveProperty('globalAccessMode')
  })

  it('对话预览默认 10 条，仅保存 1 到 20 的整数', async () => {
    const instance = router()
    expect(await instance.invoke('settings.get', undefined)).toMatchObject({ general: { sessionPreviewCount: 10 } })
    for (const count of [1, 20]) {
      expect(await instance.invoke('settings.save', { general: { sessionPreviewCount: count } }))
        .toMatchObject({ general: { sessionPreviewCount: count } })
    }
    for (const invalid of [0, 21, 5.5, '5']) {
      expect(await instance.invoke('settings.save', { general: { sessionPreviewCount: invalid } }))
        .toMatchObject({ general: { sessionPreviewCount: 20 } })
    }
    expect(JSON.parse(await readFile(join(userData, 'settings.json'), 'utf8')))
      .toMatchObject({ general: { sessionPreviewCount: 20 } })
  })

  it('旧设置使用 30 分钟，额度刷新档位保存到桌面的设置文件', async () => {
    const path = join(userData, 'settings.json')
    await writeFile(path, '{"general":{"sendKey":"ctrlEnter"}}')
    const instance = router()
    expect(await instance.invoke('settings.get', undefined)).toMatchObject({ general: { codexQuotaRefreshMinutes: 30 } })
    for (const minutes of [5, 360, 4, 361, '5']) {
      const expected = minutes === 5 ? 5 : 360
      expect(await instance.invoke('settings.save', { general: { codexQuotaRefreshMinutes: minutes } }))
        .toMatchObject({ general: { codexQuotaRefreshMinutes: expected, sendKey: 'ctrlEnter' } })
    }
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ general: { codexQuotaRefreshMinutes: 360 } })
  })

  it('非对象补丁给出 invalid_params，且不改动已存设置', async () => {
    const instance = router()
    await instance.invoke('settings.save', { defaultAgents: { local: 'pi' } })
    await expect(instance.invoke('settings.save', 42)).rejects.toBeInstanceOf(RouterError)
    try {
      await instance.invoke('settings.save', null)
      expect.unreachable('应当抛错')
    } catch (err) {
      expect((err as RouterError).code).toBe('invalid_params')
    }
    const stored = (await instance.invoke('settings.get', undefined)) as AppSettings
    expect(stored.defaultAgents).toEqual({ local: 'pi' })
  })

  it('迁移旧值后可独立保存和清除各目标的默认 Agent', async () => {
    const instance = router()
    await writeFile(join(userData, 'settings.json'), '{"general":{"defaultAgent":"claude"}}')
    expect(await instance.invoke('settings.get', undefined)).toMatchObject({ defaultAgents: { local: 'claude' } })
    const events: string[] = []
    instance.onEmit((name) => events.push(name))
    await Promise.all([
      instance.invoke('settings.save', { defaultAgents: JSON.parse('{"ssh-1":"pi","bad":"other","__proto__":"claude"}') }),
      instance.invoke('settings.save', { defaultAgents: { 'ssh-2': 'codex' } }),
    ])
    expect((await instance.invoke('settings.get', undefined) as AppSettings).defaultAgents)
      .toEqual({ local: 'claude', 'ssh-1': 'pi', 'ssh-2': 'codex' })
    await instance.invoke('settings.save', { defaultAgents: { local: null, 'ssh-1': null } })
    expect((await instance.invoke('settings.get', undefined) as AppSettings).defaultAgents).toEqual({ 'ssh-2': 'codex' })
    expect(JSON.parse(await readFile(join(userData, 'settings.json'), 'utf8')).defaultAgents).toEqual({ 'ssh-2': 'codex' })
    expect(events).toEqual(Array(3).fill('settings.defaultAgents'))
  })

  it('终端快捷键栏保存后通知手机刷新，清空时字段从设置文件移除', async () => {
    const instance = router()
    const events: string[] = []
    instance.onEmit((name) => events.push(name))
    const bar = { keys: [{ id: 'a', name: '', text: 'git status', enter: true, shortcut: 'Ctrl+Alt+1' }], hidden: [], collapsed: false }
    const saved = (await instance.invoke('settings.save', { terminalShortcuts: bar })) as AppSettings
    expect(saved.terminalShortcuts).toEqual(bar)
    expect(JSON.parse(await readFile(join(userData, 'settings.json'), 'utf8')).terminalShortcuts).toEqual(bar)
    await instance.invoke('settings.save', { terminalShortcuts: bar })
    expect(events).toEqual(['settings.defaultAgents'])
    await instance.invoke('settings.save', { terminalShortcuts: { keys: [], hidden: [], collapsed: false } })
    expect(events).toEqual(['settings.defaultAgents', 'settings.defaultAgents'])
    const stored = JSON.parse(await readFile(join(userData, 'settings.json'), 'utf8'))
    expect(stored).not.toHaveProperty('terminalShortcuts')
    expect((await instance.invoke('settings.get', undefined) as AppSettings).terminalShortcuts).toBeUndefined()
  })

  it('隐藏模型更新使手机设置失效，重复保存同一配置只通知一次', async () => {
    const instance = router()
    const events: string[] = []
    instance.onEmit((name) => events.push(name))
    const patch = { general: { hiddenModels: { codex: ['gpt-5'] } } }
    await instance.invoke('settings.save', patch)
    await instance.invoke('settings.save', patch)
    expect(events).toEqual(['settings.defaultAgents'])
  })
})
