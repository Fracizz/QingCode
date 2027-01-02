import { useContext, useState, type ReactNode } from 'react'
import { PanelRightOpen } from 'lucide-react'
import { INLINE_HTML_SCHEME, MAX_INLINE_HTML_BYTES, sandboxRelativePath, SANDBOX_IMAGE_ROOT, t } from '@qn/codex-client'
import { prepareInlineHtml } from '@qn/codex-client/browser/htmlPreview'
import type { FsReadParams } from '@qn/protocol'
import { WORKBENCH_PATH } from '../../../shared/workbench'
import type { LinkContext } from '../features/files'
import { serverCall } from '../features/workspace/serverCall'
import { InlineHtmlFrame, ReplyItemContext } from './InlineHtmlFrame'
import { IconButton, Spinner } from './ui'

/** 承载页的地址。浏览器里的工作台由网关提供同一页面，其他环境不能隔离运行脚本。 */
export function inlineHtmlFrameUrl(): string | null {
  if (!window.qn) return null
  return window.location.pathname.startsWith(WORKBENCH_PATH) ? '/web/html-preview' : `${INLINE_HTML_SCHEME}://page/`
}

async function readDocument(targetId: string, path: string, reply: FsReadParams['reply'], css: string, signal: AbortSignal) {
  const read = (params: FsReadParams) => {
    const relative = sandboxRelativePath(params.path)
    return relative
      ? serverCall(targetId, 'fs.project.preview', { ...params, root: SANDBOX_IMAGE_ROOT, path: relative })
      : serverCall(targetId, 'fs.read', params)
  }
  const file = await read({ path, length: MAX_INLINE_HTML_BYTES, reply })
  if (file.truncated) throw new Error(t('页面超过 2 MiB，请在文件面板中查看'))
  if (file.binary || file.encoding !== 'utf8') throw new Error(t('无法读取页面文件'))
  const document = await prepareInlineHtml(file.content, path, async (resource, kind) => {
    const image = kind === 'image'
    const data = await read({ path: resource, encoding: image ? 'base64' : 'utf8', length: image ? 5 * 1024 * 1024 : 512 * 1024 })
    return data.truncated || (image ? data.encoding !== 'base64' : data.binary) ? null : data.content
  }, css, signal)
  return { document, missing: file.sourceMissing === true }
}

/** 桌面回复中的 HTML 页面。原文件已被清理时显示目标机保存的副本，此时不能在文件面板中打开。 */
export function InlineHtml({ context, path, title, src, fallback, onOpen }: {
  context: LinkContext; path: string; title: string; src: string; fallback: ReactNode; onOpen: () => void
}) {
  const { targetId, agent, threadId } = context
  const itemId = useContext(ReplyItemContext)
  const [missing, setMissing] = useState(false)
  const key = JSON.stringify([targetId, threadId, itemId, path])
  return <InlineHtmlFrame key={key} pageKey={key} title={title} src={src} fallback={fallback}
    loading={<Spinner label={t('加载中…')} />}
    load={async (css, signal) => {
      const page = await readDocument(targetId, path, agent && threadId ? { agent, threadId, itemId } : undefined, css, signal)
      if (!signal.aborted) setMissing(page.missing)
      return page.document
    }}
    actions={!missing && <div className="absolute end-1 top-1 rounded-md bg-qn-float opacity-0 transition-opacity group-hover/html:opacity-100 focus-within:opacity-100">
      <IconButton label={t('在文件面板中打开')} onClick={onOpen}><PanelRightOpen size={16} /></IconButton>
    </div>} />
}
