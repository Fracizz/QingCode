// 目标机路径纯字符串处理，按路径本身区分 Windows 与 POSIX。
import type { ReplyPageSource } from '../../protocol/src/workspace'

export type FileLocation = {
  path: string
  line?: number
  column?: number
  /** 从回复中打开网页时附上，原文件已清理时可读取保存的副本 */
  reply?: ReplyPageSource
}

export type PathMatch = {
  start: number
  end: number
  raw: string
  path: string
  line?: number
  column?: number
}

export type PathStyle = 'posix' | 'windows'

const DRIVE = /^[A-Za-z]:[\\/]/
const UNC = /^[\\/]{2}/
/** file:///C:/a 或 /C:/a 这类"带斜杠的盘符"路径。 */
const WINISH_ROOT = /^\/[A-Za-z]:[\\/]/
const OTHER_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/
const FILE_EXT = /\.[A-Za-z][A-Za-z0-9_+~-]{0,15}$/
const SPECIAL_PREFIX = /^(?:\.{1,2}|~)[\\/]/
const HOME_PREFIX = /^~[\\/]+/
const FRAGMENT = /^L?(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C(\d+))?)?$/i
const COLON_SUFFIX = /:(\d+)(?::(\d+))?$/
const SEPARATORS = /[\\/]+/
const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.mdown', '.mkd', '.mdx'])

const IMAGE_MIMES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
}

/** 按路径自身判断风格；相对路径由调用方（cwd）决定风格。 */
export function pathStyle(path: string): PathStyle {
  const value = path.trim()
  if (DRIVE.test(value) || UNC.test(value) || WINISH_ROOT.test(value)) return 'windows'
  return value.includes('\\') ? 'windows' : 'posix'
}

function separatorFor(path: string, style: PathStyle): '\\' | '/' {
  if (style === 'posix') return '/'
  return path.includes('\\') ? '\\' : '/'
}

function splitRoot(
  value: string,
  sep: '\\' | '/',
  style: PathStyle,
): { root: string; rest: string } {
  if (style === 'windows') {
    const drive = /^([A-Za-z]:)[\\/]+/.exec(value)
    if (drive) return { root: `${drive[1]}${sep}`, rest: value.slice(drive[0].length) }
    if (/^[A-Za-z]:$/.test(value)) return { root: `${value}${sep}`, rest: '' }
    const unc = /^[\\/]{2,}([^\\/]+)[\\/]+([^\\/]+)(?:[\\/]+|$)/.exec(value)
    if (unc) return { root: `\\\\${unc[1]}\\${unc[2]}\\`, rest: value.slice(unc[0].length) }
    if (/^[\\/]/.test(value)) return { root: sep, rest: value.replace(/^[\\/]+/, '') }
    return { root: '', rest: value }
  }
  if (/^\//.test(value)) return { root: '/', rest: value.replace(/^\/+/, '') }
  return { root: '', rest: value }
}

/** 折叠重复分隔符并解析 . / ..；盘符根、POSIX 根、UNC 根都保留。 */
export function normalizePath(path: string, style: PathStyle = pathStyle(path)): string {
  let value = path.trim()
  if (!value) return ''
  let activeStyle = style
  if (WINISH_ROOT.test(value)) {
    value = value.slice(1)
    activeStyle = 'windows'
  }
  const sep = separatorFor(value, activeStyle)
  const { root, rest } = splitRoot(value, sep, activeStyle)
  const segments: string[] = []
  for (const part of rest.split(SEPARATORS)) {
    if (!part || part === '.') continue
    if (part === '..') {
      const last = segments[segments.length - 1]
      if (last && last !== '..') segments.pop()
      else if (!root) segments.push('..')
      continue
    }
    segments.push(part)
  }
  const joined = segments.join(sep)
  if (root) return root + joined
  return joined || (value.startsWith('.') ? '.' : '')
}

/** 项目保存的 SSH 路径和 Agent 返回的本机路径可能采用不同的 Windows 写法。 */
export function projectPathKey(path: string): string {
  const style = pathStyle(path)
  const normalized = normalizePath(path, style)
  return style === 'windows' ? normalized.replace(/\\/g, '/').toLowerCase() : normalized
}

export function isAbsolutePath(path: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|[\\/])/.test(path.trim())
}

export function isHomePath(path: string): boolean {
  return HOME_PREFIX.test(path)
}

/** 只用文件所属目标的 fs.home 响应展开 ~，分隔符也跟随目标主目录。 */
export function expandHomePath(path: string, home: unknown): string | null {
  if (!isHomePath(path)) return path
  const base = (home as { path?: unknown } | null)?.path
  if (typeof base !== 'string' || !isAbsolutePath(base)) return null
  return joinPath(base, path.replace(HOME_PREFIX, ''))
}

