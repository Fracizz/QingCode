import { completeTextRead, HTML_READ_CHUNK_BYTES, MAX_INLINE_HTML_BYTES, t, type FileLocation } from '@qn/codex-client'
import { prepareInlineHtml } from '@qn/codex-client/browser/htmlPreview'
import { serverRpc } from './client'
import type { Connection } from './types'
import { parseFsRead } from './viewer'

/** 读取页面引用的本地图片和样式表，读不到时返回 null。 */
export function htmlResourceReader(connect: () => Connection | null, targetId: string, htmlPath: string) {
  return async (path: string, kind: 'image' | 'style'): Promise<string | null> => {
    const connection = connect()
    if (!connection) return null
    const params = kind === 'image'
      ? { path, encoding: 'base64' as const, length: 5 * 1024 * 1024 }
      : { path, encoding: 'utf8' as const, length: 512 * 1024, htmlPath }
    const file = parseFsRead(await serverRpc(connection, { targetId, method: 'fs.read', params }), path)
    if (!file || file.truncated || file.offset !== 0 || file.encoding !== params.encoding || file.size > params.length) return null
    if (kind === 'style') return file.binary ? null : file.content
    return /^[a-z0-9+/]+={0,2}$/i.test(file.content) ? file.content : null
  }
}

/** 读取在回复中直接显示的页面，并内嵌它引用的本地资源。 */
export async function readInlineHtml(
  connect: () => Connection | null, targetId: string, path: string, reply: FileLocation['reply'], css: string, signal: AbortSignal,
): Promise<string> {
  const read = async (offset?: number) => {
    const connection = connect()
    if (!connection) throw new Error(t('请先连接电脑'))
    const file = parseFsRead(await serverRpc(connection, {
      targetId, method: 'fs.read', params: { path, offset, length: HTML_READ_CHUNK_BYTES, reply },
    }), path)
    if (!file) throw new Error(t('电脑返回的文件内容格式不正确'))
    return file
  }
  const file = await completeTextRead(await read(), read, () => !signal.aborted, MAX_INLINE_HTML_BYTES)
  signal.throwIfAborted()
  if (file.truncated || file.binary || file.encoding !== 'utf8') throw new Error(t('页面无法在回复中显示，请点开查看'))
  return prepareInlineHtml(file.content, path, htmlResourceReader(connect, targetId, path), css, signal)
}
