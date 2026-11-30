import { isAbsolutePath } from './fileLocations'

export function isHtmlPath(path: string): boolean {
  return /\.html?$/i.test(path)
}

/** 只在渲染层识别单独成段的预览引用，保留会话原文以供复制和导出。 */
export function parseVisualizeReference(text: string): { path: string; title?: string } | null {
  const json = /^\uE200visualize\uE202(\{[^\r\n]*\})\uE201$/.exec(text.trim())?.[1]
  if (!json || json.length > 8192) return null
  try {
    const value: unknown = JSON.parse(json)
    if (!value || typeof value !== 'object' || !('path' in value)) return null
    const { path } = value
    if (typeof path !== 'string' || !isAbsolutePath(path) || !isHtmlPath(path) || /[\u0000-\u001f]/.test(path)) return null
    const title = 'title' in value && typeof value.title === 'string' ? value.title.trim().slice(0, 160) : ''
    return title ? { path, title } : { path }
  } catch {
    return null
  }
}
