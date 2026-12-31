const STORAGE_KEY = 'qn-mobile-browser:desktop-links'
export const MAX_BROWSER_DESKTOPS = 20

/** 只保存网页入口，配对密码和会话始终留在各自站点。 */
export function browserDesktopLink(value: unknown, currentOrigin: string): string | null {
  if (typeof value !== 'string' || value.length > 512 || !/^https?:\/\/[^\s\\]+$/i.test(value.trim())) return null
  try {
    const url = new URL(value.trim())
    if (url.origin === currentOrigin || url.username || url.password || url.search || url.hash ||
      !['/', '/web', '/web/'].includes(url.pathname)) return null
    return `${url.origin}/web/`
  } catch {
    return null
  }
}

export type BrowserDesktop = { link: string; name: string }

export function readBrowserDesktops(): BrowserDesktop[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]')
    if (!Array.isArray(stored)) return []
    const result: BrowserDesktop[] = []
    for (const item of stored) {
      // Older versions saved an array of URL strings.
      const link = browserDesktopLink(typeof item === 'string' ? item : item?.link, location.origin)
      if (!link || result.some((entry) => entry.link === link)) continue
      result.push({ link, name: typeof item?.name === 'string' ? item.name.trim() : '' })
      if (result.length === MAX_BROWSER_DESKTOPS) break
    }
    return result
  } catch {
    return []
  }
}

export function saveBrowserDesktops(links: BrowserDesktop[]): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(links))
}
