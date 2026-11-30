/** 网关按来源匹配 Host，来访地址不能包含路径。 */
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

/** 设置也接受可直接在浏览器打开的固定入口。 */
export function normalizeMobileWebAddress(value: string): string | null {
  const text = value.trim()
  const origin = /^([^/]+:\/\/[^/\s]+)\/web\/?$/.exec(text)?.[1] ?? text
  return normalizeMobileWebOrigin(origin)
}