/** 以 base（通常是 cwd）的分隔符风格拼接并规范化；绝对片段会重置 base。 */
export function joinPath(base: string, ...parts: string[]): string {
  const style = pathStyle(base)
  const sep = separatorFor(base, style)
  let combined = base.trim()
  for (const part of parts) {
    const piece = part.trim()
    if (!piece) continue
    if (isAbsolutePath(piece)) {
      combined = piece
      continue
    }
    const unified = piece.split(SEPARATORS).join(sep)
    if (!combined) combined = unified
    else combined = `${combined.replace(/[\\/]+$/, '')}${sep}${unified}`
  }
  return normalizePath(combined, style)
}

export function basename(path: string): string {
  const normalized = normalizePath(path)
  if (!normalized) return ''
  const parts = normalized.split(SEPARATORS).filter(Boolean)
  return parts[parts.length - 1] ?? ''
}

export function dirname(path: string): string {
  const normalized = normalizePath(path)
  if (!normalized) return ''
  const sep = separatorFor(normalized, pathStyle(normalized))
  if (/^(?:[\\/]|[A-Za-z]:[\\/])$/.test(normalized)) return normalized
  if (/^[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]?$/.test(normalized)) return normalized
  const index = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  if (index < 0) return ''
  const parent = normalized.slice(0, index)
  if (!parent) return sep
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}${sep}`
  return parent
}

export function extname(path: string): string {
  const name = basename(path)
  const index = name.lastIndexOf('.')
  if (index <= 0 || index === name.length - 1) return ''
  return name.slice(index)
}

export function isImagePath(path: string): boolean {
  return extname(path).toLowerCase() in IMAGE_MIMES
}

export function isMarkdownPath(path: string): boolean {
  return MARKDOWN_EXTS.has(extname(path).toLowerCase())
}

/** 图片按扩展名取 MIME；svg 走 XML 类型但同样按 <img> 显示。 */
export function imageMime(path: string): string {
  return IMAGE_MIMES[extname(path).toLowerCase()] ?? 'application/octet-stream'
}

/** fs.read 以 base64 返回图片；若已是 data URL 则直接用。 */
export function imageDataUrl(content: string, path: string): string {
  const value = content.trim()
  if (!value) return ''
  if (/^data:/i.test(value)) return value
  return `data:${imageMime(path)};base64,${value}`
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    // 非法 % 转义按字面量处理，避免整条链接失效。
    return value
  }
}

function positive(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined
}

/** 拆出 #L12 / #L12C3 / #L12-L20 与尾部 :12[:3]；不改动路径本体。 */
export function splitLocation(input: string): FileLocation {
  let path = input
  let line: number | undefined
  let column: number | undefined
  const hash = path.indexOf('#')
  if (hash >= 0) {
    const fragment = path.slice(hash + 1)
    path = path.slice(0, hash)
    const match = FRAGMENT.exec(fragment)
    if (match) {
      line = positive(match[1])
      column = positive(match[2])
    }
  }
  const suffix = COLON_SUFFIX.exec(path)
  // C:12 是盘符相对写法，不是行号后缀。
  if (suffix && !/^[A-Za-z]:\d/.test(path)) {
    path = path.slice(0, suffix.index)
    if (line === undefined) line = positive(suffix[1])
    if (column === undefined) column = positive(suffix[2])
  }
  const result: FileLocation = { path }
  if (line !== undefined) result.line = line
  if (column !== undefined) result.column = column
  return result
}

export function unwrapFileHref(href: string): string {
  const raw = href.trim()
  return raw.startsWith('<') && raw.endsWith('>') ? raw.slice(1, -1).trim() : raw
}

export function decodeFileLocation(candidate: string): FileLocation {
  const location = splitLocation(candidate)
  return { ...location, path: decode(location.path).trim() }
}

export function isDrivePath(path: string): boolean {
  return DRIVE.test(path)
}

export function isFileWithLineSuffix(value: string): boolean {
  const suffix = COLON_SUFFIX.exec(value.split('#', 1)[0] ?? '')
  const path = suffix?.input.slice(0, suffix.index) ?? ''
  return FILE_EXT.test(path) && !path.includes(':')
}

/**
 * 把 Markdown / 文本里的 href 解析为本地文件位置；其他协议返回 null。
 * 相对路径按 cwd 解析（cwd 为空时无法解析）；~/ 留给查看器打开时按目标机主目录展开。
 */
export function parseFileHref(href: string, cwd: string, allowBareLocation = false): FileLocation | null {
  const raw = unwrapFileHref(href)
  if (!raw) return null

  let candidate: string
  if (/^file:/i.test(raw)) {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      return null
    }
    let pathname = url.pathname
    if (url.hostname && url.hostname.toLowerCase() !== 'localhost') {
      pathname = `//${url.hostname}${pathname}`
    }
    candidate = `${pathname}${url.hash}`
  } else {
    if (!DRIVE.test(raw) && OTHER_SCHEME.test(raw) && !(allowBareLocation && isFileWithLineSuffix(raw))) return null
    const query = raw.indexOf('?')
    candidate = query >= 0 ? raw.slice(0, query) : raw
  }

  const location = decodeFileLocation(candidate)
  let path = location.path
  if (!path) return null
  if (WINISH_ROOT.test(path)) path = path.slice(1)

  let resolved: string
  if (isHomePath(path)) {
    // 提前折叠 ~/../ 会丢掉主目录这个起点。
    resolved = path
  } else if (isAbsolutePath(path)) {
    resolved = normalizePath(path, pathStyle(path))
  } else {
    const base = cwd.trim()
    if (!base) return null
    resolved = joinPath(base, path)
  }
  if (!resolved || /^[A-Za-z]$/.test(resolved)) return null

  const result: FileLocation = { path: resolved }
  if (location.line !== undefined) result.line = location.line
  if (location.column !== undefined) result.column = location.column
  return result
}

