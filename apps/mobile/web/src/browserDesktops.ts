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

export function readBrowserDesktops(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]')
    if (!Array.isArray(stored)) return []
    const links = stored.flatMap((value) => browserDesktopLink(value, location.origin) ?? [])
    return [...new Set(links)].slice(0, MAX_BROWSER_DESKTOPS)
  } catch {
    return []
  }
}

export function saveBrowserDesktops(links: string[]): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(links))
}
