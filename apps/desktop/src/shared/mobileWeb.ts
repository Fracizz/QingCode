/** 设置只接受 HTTP 或 HTTPS 来源，应用路径固定为 /web/。 */
export function normalizeMobileWebOrigin(value: string): string | null {
  const text = value.trim()
  if (!text) return ''
  if (!/^https?:\/\/[^/?#\\\s]+\/?$/i.test(text)) return null
  try {
    const url = new URL(text)
    return url.username || url.password ? null : url.origin
  } catch {
    return null
  }
}
