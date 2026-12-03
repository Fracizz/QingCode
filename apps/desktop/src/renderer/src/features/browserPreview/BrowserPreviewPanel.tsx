import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Globe, MousePointer2, RotateCw, X } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { BrowserPreviewEvent, BrowserPreviewSelection } from '../../../../shared/browserPreview'
import { Checkbox, EmptyState, ErrorNote, IconButton, Spinner } from '../../components/ui'
import { cn } from '../../lib/cn'
import { friendlyError } from '../../lib/errors'
import { formatPreviewSelection, parsePreviewAddress, previewScreenshotFile, replacePreviewOrigin } from './previewModel'

export type BrowserPreviewResolution = {
  url: string
  restrictOrigin?: boolean
  release?: () => void | Promise<void>
  onClosed?: (listener: () => void) => () => void
}

export type BrowserPreviewAnnotation = {
  draftKey: string
  context: string
  comment: string
  screenshot?: File
}

export type BrowserPreviewPanelProps = {
  scopeKey: string
  draftKey: string | null
  initialUrl?: string
  suspended?: boolean
  canAttachScreenshot?: boolean
  resolveUrl?: (url: string) => Promise<BrowserPreviewResolution>
  onNavigate?: (url: string) => void
  onAddAnnotation: (annotation: BrowserPreviewAnnotation) => boolean
  onClose?: () => void
}

type LivePage = {
  owner: string
  original: URL
  resolved: URL
  lockOrigin: boolean
  navigated?: boolean
  release?: BrowserPreviewResolution['release']
  unsubscribe?: () => void
}
type Annotation = { draftKey: string; selection: BrowserPreviewSelection; url: URL }
type PageStatus = 'empty' | 'opening' | 'loading' | 'ready' | 'failed'

function releaseResolution(release?: BrowserPreviewResolution['release']): void {
  if (release) void Promise.resolve().then(release).catch(() => {})
}

export function BrowserPreviewPanel(props: BrowserPreviewPanelProps) {
  return <BrowserPreviewSurface key={props.scopeKey} {...props} />
}

