import { DEFAULT_GLASS_TRANSPARENCY, isGlassTransparency, isSettingsMaterial, type SettingsMaterial } from '../../../desktop/src/shared/backendApi'
import { parseComposerHeight } from '../../../desktop/src/renderer/src/features/composer/composerHeight'
import { applyMaterial } from '../../../desktop/src/renderer/src/lib/glass'
import {
  DEFAULT_CODEX_QUOTA_REFRESH_MINUTES, DEFAULT_RUNNING_SEND, isCodexQuotaRefreshMinutes, laterPresetsField, parseRunningSend,
  MOBILE_NOTIFICATION_TYPES, type LaterPreset, type MobileNotificationType, type RunningSendPreference,
} from '@qn/codex-client'
import { useLayoutEffect, useState } from 'react'
import { create } from 'zustand'
import { callDevice } from './client'
import { initialSystemDark, mobilePreferencesKey, parseTheme, type MobileTheme } from './initialTheme'
import { getWindowNativePort } from './native'
import { parseTerminalGpu, type TerminalGpuAcceleration } from './terminalGpu'

export { parseTheme, type MobileTheme } from './initialTheme'

/** 图片压缩档位：高压缩体积最小，低压缩画质最好。 */
export type ImageCompression = 'high' | 'medium' | 'low'
export const IMAGE_COMPRESSIONS: readonly ImageCompression[] = ['high', 'medium', 'low']
export const SESSION_PREVIEW_COUNTS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const
export const CHAT_SIDEBAR_WIDTH = { min: 240, default: 300, max: 400 } as const

type SessionPreviewCount = (typeof SESSION_PREVIEW_COUNTS)[number]
type MobilePreferences = {
  theme: MobileTheme
  followSystemDark: boolean
  material: SettingsMaterial
  /** 玻璃透明度（%），含义与电脑版相同。 */
  glassTransparency: number
  reduceMotion: boolean
  chatNotifications: boolean
  backgroundWithoutNotifications: boolean
  mutedNotifications: MobileNotificationType[]
  sessionPreviewCount: SessionPreviewCount
  codexQuotaRefreshMinutes: number
  chatSidebarWidth: number
  /** 用户拖出的输入框高度，null 为随内容自动增高。 */
  composerHeight: number | null
  sendKey: 'newline' | 'send'
  /** 会话运行中点发送键的默认处理。 */
  runningSend: RunningSendPreference
  imageCompression: ImageCompression
  /** 对话中显示 Agent 查看的图片和工具返回的截图；关闭后不再读取。 */
  showViewedImages: boolean
  /** 手机浏览器在回复中直接显示网页；关闭后显示为点开查看的卡片。Android 始终为卡片。 */
  showInlineHtml: boolean
  /** 对话菜单的「稍后处理」和项目里的「稍后」分组；关闭后对话留在原位置。 */
  showLater: boolean
  /** 「稍后处理」菜单的时间选项；缺省即默认选项。 */
  laterPresets?: LaterPreset[]
  /** 终端 WebGL 渲染；只影响本机绘制，不同步到电脑。 */
  terminalGpu: TerminalGpuAcceleration
  /** 终端草稿框的回车：默认换行（与旧版一致），选「发送」后回车直接发送，Shift+Enter 换行。 */
  terminalSendKey: 'newline' | 'send'
}

/**
 * 选择存在 runningSendMode 字段：旧版把当时的默认值「引导」写进过 runningSend，不能当作用户的选择。
 */
const defaults: MobilePreferences = {
  chatNotifications: false, backgroundWithoutNotifications: false, mutedNotifications: [],
  theme: 'dark', followSystemDark: false, material: 'standard', glassTransparency: DEFAULT_GLASS_TRANSPARENCY, reduceMotion: false, sessionPreviewCount: 6,
  codexQuotaRefreshMinutes: DEFAULT_CODEX_QUOTA_REFRESH_MINUTES,
  chatSidebarWidth: CHAT_SIDEBAR_WIDTH.default, composerHeight: null, sendKey: 'newline', runningSend: DEFAULT_RUNNING_SEND, imageCompression: 'medium', showViewedImages: true, showInlineHtml: true, showLater: false,
  terminalGpu: 'auto', terminalSendKey: 'newline',
}

export function parseChatSidebarWidth(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return CHAT_SIDEBAR_WIDTH.default
  return Math.min(CHAT_SIDEBAR_WIDTH.max, Math.max(CHAT_SIDEBAR_WIDTH.min, Math.round(value)))
}

export function parseSessionPreviewCount(value: unknown): SessionPreviewCount {
  return SESSION_PREVIEW_COUNTS.find((count) => count === value) ?? defaults.sessionPreviewCount
}

export function parseImageCompression(value: unknown): ImageCompression {
  return IMAGE_COMPRESSIONS.find((item) => item === value) ?? defaults.imageCompression
}

