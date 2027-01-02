import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings, AppSettingsPatch } from '../../../../shared/backendApi'
import { DEFAULT_FONT_SIZES } from '../../../../shared/fontSizes'
import { BackendCallError } from '../../lib/backend'
import { defaultAppSettings, mergeAppSettings, sanitizeAppSettings } from './settingsModel'
import { applyDensity, useSettings } from './settingsStore'

const { callMock, setAttribute, setProperty } = vi.hoisted(() => ({
  callMock: vi.fn(),
  setAttribute: vi.fn(),
  setProperty: vi.fn(),
}))

vi.mock('../../lib/backend', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, call: callMock }
})

const APP_INFO = { name: 'QingCode', version: '1.2.3' }
let stored: AppSettings

const fakeBackend = (): void => {
  callMock.mockImplementation(async (method: string, params?: unknown) => {
    switch (method) {
      case 'settings.get':
        return stored
      case 'app.info':
        return APP_INFO
      case 'settings.save': {
        stored = mergeAppSettings(stored, (params ?? {}) as AppSettingsPatch)
        return stored
      }
      default:
        throw new Error(`未知方法 ${method}`)
    }
  })
}

beforeEach(() => {
  stored = defaultAppSettings()
  callMock.mockReset()
  setAttribute.mockReset()
  setProperty.mockReset()
  fakeBackend()
  vi.stubGlobal('document', { documentElement: { setAttribute, style: { setProperty } } })
  useSettings.setState({
    settings: defaultAppSettings(),
    appInfo: null,
    loaded: false,
    loading: false,
    saving: false,
    error: null,
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('settingsStore', () => {
  it('load 读取设置与应用信息，并写入密度 token 钩子', async () => {
    stored = mergeAppSettings(stored, {
      general: { density: 'compact', chatFontSize: 18, sidebarFontSize: 17, projectFontSize: 20, sessionFontSize: 22, chatFontFamily: 'Noto Sans CJK SC' },
    })
    await useSettings.getState().load()
    const state = useSettings.getState()
    expect(state.loaded).toBe(true)
    expect(state.appInfo).toEqual(APP_INFO)
    expect(state.settings.general.density).toBe('compact')
    expect(state.error).toBeNull()
    expect(setAttribute).toHaveBeenCalledWith('data-density', 'compact')
    expect(setAttribute).toHaveBeenCalledWith('data-theme', 'dark')
    expect(setProperty).toHaveBeenCalledWith('--qn-chat-font-size', '18px')
    expect(setProperty).toHaveBeenCalledWith('--qn-chat-font-family', '"Noto Sans CJK SC", var(--qn-ui-font-family)')
    expect(setProperty).toHaveBeenCalledWith('--qn-sidebar-font-size', '17px')
    expect(setProperty).toHaveBeenCalledWith('--qn-project-font-size', '20px')
    expect(setProperty).toHaveBeenCalledWith('--qn-session-font-size', '22px')
  })

  it('load 失败时给出友好错误且不覆盖已有值', async () => {
    callMock.mockRejectedValueOnce(new BackendCallError('internal', '读取失败'))
    await useSettings.getState().load()
    expect(useSettings.getState().error).toContain('读取失败')
    expect(useSettings.getState().settings).toEqual(defaultAppSettings())
  })

  it('将输入框的旧固定项迁移到设置，失败后可重试，清除后不会恢复', async () => {
    stored = sanitizeAppSettings({ general: { defaultAgent: 'pi' } })
    let legacy: string | null = '{"local":"claude","ssh-1":"pi","bad":"other"}'
    const removeItem = vi.fn(() => { legacy = null })
    vi.stubGlobal('localStorage', { getItem: () => legacy, removeItem })
    const backend = callMock.getMockImplementation()!
    let fail = true
    callMock.mockImplementation((method, params) => {
      if (method === 'settings.save' && fail) return Promise.reject(new Error('磁盘已满'))
      return backend(method, params)
    })

    const { load, update } = useSettings.getState()
    await load()
    expect(useSettings.getState().settings.defaultAgents).toEqual({ local: 'claude', 'ssh-1': 'pi' })
    expect(useSettings.getState().error).toContain('磁盘已满')
    expect(removeItem).not.toHaveBeenCalled()
    fail = false
    await Promise.all([load(), load()])
    expect(removeItem).toHaveBeenCalledExactlyOnceWith('qn-default-agents')
    expect(stored.defaultAgents).toEqual({ local: 'claude', 'ssh-1': 'pi' })
    await update({ defaultAgents: { local: null } })
    await load()
    expect(useSettings.getState().settings.defaultAgents).toEqual({ 'ssh-1': 'pi' })
  })

  it.each(['ctrlEnter', 'ctrlEnterNewline'] as const)('切换发送快捷键到 %s 时先更新界面，再保存', async (sendKey) => {
    const promise = useSettings.getState().update({ general: { sendKey } })
    expect(useSettings.getState().settings.general.sendKey).toBe(sendKey)
    expect(useSettings.getState().saving).toBe(true)
    await promise
    expect(useSettings.getState().settings.general.sendKey).toBe(sendKey)
    expect(stored.general.sendKey).toBe(sendKey)
    expect(useSettings.getState().saving).toBe(false)
    expect(useSettings.getState().error).toBeNull()
  })

  it('界面字号立即生效并保存，输入框仍沿用自己的字号', async () => {
    const { update, load } = useSettings.getState()
    const pending = update({ general: { uiFontSize: 13 } })
    expect(setProperty).toHaveBeenCalledWith('--qn-ui-font-size', '13px')
    expect(setProperty).toHaveBeenCalledWith('--qn-composer-font-size', `${DEFAULT_FONT_SIZES.composerFontSize}px`)
    await pending
    expect(stored.general.uiFontSize).toBe(13)

    setProperty.mockClear()
    await load()
    expect(setProperty).toHaveBeenCalledWith('--qn-ui-font-size', '13px')
  })

  it('保存失败回滚到更新前的设置', async () => {
    callMock.mockImplementation(async (method: string) => {
      if (method === 'settings.get') return stored
      if (method === 'app.info') return APP_INFO
      if (method === 'settings.save') throw new BackendCallError('internal', '磁盘已满')
      throw new Error(`未知方法 ${method}`)
    })
    const update = useSettings.getState().update({
      general: { density: 'compact', theme: 'light', editorFontSize: 16, sessionFontSize: 24, editorFontFamily: 'JetBrains Mono' },
      defaultAgents: { local: 'pi' },
    })
    expect(setProperty).toHaveBeenCalledWith('--qn-editor-font-size', '16px')
    expect(setProperty).toHaveBeenCalledWith('--qn-editor-font-family', '"JetBrains Mono", var(--font-mono)')
    expect(setProperty).toHaveBeenCalledWith('--qn-session-font-size', '24px')
    expect(setAttribute).toHaveBeenCalledWith('data-theme', 'light')
    setProperty.mockClear()
    await update
    expect(useSettings.getState().settings).toEqual(defaultAppSettings())
    expect(useSettings.getState().error).toContain('磁盘已满')
    expect(useSettings.getState().saving).toBe(false)
    expect(setAttribute.mock.calls.slice(-3)).toEqual([
      ['data-density', 'comfortable'],
      ['data-theme', 'dark'],
      ['data-material', 'standard'],
    ])
    expect(setProperty).toHaveBeenCalledWith('--qn-editor-font-size', `${DEFAULT_FONT_SIZES.editorFontSize}px`)
    expect(setProperty).toHaveBeenCalledWith('--qn-editor-font-family', 'var(--font-mono)')
    expect(setProperty).toHaveBeenCalledWith('--qn-session-font-size', `${DEFAULT_FONT_SIZES.sessionFontSize}px`)
  })

  it('并发编辑中较早的失败不回滚更晚的编辑', async () => {
    const gate: { release?: () => void } = {}
    callMock.mockImplementation(async (method: string, params?: unknown) => {
      if (method === 'settings.get') return stored
      if (method === 'app.info') return APP_INFO
      if (method === 'settings.save') {
        const patch = (params ?? {}) as AppSettingsPatch
        if (patch.general?.sendKey === 'ctrlEnter') {
          // 第一次保存挂起，让第二次先完成，检验失败分支不会整体回滚。
          await new Promise<void>((resolve) => { gate.release = resolve })
          throw new BackendCallError('internal', '磁盘已满')
        }
        stored = mergeAppSettings(stored, patch)
        return stored
      }
      throw new Error(`未知方法 ${method}`)
    })

    const first = useSettings.getState().update({ general: { sendKey: 'ctrlEnter' } })
    const second = useSettings.getState().update({ defaultAgents: { local: 'pi' } })
    await second
    expect(useSettings.getState().settings.defaultAgents.local).toBe('pi')
    gate.release?.()
    await first
    expect(useSettings.getState().settings.defaultAgents.local).toBe('pi')
    expect(useSettings.getState().settings.general.sendKey).toBe('enter')
    expect(useSettings.getState().error).toContain('磁盘已满')
  })

  it('density 钩子在没有 document 时不报错', () => {
    vi.unstubAllGlobals()
    expect(() => applyDensity('compact')).not.toThrow()
  })
})
