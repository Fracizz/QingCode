import { t } from '../../protocol/src/i18n'

export const MAX_HTML_PREVIEW_BYTES = 10 * 1024 * 1024
export const MAX_HTML_RUN_BYTES = 1024 * 1024
export const HTML_READ_CHUNK_BYTES = 1024 * 1024

// 只允许文件自带的脚本。网络、文件读取与父页面隔离还由独立 WebView 或沙箱 iframe 保证。
export const MOBILE_HTML_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'"

type TextChunk = {
  content: string
  size: number
  offset: number
  length: number
  mtimeMs?: number
  encoding: 'utf8' | 'base64'
  truncated: boolean
  binary: boolean
}

export function completeHtmlRead<T extends TextChunk>(
  first: T,
  read: (offset: number) => Promise<T>,
  current: () => boolean,
): Promise<T> {
  return completeTextRead(first, read, current, MAX_HTML_PREVIEW_BYTES)
}

/** 只自动补全上限内的文本，按原始字节偏移续读并核对文件版本。 */
export async function completeTextRead<T extends TextChunk>(
  first: T,
  read: (offset: number) => Promise<T>,
  current: () => boolean,
  maxBytes: number,
): Promise<T> {
  if (!first.truncated || first.binary || first.encoding !== 'utf8' || first.size > maxBytes) return first
  const parts: string[] = []
  let offset = 0
  let chunk = first
  while (true) {
    if (!current()) return first
    if (chunk.binary || chunk.encoding !== first.encoding || chunk.size !== first.size ||
        chunk.mtimeMs !== first.mtimeMs || chunk.offset !== offset || !Number.isSafeInteger(chunk.length) ||
        chunk.length <= 0 || offset + chunk.length > first.size ||
        chunk.truncated !== (offset + chunk.length < first.size)) {
      throw new Error(t('读取期间文件发生变化或内容不完整，请重新打开'))
    }
    parts.push(chunk.content)
    offset += chunk.length
    if (!chunk.truncated) break
    chunk = await read(offset)
  }
  return { ...first, content: parts.join(''), length: offset, truncated: false }
}