/** 文本 token：尽量宽（含中文），但排除空白与常见标点/分隔符。 */
const TOKEN = /[^\s<>"'`()\[\]{},;|!?=&*]+/g
const MOBILE_TOKEN = /[^\s<>"'`()\[\]{},;|!?=&*，。；：！？、（）【】《》「」“”‘’]+/g
const TRAILING = /[.:#%+\-~\\/]+$/
const DOMAIN_FIRST = /^[A-Za-z0-9-]+\.[A-Za-z]{2,}(?:\.[A-Za-z]{2,})?$/

/** 在行内代码、命令输出、普通文本中找出可点击的路径片段。 */
export function findPathsInText(
  text: string,
  splitCjkPunctuation = false,
  { allowBareLocation = false } = {},
): PathMatch[] {
  if (!text) return []
  const matches: PathMatch[] = []
  const token = new RegExp((splitCjkPunctuation ? MOBILE_TOKEN : TOKEN).source, 'g')
  let found: RegExpExecArray | null
  while ((found = token.exec(text)) !== null) {
    const raw = found[0].replace(TRAILING, '')
    if (raw.length < 2) continue
    // 保留盘符和显式允许的文件位置，跳过 URL、邮箱、scp 和其余协议。
    if (raw.includes('://') || raw.includes('@')) continue
    const bareLocation = allowBareLocation && isFileWithLineSuffix(raw)
    if (!DRIVE.test(raw) && OTHER_SCHEME.test(raw) && !bareLocation) continue
    const first = raw.split(SEPARATORS)[0] ?? ''
    if (/^www\./i.test(first) || DOMAIN_FIRST.test(first)) continue

    const location = splitLocation(raw)
    const path = decode(location.path)
    if (!path || /^[A-Za-z]$/.test(path)) continue
    if (!/[\\/]/.test(path) && !bareLocation) continue
    // 盘符（C:\ 或 /C:/）里的冒号合法，其他冒号多半是 URL / 时间戳。
    if (/:/.test(path) && !/^\/?[A-Za-z]:[\\/]/.test(path)) continue
    const segments = path.split(SEPARATORS).filter(Boolean)
    const last = segments[segments.length - 1] ?? ''
    const special = SPECIAL_PREFIX.test(path)
    if (!FILE_EXT.test(last) && !special) continue
    // 纯数字比例 / 版本号不当文件。
    if (/^[\d.\\/]+$/.test(path)) continue

    const item: PathMatch = { start: found.index, end: found.index + raw.length, raw, path }
    if (location.line !== undefined) item.line = location.line
    if (location.column !== undefined) item.column = location.column
    matches.push(item)
  }
  return matches
}

/**
 * 选项目目录的起点：Windows 取 C 盘之外的第一个盘，Linux 的 root 用户取 /home，其他情况用主目录。
 * /root 下通常只有配置文件，项目多在 /home；/home 读取失败时由调用方退回主目录。
 */
export function defaultBrowsePath(home: { path: string; drives?: readonly string[] }): string {
  return home.drives?.find((drive) => !/^c:/i.test(drive)) ?? (home.path === '/root' ? '/home' : home.path)
}
