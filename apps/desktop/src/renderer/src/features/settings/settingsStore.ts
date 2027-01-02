import { create } from 'zustand'
import { t, translateMessage } from '@qn/codex-client'
import type {
  AppInfo,
  AppSettings,
  AppSettingsPatch,
  SettingsDensity,
  SettingsMaterial,
} from '../../../../shared/backendApi'
import { sanitizeDefaultAgents } from '../../../../shared/defaultAgents'
import { fontFamilyStack } from '../../../../shared/fontFamilies'
import { call } from '../../lib/backend'
import { friendlyError } from '../../lib/errors'
import { applyTheme } from '../../lib/theme'
import {
  defaultAppSettings,
  densityAttribute,
  mergeAppSettings,
  sanitizeAppSettings,
  sanitizeSettingsPatch,
} from './settingsModel'

let revision = 0
let activeSaves = 0
let pendingLoad: Promise<void> | undefined
const LEGACY_DEFAULT_AGENTS_KEY = 'qn-default-agents'

function readLegacyDefaultAgents() {
  try {
    const raw = localStorage.getItem(LEGACY_DEFAULT_AGENTS_KEY)
    return sanitizeDefaultAgents(raw ? JSON.parse(raw) : undefined)
  } catch {
    return {}
  }
}

function clearLegacyDefaultAgents(): void {
  try {
    localStorage.removeItem(LEGACY_DEFAULT_AGENTS_KEY)
  } catch {
    // 浏览器存储不可用时仍可使用已经落盘的设置。
  }
}

/** 只改 html 属性，不写样式规则：紧凑度的具体 token 覆盖由宿主 CSS 决定。 */
export function applyDensity(density: SettingsDensity): void {
  if (typeof document === 'undefined') return
  document.documentElement.setAttribute('data-density', densityAttribute(density))
}

/** 透明度为 0 时与标准材质外观一致，直接用实色，省去模糊开销。拖动滑块时也用它预览。 */
export function applyMaterial(material: SettingsMaterial, transparency: number): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.setAttribute('data-material', material === 'glass' && transparency > 0 ? 'glass' : 'standard')
  root.style.setProperty('--qn-glass-transparency', `${transparency}%`)
}

function applyAppearance(general: AppSettings['general']): void {
  if (typeof document === 'undefined') return
  applyDensity(general.density)
  applyTheme(general.theme)
  applyMaterial(general.material, general.glassTransparency)
  const { style } = document.documentElement
  style.setProperty('--qn-ui-font-size', `${general.uiFontSize}px`)
  style.setProperty('--qn-chat-font-size', `${general.chatFontSize}px`)
  style.setProperty('--qn-composer-font-size', `${general.composerFontSize}px`)
  style.setProperty('--qn-editor-font-size', `${general.editorFontSize}px`)
  style.setProperty('--qn-sidebar-font-size', `${general.sidebarFontSize}px`)
  style.setProperty('--qn-project-font-size', `${general.projectFontSize}px`)
  style.setProperty('--qn-session-font-size', `${general.sessionFontSize}px`)
  const uiFont = 'var(--qn-ui-font-family)'
  style.setProperty('--qn-chat-font-family', fontFamilyStack(general.chatFontFamily, uiFont))
  style.setProperty('--qn-composer-font-family', fontFamilyStack(general.composerFontFamily, uiFont))
  style.setProperty('--qn-editor-font-family', fontFamilyStack(general.editorFontFamily, 'var(--font-mono)'))
  style.setProperty('--qn-file-preview-font-family', fontFamilyStack(general.editorFontFamily, uiFont))
  style.setProperty('--qn-sidebar-font-family', fontFamilyStack(general.sidebarFontFamily, uiFont))
  style.setProperty('--qn-project-font-family', fontFamilyStack(general.projectFontFamily, uiFont))
  style.setProperty('--qn-session-font-family', fontFamilyStack(general.sessionFontFamily, uiFont))
}

type SettingsState = {
  settings: AppSettings
  appInfo: AppInfo | null
  loaded: boolean
  loading: boolean
  saving: boolean
  error: string | null
  load: () => Promise<void>
  /** 乐观更新；保存失败回滚，有更晚的编辑在途时改为从后端重新同步。 */
  update: (patch: AppSettingsPatch) => Promise<void>
  dismissError: () => void
}

export const useSettings = create<SettingsState>((set, get) => ({
  settings: defaultAppSettings(),
  appInfo: null,
  loaded: false,
  loading: false,
  saving: false,
  error: null,

  load: () => {
    if (pendingLoad) return pendingLoad
    set({ loading: true })
    pendingLoad = (async () => {
      try {
        const [stored, appInfo] = await Promise.all([call('settings.get'), call('app.info')])
        let settings = sanitizeAppSettings(stored)
        let error: string | null = null
        const defaultAgents = readLegacyDefaultAgents()
        if (Object.keys(defaultAgents).length > 0) {
          try {
            settings = sanitizeAppSettings(await call('settings.save', { defaultAgents }))
            clearLegacyDefaultAgents()
          } catch (err) {
            // 落盘失败时仍可沿用原来的固定项，下次加载再重试迁移。
            settings = mergeAppSettings(settings, { defaultAgents })
            error = translateMessage(friendlyError(err, t('保存设置失败')))
          }
        }
        applyAppearance(settings.general)
        set({ settings, appInfo, loaded: error === null, error })
      } catch (err) {
        set({ error: translateMessage(friendlyError(err, t('加载设置失败'))) })
      }
    })().finally(() => {
      pendingLoad = undefined
      set({ loading: false })
    })
    return pendingLoad
  },

  update: async (patch) => {
    const previous = get().settings
    const safePatch = sanitizeSettingsPatch(patch)
    if (Object.keys(safePatch).length === 0) return
    const optimistic = mergeAppSettings(previous, safePatch)
    const currentRevision = ++revision
    const overlapping = activeSaves > 0
    activeSaves += 1
    applyAppearance(optimistic.general)
    set({ settings: optimistic, saving: true, error: null })
    try {
      const stored = await call('settings.save', safePatch)
      if (revision === currentRevision) {
        const settings = sanitizeAppSettings(stored)
        applyAppearance(settings.general)
        set({ settings })
      }
    } catch (err) {
      const message = translateMessage(friendlyError(err, t('保存设置失败')))
      if (revision === currentRevision && !overlapping) {
        applyAppearance(previous.general)
        set({ settings: previous, error: message })
      } else if (revision === currentRevision || activeSaves === 1) {
        // 多个补丁的乐观值可能交叠，需要以落盘结果为准。
        const syncRevision = revision
        try {
          const settings = sanitizeAppSettings(await call('settings.get'))
          if (revision === syncRevision) {
            applyAppearance(settings.general)
            set({ settings, error: message })
          }
        } catch {
          set({ error: message })
        }
      } else {
        set({ error: message })
      }
    } finally {
      activeSaves -= 1
      if (activeSaves === 0) set({ saving: false })
    }
  },

  dismissError: () => set({ error: null }),
}))

/** 组件只订阅自己关心的字段，避免整个设置面板随任意字段重渲染。 */
export function useSetting<T>(selector: (settings: AppSettings) => T): T {
  return useSettings((state) => selector(state.settings))
}
