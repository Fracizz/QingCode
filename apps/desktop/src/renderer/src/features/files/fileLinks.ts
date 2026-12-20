import { basename, extname, isImagePath, isMarkdownPath } from '@qn/codex-client'
import { normalizeLang } from '../../lib/highlight'

export {
  basename, dirname, extname, findPathsInText, imageDataUrl, imageMime, isAbsolutePath, joinPath,
  normalizePath, parseFileHref, pathStyle, splitLocation, type FileLocation, type PathMatch, type PathStyle,
} from '@qn/codex-client'

/** CSV / TSV 的分隔符，其他文件返回 null。 */
export function csvDelimiter(path: string): ',' | '\t' | null {
  const ext = extname(path).toLowerCase()
  return ext === '.csv' ? ',' : ext === '.tsv' ? '\t' : null
}

/** lines 表示每行一条记录的 JSON Lines。 */
export function jsonFormat(path: string): 'json' | 'lines' | null {
  const ext = extname(path).toLowerCase()
  return ext === '.json' ? 'json' : ext === '.jsonl' || ext === '.ndjson' ? 'lines' : null
}

export type FileKind = 'image' | 'markdown' | 'text'

export function fileKind(path: string): FileKind {
  if (isImagePath(path)) return 'image'
  if (isMarkdownPath(path)) return 'markdown'
  return 'text'
}

/** 扩展名优先，其次文件名（Dockerfile / Makefile）；无法识别时按纯文本。 */
export function langForPath(path: string): string | null {
  const ext = extname(path).slice(1).toLowerCase()
  return normalizeLang(ext || basename(path).toLowerCase())
}
