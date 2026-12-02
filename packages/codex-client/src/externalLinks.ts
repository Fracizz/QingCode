/** 只把带主机名的 HTTP(S) 链接交给浏览器。 */
export function isWebLink(href: string | undefined): boolean {
  if (typeof href !== 'string' || !/^https?:\/\/[^/\\]/i.test(href) || /[\x00-\x20\x7f]/.test(href)) return false
  try {
    return Boolean(new URL(href).hostname)
  } catch {
    return false
  }
}