function BrowserPreviewSurface({
  draftKey, initialUrl, suspended, canAttachScreenshot = true, resolveUrl, onNavigate, onAddAnnotation, onClose,
}: BrowserPreviewPanelProps) {
  const browser = window.qn?.browserPreview
  const [input, setInput] = useState(initialUrl ?? '')
  const [owner, setOwner] = useState<string | null>(null)
  const [status, setStatus] = useState<PageStatus>('empty')
  const [canGoBack, setCanGoBack] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const [annotation, setAnnotation] = useState<Annotation | null>(null)
  const [comment, setComment] = useState('')
  const [includeScreenshot, setIncludeScreenshot] = useState(true)
  const [annotationError, setAnnotationError] = useState<string | null>(null)
  const pane = useRef<HTMLDivElement>(null)
  const address = useRef<HTMLInputElement>(null)
  const selectButton = useRef<HTMLButtonElement>(null)
  const commentInput = useRef<HTMLTextAreaElement>(null)
  const restorePickerFocus = useRef(false)
  const dirtyInput = useRef(false)
  const page = useRef<LivePage | null>(null)
  const lastAddress = useRef(initialUrl ?? '')
  const generation = useRef(0)
  const resolvingRoute = useRef(false)
  const resolvingAddress = useRef(false)
  const pickingDraft = useRef<string | null>(null)

  const closePage = useCallback(() => {
    const previous = page.current
    if (!previous) return
    page.current = null
    previous.unsubscribe?.()
    if (browser) void browser.close(previous.owner).catch(() => {})
    releaseResolution(previous.release)
  }, [browser])

  const open = async (requested: string) => {
    const original = parsePreviewAddress(requested)
    if (!original) {
      setError(t('请输入有效的 HTTP(S) 地址或端口。'))
      address.current?.focus()
      return
    }
    if (!browser) return
    const request = ++generation.current
    const previous = page.current
    const reuseForward = previous?.lockOrigin && previous.original.origin === original.origin
    resolvingRoute.current = !!resolveUrl && !reuseForward
    resolvingAddress.current = true
    cancelPicking()
    dirtyInput.current = false
    lastAddress.current = original.href
    onNavigate?.(original.href)
    setInput(original.href)
    setStatus('opening')
    setError(null)
    setSuccess(false)
    try {
      // 复用同源转发，保证历史记录里的本地端口仍能访问目标站点。
      const route: BrowserPreviewResolution = reuseForward
        ? { url: replacePreviewOrigin(original.href, previous.original, previous.resolved), restrictOrigin: true }
        : resolveUrl ? await resolveUrl(original.href) : { url: original.href }
      if (request !== generation.current) {
        releaseResolution(route.release)
        return
      }
      resolvingRoute.current = false
      resolvingAddress.current = false
      const resolved = parsePreviewAddress(route.url)
      if (!resolved) {
        releaseResolution(route.release)
        throw new Error(t('请输入有效的 HTTP(S) 地址或端口。'))
      }
      const lockOrigin = route.restrictOrigin === true
      const reusePage = previous && page.current === previous && (reuseForward || (
        !previous.lockOrigin && !lockOrigin && !previous.release && !route.release &&
        previous.original.origin === previous.resolved.origin && original.origin === resolved.origin
      ))
      const live: LivePage = reusePage ? previous : { owner: crypto.randomUUID(), original, resolved, lockOrigin, release: route.release }
      if (!reusePage) {
        closePage()
        setOwner(null)
        setCanGoBack(false)
        setStatus('opening')
        page.current = live
        const unsubscribe = route.onClosed?.(() => {
          if (page.current !== live) return
          closePage()
          setOwner(null)
          setCanGoBack(false)
          if (resolvingAddress.current) return
          setStatus('failed')
          setSelecting(false)
          pickingDraft.current = null
          setError(t('远程预览已断开，点击刷新重新连接。'))
        })
        if (page.current !== live) {
          unsubscribe?.()
          return
        }
        live.unsubscribe = unsubscribe
      }
      const opened = await browser.open(live.owner, resolved.href, { lockOrigin: route.restrictOrigin })
      if (request !== generation.current || page.current !== live) return
      if (opened) {
        setOwner(live.owner)
      } else {
        closePage()
        setOwner(null)
        setCanGoBack(false)
        setStatus('failed')
        setError((message) => message ?? t('无法打开网页。请检查地址和开发服务器。'))
      }
    } catch (failure) {
      if (request !== generation.current) return
      resolvingRoute.current = false
      resolvingAddress.current = false
      closePage()
      setOwner(null)
      setCanGoBack(false)
      setStatus('failed')
      setError(friendlyError(failure, t('无法打开网页。请检查地址和开发服务器。')))
    }
  }

  const handleEvent = useEffectEvent((event: BrowserPreviewEvent) => {
    const live = page.current
    if (!live || event.owner !== live.owner) return
    // 等待新转发时，旧网页仍可能完成加载，不能把地址栏改回旧页。
    if (resolvingRoute.current && (event.type === 'loading' || event.type === 'navigation' || event.type === 'error')) return
    // 解析新地址时，旧页面仍可能发出事件。保留用户刚提交的地址和加载状态。
    if (resolvingAddress.current && (event.type === 'loading' || event.type === 'navigation' || event.type === 'error')) return
    switch (event.type) {
      case 'loading':
        if (!event.loading) setCanGoBack(event.canGoBack)
        setStatus((previous) => event.loading ? 'loading' : previous === 'failed' ? previous : 'ready')
        return
      case 'navigation': {
        const nextUrl = replacePreviewOrigin(event.url, live.resolved, live.original)
        live.navigated = true
        setCanGoBack(event.canGoBack)
        setStatus((previous) => previous === 'opening' ? 'ready' : previous)
        lastAddress.current = nextUrl
        onNavigate?.(nextUrl)
        if (!dirtyInput.current) setInput(nextUrl)
        return
      }
      case 'error':
        if (event.code === 'outside-forwarded-origin' || event.code === 'navigation-blocked') {
          setError(event.code === 'outside-forwarded-origin' ? t('预览只能在当前转发的站点内跳转。') : t('预览只允许打开 HTTP(S) 网页。'))
          if (!live.navigated) setStatus('failed')
          return
        }
        if (event.code === 'renderer-gone') setCanGoBack(false)
        setError(t('无法打开网页。请检查地址和开发服务器。'))
        setStatus('failed')
        return
      case 'selection-cancelled':
        pickingDraft.current = null
        setSelecting(false)
        if (!suspended) selectButton.current?.focus()
        return
      case 'selection': {
        const pickedFor = pickingDraft.current
        pickingDraft.current = null
        setSelecting(false)
        if (!pickedFor || draftKey !== pickedFor || suspended) return
        const url = new URL(replacePreviewOrigin(event.selection.url, live.resolved, live.original))
        setComment('')
        setIncludeScreenshot(true)
        setAnnotationError(null)
        setAnnotation({ draftKey: pickedFor, selection: event.selection, url })
        return
      }
      case 'window-hidden':
        generation.current += 1
        resolvingRoute.current = false
        resolvingAddress.current = false
        closePage()
        if (onClose) {
          onClose()
          return
        }
        pickingDraft.current = null
        lastAddress.current = ''
        setInput('')
        setOwner(null)
        setCanGoBack(false)
        setSelecting(false)
        setAnnotation(null)
        setStatus('empty')
        setError(null)
        setSuccess(false)
    }
  })
  const openInitialUrl = useEffectEvent((url: string) => { void open(url) })
  useEffect(() => {
    const unsubscribe = browser?.onEvent(handleEvent)
    return () => {
      generation.current += 1
      resolvingRoute.current = false
      unsubscribe?.()
      closePage()
    }
  }, [browser, closePage])
  useEffect(() => {
    if (initialUrl) openInitialUrl(initialUrl)
  }, [initialUrl])

  const showPage = status === 'ready' || (status === 'loading' && !!page.current?.navigated)
  useLayoutEffect(() => {
    if (!browser || !owner || !pane.current) return
    const element = pane.current
    if (suspended || !showPage) {
      void browser.setBounds(owner, null).catch(() => {})
      return
    }
    let previous: string | undefined
    const sync = () => {
      const { x, y, width, height } = element.getBoundingClientRect()
      const bounds = width > 0 && height > 0 ? { x, y, width, height } : null
      const serialized = JSON.stringify(bounds)
      if (previous === serialized) return
      previous = serialized
      void browser.setBounds(owner, bounds).catch(() => {})
    }
    sync()
    const resize = new ResizeObserver(sync)
    for (let ancestor: HTMLElement | null = element; ancestor; ancestor = ancestor.parentElement) resize.observe(ancestor)
    window.addEventListener('resize', sync)
    window.addEventListener('scroll', sync, true)
    return () => {
      resize.disconnect()
      window.removeEventListener('resize', sync)
      window.removeEventListener('scroll', sync, true)
    }
  }, [browser, owner, showPage, suspended])

  const cancelPicking = useCallback(() => {
    if (!pickingDraft.current) return
    pickingDraft.current = null
    setSelecting(false)
    const live = page.current
    if (browser && live) void browser.setSelecting(live.owner, false).catch(() => {})
  }, [browser])
  useEffect(() => {
    if (pickingDraft.current && (suspended || pickingDraft.current !== draftKey)) cancelPicking()
  }, [cancelPicking, draftKey, suspended])
  useLayoutEffect(() => {
    if (annotation) commentInput.current?.focus({ preventScroll: true })
    if (!annotation && restorePickerFocus.current) {
      restorePickerFocus.current = false
      selectButton.current?.focus({ preventScroll: true })
    }
  }, [annotation])

  const beginPicking = async () => {
    const live = page.current
    if (!browser || !live || !draftKey) return
    if (selecting) {
      cancelPicking()
      return
    }
    pickingDraft.current = draftKey
    setSelecting(true)
    setError(null)
    setSuccess(false)
    const accepted = await browser.setSelecting(live.owner, true).catch(() => false)
    if (!accepted && page.current === live && pickingDraft.current === draftKey) {
      cancelPicking()
      setError(t('暂时无法选取元素，请刷新后重试。'))
    }
  }

  const refresh = () => {
    const live = page.current
    if (!browser || !lastAddress.current) return
    if (!live || status === 'failed') {
      void open(lastAddress.current)
      return
    }
    cancelPicking()
    setError(null)
    setSuccess(false)
    void browser.reload(live.owner).catch(() => {
      if (page.current === live) setError(t('无法打开网页。请检查地址和开发服务器。'))
    })
  }

  const goBack = () => {
    const live = page.current
    if (!browser || !live || !canGoBack) return
    cancelPicking()
    dirtyInput.current = false
    setError(null)
    setSuccess(false)
    void browser.goBack(live.owner).catch(() => {
      if (page.current === live) setError(t('无法打开网页。请检查地址和开发服务器。'))
    })
  }

  const dismissAnnotation = () => {
    restorePickerFocus.current = true
    setAnnotation(null)
  }
  const addAnnotation = () => {
    if (!annotation || !comment.trim()) return
    const screenshot = canAttachScreenshot && includeScreenshot
      ? previewScreenshotFile(annotation.selection.screenshot)
      : undefined
    if (draftKey !== annotation.draftKey || !onAddAnnotation({
      draftKey: annotation.draftKey,
      context: formatPreviewSelection(annotation.selection, annotation.url),
      comment: comment.trim(),
      screenshot,
    })) {
      setAnnotationError(t('对话已切换，请返回原对话后添加批注'))
      return
    }
    dismissAnnotation()
    setSuccess(true)
  }

  const loading = status === 'opening' || status === 'loading'
  const capture = canAttachScreenshot ? annotation?.selection.screenshot : undefined
  const selectLabel = selecting ? t('取消选取元素') : t('标注元素')
  const annotationNotice = annotation && draftKey !== annotation.draftKey
    ? (draftKey ? t('对话已切换，请返回原对话后添加批注') : t('请先结束当前草稿操作，再添加批注。'))
    : annotationError
  return (
    <section aria-label={t('网页预览')} className="@container flex min-h-0 min-w-0 flex-1 flex-col bg-qn-panel"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        if (annotation) dismissAnnotation()
        else if (selecting) cancelPicking()
        else return
        event.preventDefault()
        event.stopPropagation()
      }}>
      <form className="qn-toolbar flex h-9 shrink-0 items-center gap-1 border-b border-qn-border bg-qn-sidebar px-2"
        onSubmit={(event) => { event.preventDefault(); void open(input) }}>
        <IconButton size="sm" label={t('返回上一页')} disabled={!canGoBack || loading} onClick={goBack}>
          <ArrowLeft size={14} />
        </IconButton>
        <input ref={address} autoFocus={!initialUrl && !suspended} aria-label={t('网页地址')}
          className="qn-input h-7 min-w-0 flex-1 px-2 py-0 text-ui-sm placeholder:text-qn-muted"
          placeholder="http://localhost:5173" value={input} disabled={!browser} spellCheck={false} autoComplete="off"
          onChange={(event) => { dirtyInput.current = true; setInput(event.target.value) }} />
        <IconButton size="sm" type="submit" label={t('打开网页')} disabled={!browser || !input.trim()}>
          <ArrowRight size={14} />
        </IconButton>
        <IconButton size="sm" label={t('刷新')} disabled={status === 'empty' || loading} onClick={refresh}>
          <RotateCw size={14} className={cn(loading && 'animate-spin motion-reduce:animate-none')} />
        </IconButton>
        <IconButton size="sm" ref={selectButton} label={selectLabel}
          aria-pressed={selecting} className={cn('@md:w-auto @md:gap-1.5 @md:px-2', selecting && 'bg-qn-active text-qn-text')}
          disabled={status !== 'ready' || !draftKey || !!annotation} onClick={() => void beginPicking()}>
          <MousePointer2 size={14} />
          <span className="hidden whitespace-nowrap text-ui-sm @md:inline">{selectLabel}</span>
        </IconButton>
        {onClose && <IconButton size="sm" label={t('关闭网页预览')} onClick={onClose}><X size={14} /></IconButton>}
      </form>
      {error && <ErrorNote message={error} variant="inline" onClose={() => setError(null)} />}
      {selecting && <p role="status" className="shrink-0 border-b border-qn-border px-3 py-2 text-ui-sm text-qn-muted">
        {t('点击网页中的元素开始批注，按 Esc 退出选取。')}
      </p>}
      <div ref={pane} className="grid min-h-0 flex-1 place-items-center overflow-hidden bg-qn-bg" aria-busy={loading}>
        {loading && <Spinner label={t('正在加载网页…')} />}
        {status === 'empty' && <EmptyState className="flex flex-col items-center gap-2">
          <Globe size={20} aria-hidden="true" />
          {browser ? t('输入开发服务器地址或端口即可预览。') : t('网页预览不可用。')}
        </EmptyState>}
      </div>
      {annotation && (
        <form aria-label={t('元素批注')} className="qn-scroll max-h-[50%] shrink-0 overflow-auto border-t border-qn-border px-3 py-2.5" onSubmit={(event) => {
          event.preventDefault()
          addAnnotation()
        }}>
          <div className="mx-auto grid max-w-2xl gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <div className="grid h-9 w-12 shrink-0 place-items-center overflow-hidden rounded-lg bg-qn-inset text-qn-muted">
                {capture && includeScreenshot
                  ? <img src={capture} alt={t('元素截图')} className="size-full object-scale-down" />
                  : <MousePointer2 size={16} aria-hidden />}
              </div>
              <div className="min-w-0">
                <div className="text-ui font-medium text-qn-text">{t('元素批注')}</div>
                <div className="truncate text-ui-sm text-qn-muted">
                  {annotation.selection.text || <code>{`<${annotation.selection.tag}>`}</code>}
                </div>
              </div>
            </div>
            <textarea ref={commentInput} rows={2} aria-label={t('批注内容')} placeholder={t('说明希望如何修改')}
              className="qn-input block w-full resize-none placeholder:text-qn-muted" value={comment}
              onChange={(event) => setComment(event.target.value)} />
            {annotationNotice && <p role="alert" className="text-ui-sm text-qn-warn">{annotationNotice}</p>}
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
              {capture && <Checkbox checked={includeScreenshot} onChange={setIncludeScreenshot}>{t('附上截图')}</Checkbox>}
              <div className="ml-auto flex max-w-full flex-wrap justify-end gap-1.5">
                <button type="button" className="qn-press rounded-lg px-2.5 py-1 text-ui-sm leading-5 text-qn-muted hover:bg-qn-hover hover:text-qn-text"
                  onClick={dismissAnnotation}>{t('取消')}</button>
                <button type="submit" className="qn-button px-2.5 py-1 text-ui-sm" disabled={!comment.trim() || draftKey !== annotation.draftKey}>
                  {t('添加到对话草稿')}
                </button>
              </div>
            </div>
          </div>
        </form>
      )}
      {success && <p role="status" className="shrink-0 border-t border-qn-border px-3 py-2 text-ui-sm text-qn-muted">
        {t('已添加到对话草稿')}
      </p>}
    </section>
  )
}
