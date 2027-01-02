import { t } from '../../protocol/src/i18n'

export const MAX_HTML_PREVIEW_BYTES = 10 * 1024 * 1024
export const MAX_HTML_RUN_BYTES = 1024 * 1024
export const HTML_READ_CHUNK_BYTES = 1024 * 1024

// 只允许文件自带的脚本。网络、文件读取与父页面隔离还由独立 WebView 或沙箱 iframe 保证。
export const MOBILE_HTML_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'"

export const HTML_FRAME_READY = 'qn-html-preview'
// srcdoc 会继承应用页面的 script-src 'self'。单独响应只在不透明源中运行内联脚本，
// 预览文件通过一次性端口交给该文档，不经网关上传，也不会发给后续导航的页面。
export const HTML_FRAME_PAGE = `<!doctype html><meta charset="utf-8"><script>
if (parent !== window) {
  const channel = new MessageChannel()
  channel.port1.onmessage = ({ data }) => {
    channel.port1.close()
    document.open()
    document.write(data)
    document.close()
  }
  parent.postMessage('${HTML_FRAME_READY}', '*', [channel.port2])
}
</script>`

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
