import { createContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { HTML_FRAME_READY, INLINE_HTML_HEIGHT, inlineHtmlHeightFollower, t } from '@qn/codex-client'
import { INLINE_HTML_SIZE, INLINE_HTML_THEME, inlineHtmlThemeCss } from '@qn/codex-client/browser/htmlPreview'

const READY_TIMEOUT_MS = 10_000
const KEPT_HEIGHTS = 200
// 重新打开对话时先用上次的高度占位，避免滚动位置跳动。
const heights = new Map<string, number>()

function rememberHeight(key: string, height: number): void {
  heights.delete(key)
  heights.set(key, height)
  if (heights.size > KEPT_HEIGHTS) heights.delete(heights.keys().next().value!)
}

/** 正文所属回复的标识，读取保存的网页时用它找到对应版本。 */
export const ReplyItemContext = createContext<string | undefined>(undefined)

const isLight = () => getComputedStyle(document.documentElement).colorScheme === 'light'

function themeCss(element: Element): string {
  const root = getComputedStyle(document.documentElement)
  const text = getComputedStyle(element)
  const color = (name: string) => root.getPropertyValue(`--color-qn-${name}`).trim()
  return inlineHtmlThemeCss(isLight() ? 'light' : 'dark', {
    '--background': color('bg'), '--foreground': color('prose'),
    '--card': color('card'), '--card-foreground': color('text'),
    '--muted': color('panel'), '--muted-foreground': color('muted'),
    '--border': color('border'), '--primary': color('accent'), '--accent': color('accent'),
    '--success': color('ok'), '--warning': color('warn'), '--destructive': color('danger'),
    '--font-sans': text.fontFamily, '--font-size-base': text.fontSize,
  })
}

/**
 * 回复中的 HTML 页面，桌面与手机浏览器共用。在隔离的框架里运行，高度随内容变化，颜色跟随应用主题。
 * 同一位置的 load 固定，换页面时由调用方更换 key。
 */
export function InlineHtmlFrame({ pageKey, title, src, loading, fallback, actions, load }: {
  pageKey: string; title: string; src: string; loading: ReactNode; fallback: ReactNode; actions?: ReactNode
  load: (css: string, signal: AbortSignal) => Promise<string>
}) {
  const box = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined')
  const [page, setPage] = useState<string>()
  const [height, setHeight] = useState<number>()
  const [error, setError] = useState<string>()
  const [light, setLight] = useState(isLight)
  const read = useRef(load)

  useEffect(() => {
    if (near) return
    const observer = new IntersectionObserver(([entry]) => { if (entry?.isIntersecting) setNear(true) }, { rootMargin: '800px' })
    observer.observe(box.current!)
    return () => observer.disconnect()
  }, [near])

  useEffect(() => {
    if (!near) return
    const controller = new AbortController()
    const { signal } = controller
    read.current(themeCss(box.current!), signal).then((document) => {
      if (!signal.aborted) setPage(document)
    }, (cause: unknown) => {
      if (!signal.aborted) setError(cause instanceof Error && cause.message ? cause.message : t('无法读取页面文件'))
    })
    return () => controller.abort()
  }, [near])

  // 在框架开始加载前监听，承载页就绪后立即交付内容。
  useLayoutEffect(() => {
    if (page === undefined) return
    const follow = inlineHtmlHeightFollower()
    const timeout = setTimeout(() => setError(t('页面加载超时')), READY_TIMEOUT_MS)
    const receive = ({ source, origin, data, ports }: MessageEvent) => {
      if (!source || source !== frame.current?.contentWindow || origin !== 'null') return
      if (data === HTML_FRAME_READY && ports[0]) {
        ports[0].postMessage(page)
        ports[0].close()
      } else if (data?.type === INLINE_HTML_SIZE && Number.isFinite(data.height)) {
        clearTimeout(timeout)
        const next = follow(data.height, performance.now())
        rememberHeight(pageKey, next)
        setHeight(next)
      }
    }
    window.addEventListener('message', receive)
    return () => {
      clearTimeout(timeout)
      window.removeEventListener('message', receive)
    }
  }, [page, pageKey])

  const shown = height !== undefined
  useEffect(() => {
    if (!shown) return
    let sent = ''
    // 主题写在根元素的属性上，跟随系统切换时设置值不变，因此直接观察属性。
    const sync = () => {
      const css = themeCss(box.current!)
      if (css === sent) return
      sent = css
      setLight(isLight())
      frame.current?.contentWindow?.postMessage({ type: INLINE_HTML_THEME, css }, '*')
    }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, { attributes: true })
    return () => observer.disconnect()
  }, [shown])

  if (error !== undefined) return <p>{fallback} <span role="status" className="text-qn-muted">{error}</span></p>
  return (
    <div ref={box} data-inline-html data-image-skip className="group/html relative my-3"
      style={{ height: height ?? heights.get(pageKey) ?? INLINE_HTML_HEIGHT.initial }}>
      {!shown && <div className="absolute inset-0 flex items-center justify-center">{loading}</div>}
      {/* 不能加 allow-same-origin：不透明源让页面接触不到应用。首次上报高度前隐藏，避免浅色空白页闪烁。 */}
      {page !== undefined && <iframe ref={frame} src={src} title={title} sandbox="allow-scripts" referrerPolicy="no-referrer"
        className="block size-full border-0" style={{ visibility: shown ? 'visible' : 'hidden', colorScheme: light ? 'light' : 'dark' }} />}
      {actions}
    </div>
  )
}
