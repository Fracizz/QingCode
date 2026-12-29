// 入口在主界面分包加载前就要确定启动页配色，这里不依赖 React、原生桥或翻译模块。
export const mobilePreferencesKey = 'qn.mobile.preferences'
export type MobileTheme = 'dark' | 'gray' | 'light'

/** 旧版「石墨灰」并入灰色，「跟随系统」和未知值回到默认深色。 */
export function parseTheme(value: unknown): MobileTheme {
  if (value === 'gray' || value === 'graphite') return 'gray'
  return value === 'light' ? 'light' : 'dark'
}

export function initialSystemDark(): boolean {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches === true
}

export function readInitialTheme(): MobileTheme {
  try {
    const saved = JSON.parse(window.localStorage.getItem(mobilePreferencesKey) ?? 'null')
    return saved?.followSystemDark === true && initialSystemDark() ? 'dark' : parseTheme(saved?.theme)
  } catch {
    return 'dark'
  }
}