function readPreferences(): MobilePreferences {
  if (typeof window === 'undefined') return defaults
  try {
    const value: Partial<Record<keyof MobilePreferences | 'runningSendMode', unknown>> | null = JSON.parse(window.localStorage.getItem(mobilePreferencesKey) ?? 'null')
    return {
      theme: parseTheme(value?.theme),
      followSystemDark: value?.followSystemDark === true,
      material: isSettingsMaterial(value?.material) ? value.material : defaults.material,
      glassTransparency: isGlassTransparency(value?.glassTransparency) ? value.glassTransparency : defaults.glassTransparency,
      chatNotifications: value?.chatNotifications === true,
      backgroundWithoutNotifications: value?.backgroundWithoutNotifications === true,
      mutedNotifications: MOBILE_NOTIFICATION_TYPES.filter((type) =>
        Array.isArray(value?.mutedNotifications) && value.mutedNotifications.includes(type)),
      reduceMotion: value?.reduceMotion === true,
      sessionPreviewCount: parseSessionPreviewCount(value?.sessionPreviewCount),
      codexQuotaRefreshMinutes: isCodexQuotaRefreshMinutes(value?.codexQuotaRefreshMinutes)
        ? value.codexQuotaRefreshMinutes : defaults.codexQuotaRefreshMinutes,
      chatSidebarWidth: parseChatSidebarWidth(value?.chatSidebarWidth),
      composerHeight: parseComposerHeight(value?.composerHeight),
      sendKey: value?.sendKey === 'send' ? 'send' : defaults.sendKey,
      runningSend: parseRunningSend(value?.runningSendMode),
      imageCompression: parseImageCompression(value?.imageCompression),
      showViewedImages: value?.showViewedImages !== false,
      showInlineHtml: value?.showInlineHtml !== false,
      showLater: value?.showLater === true,
      ...laterPresetsField(value?.laterPresets),
      terminalGpu: parseTerminalGpu(value?.terminalGpu),
      terminalSendKey: value?.terminalSendKey === 'send' ? 'send' : defaults.terminalSendKey,
    }
  } catch {
    return defaults
  }
}

export const useMobilePreferences = create<MobilePreferences & {
  update: (values: Partial<MobilePreferences>) => boolean
}>((set, get) => ({
  ...readPreferences(),
  update: (values) => {
    const { update: _update, ...preferences } = get()
    const next = { ...preferences, ...values }
    set(next)
    try {
      const { runningSend: runningSendMode, ...rest } = next
      window.localStorage.setItem(mobilePreferencesKey, JSON.stringify({ ...rest, runningSendMode }))
      return true
    } catch {
      return false
    }
  },
}))

let systemBarsSync = Promise.resolve()

/** 当前页面底色，供 Android 把系统导航区涂成同色；打包压缩出的三位色值还原成六位。 */
function pageBackground(grouped: boolean): string | undefined {
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue(grouped ? '--color-qn-grouped' : '--color-qn-bg').trim()
  const color = /^#[\da-f]{3}$/i.test(value) ? value.replace(/[\da-f]/gi, '$&$&') : value
  return /^#[\da-f]{6}$/i.test(color) ? color : undefined
}

export function useMobileAppearance(grouped = false) {
  const theme = useMobilePreferences((state) => state.theme)
  const followSystemDark = useMobilePreferences((state) => state.followSystemDark)
  const material = useMobilePreferences((state) => state.material)
  const glassTransparency = useMobilePreferences((state) => state.glassTransparency)
  const reduceMotion = useMobilePreferences((state) => state.reduceMotion)
  const [systemDark, setSystemDark] = useState(initialSystemDark)
  const effectiveTheme = followSystemDark && systemDark ? 'dark' : theme

  useLayoutEffect(() => {
    try {
      // 保存手选值，避免把系统临时切到的深色当作下次启动的固定主题。
      getWindowNativePort()?.setLaunchTheme?.(theme, followSystemDark)
    } catch {
      // 原生启动底色同步失败时，页面主题仍然可用。
    }
  }, [theme, followSystemDark])

  useLayoutEffect(() => {
    if (getWindowNativePort()) {
      let awaitingInitial = true
      const onSystemTheme = (light: boolean) => {
        awaitingInitial = false
        setSystemDark(!light)
      }
      window.__qnSystemTheme = onSystemTheme
      void callDevice<boolean>('appearance.systemTheme').then((light) => {
        // 读取期间系统可能已切换主题，优先使用原生层主动推送的值。
        if (awaitingInitial && typeof light === 'boolean') onSystemTheme(light)
      }).catch(() => undefined)
      return () => {
        awaitingInitial = false
        if (window.__qnSystemTheme === onSystemTheme) delete window.__qnSystemTheme
      }
    }

    const media = window.matchMedia?.('(prefers-color-scheme: dark)')
    if (!media) return
    const onChange = () => setSystemDark(media.matches)
    onChange()
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [])

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = effectiveTheme
    if (!getWindowNativePort()) return
    const background = pageBackground(grouped)
    // 原生桥并行处理请求，按设置顺序更新系统栏图标和底色。
    systemBarsSync = systemBarsSync.then(async () => {
      await callDevice('appearance.systemBars', { light: effectiveTheme === 'light', background })
    }).catch(() => undefined)
  }, [effectiveTheme, grouped])

  useLayoutEffect(() => applyMaterial(material, glassTransparency), [material, glassTransparency])

  useLayoutEffect(() => {
    document.documentElement.toggleAttribute('data-reduce-motion', reduceMotion)
  }, [reduceMotion])
}
