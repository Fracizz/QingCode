// 入口在主界面分包加载前就要确定启动页配色，不加载 React 或异步 RPC。
export const mobilePreferencesKey = 'qn.mobile.preferences'
export type MobileTheme = 'dark' | 'gray' | 'light'

/** 旧版「石墨灰」并入灰色，「跟随系统」和未知值回到默认深色。 */
export function parseTheme(value: unknown): MobileTheme {
  if (value === 'gray' || value === 'graphite') return 'gray'
  return value === 'light' ? 'light' : 'dark'
}

export function initialSystemDark(): boolean {
  // WebView 的媒体查询可能跟随壳的 Activity 主题，与 Android 当前设置相反。
  try {
    const light = window.QnNative?.systemLight?.()
    if (typeof light === 'boolean') return !light
  } catch {
    // 旧壳和浏览器沿用媒体查询。
  }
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
