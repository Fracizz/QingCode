import { basename, extname, isImagePath } from '@qn/codex-client'
import { normalizeLang } from '../../lib/highlight'

export {
  basename, dirname, extname, findPathsInText, imageDataUrl, imageMime, isAbsolutePath, joinPath,
  normalizePath, parseFileHref, pathStyle, splitLocation, type FileLocation, type PathMatch, type PathStyle,
} from '@qn/codex-client'

export type FileKind = 'image' | 'markdown' | 'text'

const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.mdown', '.mkd', '.mdx'])

export function fileKind(path: string): FileKind {
  const ext = extname(path).toLowerCase()
  if (isImagePath(path)) return 'image'
  if (MARKDOWN_EXTS.has(ext)) return 'markdown'
  return 'text'
}

/** 扩展名优先，其次文件名（Dockerfile / Makefile）；无法识别时按纯文本。 */
export function langForPath(path: string): string | null {
  const ext = extname(path).slice(1).toLowerCase()
  return normalizeLang(ext || basename(path).toLowerCase())
}
