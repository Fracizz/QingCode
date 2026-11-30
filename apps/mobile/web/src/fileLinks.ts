import {
  decodeFileLocation, findPathsInText as findFilePaths, isAbsolutePath, isDrivePath, isFileWithLineSuffix,
  joinPath, normalizePath, parseFileHref as parseHref, SANDBOX_IMAGE_ROOT, SANDBOX_SCHEME, unwrapFileHref, type FileLocation, type PathMatch,
} from '@qn/codex-client'

export {
  basename, extname, imageDataUrl, imageMime, isAbsolutePath, isImagePath, joinPath, normalizePath,
  pathStyle, splitLocation, type FileLocation, type PathMatch, type PathStyle,
} from '@qn/codex-client'

const SANDBOX_FILES = `${SANDBOX_IMAGE_ROOT}/`

export function parseFileHref(href: string, cwd: string): FileLocation | null {
  const raw = unwrapFileHref(href)
  if (!SANDBOX_SCHEME.test(raw)) return parseHref(href, cwd, true)

  const candidate = raw.replace(SANDBOX_SCHEME, '').split('?', 1)[0] ?? ''
  const location = decodeFileLocation(candidate)
  if (!location.path.startsWith(SANDBOX_FILES) || /[\\\0]/.test(location.path)) return null
  const path = normalizePath(location.path, 'posix')
  return path.startsWith(SANDBOX_FILES) ? { ...location, path } : null
}

/** 文件改动卡片里的路径：可能是绝对路径，也可能相对会话 cwd。 */
export function resolvePath(path: string, cwd: string): string {
  const value = path.trim()
  if (!value) return ''
  if (isAbsolutePath(value) || /^~[\\/]/.test(value) || !cwd.trim()) return normalizePath(value)
  return joinPath(cwd, value)
}

/** 保留可以交给应用内文件查看器处理的路径。 */
export function allowLocalUrl(value: string, safe: string): string {
  if (safe) return safe
  if (SANDBOX_SCHEME.test(value)) return parseFileHref(value, '') ? value : ''
  if (/^file:/i.test(value) || isDrivePath(value) || isFileWithLineSuffix(value)) return value
  return ''
}

export function findPathsInText(text: string): PathMatch[] {
  return findFilePaths(text, true)
}

/** 文本切成普通片段与路径片段，供组件逐段渲染。 */
export type TextSegment = { text: string; match?: PathMatch }

export function segmentPaths(text: string): TextSegment[] {
  const segments: TextSegment[] = []
  let cursor = 0
  for (const match of findPathsInText(text)) {
    if (match.start < cursor || match.end > text.length) continue
    if (match.start > cursor) segments.push({ text: text.slice(cursor, match.start) })
    segments.push({ text: text.slice(match.start, match.end), match })
    cursor = match.end
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor) })
  return segments
}
