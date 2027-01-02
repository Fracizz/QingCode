import { PanelTop } from 'lucide-react'
import { useContext, useRef } from 'react'
import type { ReplyPageSource } from '@qn/protocol'
import { InlineHtmlFrame, ReplyItemContext } from '../../../../desktop/src/renderer/src/components/InlineHtmlFrame'
import { browserBuild } from '../browserGateway'
import type { FileLocation } from '../fileLinks'
import { readInlineHtml } from '../htmlResources'
import { useMobilePreferences } from '../mobilePreferences'
import { getWindowNativePort } from '../native'
import { projectConnection } from '../projectApi'
import { useApp } from '../store'
import { MessageLink } from './MessageLink'
import { Loading } from './ui'

/** 页面所在目标和对话。终端聊天没有对话标识，只能读取原文件。 */
export type PageSource = { targetId: string; thread?: Omit<ReplyPageSource, 'itemId'> }

/** 手机回复中的 HTML 页面。浏览器直接显示，Android 显示卡片，点开后在隔离的全屏页中运行。 */
export function InlineHtml({ source, path, title, openFile }: {
  source: PageSource | undefined; path: string; title: string; openFile: (location: FileLocation) => void
}) {
  const itemId = useContext(ReplyItemContext)
  const enabled = useMobilePreferences((state) => state.showInlineHtml)
  const activeId = useApp((state) => state.activeId)
  const button = useRef<HTMLButtonElement>(null)
  const reply = source?.thread && { ...source.thread, itemId }
  const card = <MessageLink link={{ kind: 'file', path, open: () => openFile({ path, reply }) }} imageButton={{
    ref: button, className: 'qn-surface my-1 inline-flex min-h-11 max-w-full items-center gap-2 rounded-xl px-3 text-start text-qn-text',
  }}>
    <PanelTop size={18} className="shrink-0 text-qn-accent" aria-hidden /><span className="min-w-0 truncate">{title}</span>
  </MessageLink>
  // Android 主 WebView 的所有子框架都会收到 QnNative，绝不能在其中运行 Agent 写的脚本。
  if (!source || !enabled || !browserBuild || getWindowNativePort()) return <p>{card}</p>
  const key = JSON.stringify([activeId, source, itemId, path])
  return <InlineHtmlFrame key={key} pageKey={key} title={title} src="/web/html-preview" loading={<Loading />} fallback={card}
    load={(css, signal) => readInlineHtml(() => projectConnection(activeId), source.targetId, path, reply, css, signal)} />
}
