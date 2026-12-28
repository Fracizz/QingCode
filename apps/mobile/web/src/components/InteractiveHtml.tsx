import { t } from '@qn/codex-client'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { prepareHtmlPreview } from '@qn/codex-client/browser/htmlPreview'
import { browserBuild } from '../browserGateway'
import { callDevice } from '../client'
import { getWindowNativePort } from '../native'
import { makeId } from '../state'
import { useApp } from '../store'
import { Loading, Note } from './ui'

type Props = { html: string; title: string; notice: string }
const frameClass = 'block min-h-0 w-full flex-1 border-0'

export function InteractiveHtml({ html, title, notice }: Props) {
  const [failed, setFailed] = useState(false)
  const frame = useRef<HTMLIFrameElement>(null)
  // Android 主 WebView 的所有子框都会收到 QnNative，绝不能在其中运行文件脚本。
  const native = !!getWindowNativePort() || (!browserBuild && import.meta.env.PROD)
  useEffect(() => {
    if (!native) return
    const id = makeId()
    let active = true
    void callDevice<string>('preview.html', { id, title, html, notice, sourceLabel: t('查看源码') }, 0)
      .then((action) => {
        if (!active) return
        if (action === 'source') useApp.getState().setViewerView('source')
        else if (action === 'close') useApp.getState().closeViewer()
        else setFailed(true)
      }).catch(() => { if (active) setFailed(true) })
    return () => {
      active = false
      void callDevice('preview.close', { id }).catch(() => {})
    }
  }, [native, html, title, notice])

  useLayoutEffect(() => {
    const element = frame.current
    if (failed || !element || !browserBuild || native) return
    const timeout = setTimeout(() => setFailed(true), 10000)
    const ready = (event: MessageEvent) => {
      if (!event.source || event.source !== element.contentWindow || event.origin !== 'null' ||
          event.data !== 'qn-html-preview' || !event.ports[0]) return
      cleanup()
      event.ports[0].postMessage(html)
      event.ports[0].close()
    }
    const cleanup = () => {
      clearTimeout(timeout)
      window.removeEventListener('message', ready)
    }
    window.addEventListener('message', ready)
    return cleanup
  }, [native, html, failed])

  if (failed) return <>
    <Note message={t('交互预览不可用，已显示静态页面')} tone="warn" />
    <iframe title={title} sandbox="" srcDoc={prepareHtmlPreview(html).document} className={frameClass} />
  </>
  if (native) return <Loading />
  // 本地 Vite 开发没有手机网关的独立预览页。
  return <iframe ref={frame} title={title} sandbox="allow-scripts" className={frameClass}
    referrerPolicy="no-referrer" {...(browserBuild ? { src: '/web/html-preview' } : { srcDoc: html })} />
}
