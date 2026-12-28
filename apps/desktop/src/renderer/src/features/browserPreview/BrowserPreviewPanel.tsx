import { useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Check, Globe, History, KeyRound, MousePointer2, RotateCw, SquareDashed, SlidersHorizontal, X } from 'lucide-react'
import { t } from '@qn/codex-client'
import { browserPreviewZoomShortcut, isLoopbackUrl, type BrowserCredentialOffer, type BrowserPickerMode, type BrowserPreviewEvent, type BrowserPreviewZoomAction } from '../../../../shared/browserPreview'
import type { BrowserPreviewDocument } from '../../store/browserPreview'
import { Collapse } from '../../components/Collapse'
import { Tip } from '../../components/primitives'
import { EmptyState, ErrorNote, IconButton, Spinner } from '../../components/ui'
import { useBrowserPreviewObscured } from '../../hooks/useBrowserPreviewObscured'
import { cn } from '../../lib/cn'
import { friendlyError } from '../../lib/errors'
import { useSetting } from '../settings/settingsStore'
import { BrowserAddressHistory, useBrowserAddressHistory } from './BrowserAddressHistory'
import { BrowserCredentialSuggestions, BrowserCredentialsDialog } from './BrowserCredentialsDialog'
import {
  formatPreviewSelection, parsePreviewAddress, phonePreset, previewMarkers, previewScreenshotFile, replacePreviewOrigin, upsertPreviewNote,
  type PhoneViewport, type PreviewDevice, type PreviewNote,
} from './previewModel'
import { PreviewNotes } from './PreviewNotes'
import { PreviewViewControls } from './PreviewViewControls'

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
  targetId?: string | null
  draftKey: string | null
  annotationBlock?: string
  initialUrl?: string
  document?: BrowserPreviewDocument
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
type PageStatus = 'empty' | 'opening' | 'loading' | 'ready' | 'failed'

const EMPTY_NAVIGATION = { canGoBack: false, canGoForward: false }
const SUCCESS_NOTICE_MS = 4000
// 短时间内连续换站点超过次数时停下来提示。
const MAX_FOLLOWS = 3
const FOLLOW_WINDOW_MS = 10_000

function releaseResolution(release?: BrowserPreviewResolution['release']): void {
  if (release) void Promise.resolve().then(release).catch(() => {})
}

export function BrowserPreviewPanel(props: BrowserPreviewPanelProps) {
  return <BrowserPreviewSurface key={props.scopeKey} {...props} />
}

function BrowserPreviewSurface({
  targetId, draftKey, annotationBlock, initialUrl, document: previewDocument, suspended: inactive, canAttachScreenshot = true, resolveUrl, onNavigate, onAddAnnotation, onClose,
}: BrowserPreviewPanelProps) {
  const browser = window.qn?.browserPreview
  const target = targetId ?? 'local'
  const addressHistory = useBrowserAddressHistory(target)
  const sendKey = useSetting((settings) => settings.general.sendKey)
  const [input, setInput] = useState(previewDocument?.name ?? initialUrl ?? '')
  const [historyQuery, setHistoryQuery] = useState<string | null>(null)
  const [suggestLogin, setSuggestLogin] = useState(false)
  const [accountsOpen, setAccountsOpen] = useState(false)
  const [credentialOffer, setCredentialOffer] = useState<BrowserCredentialOffer | null>(null)
  const [owner, setOwner] = useState<string | null>(null)
  const [zoom, setZoom] = useState(100)
  const [device, setDevice] = useState<PreviewDevice>('responsive')
  const [phone, setPhone] = useState<PhoneViewport>(() => phonePreset('19.5:9', 390))
  const viewport = device === 'phone' ? phone : null
  const [viewControlsOpen, setViewControlsOpen] = useState(false)
  const viewControlsId = useId()
  const [status, setStatus] = useState<PageStatus>('empty')
  const [{ canGoBack, canGoForward }, setNavigation] = useState(EMPTY_NAVIGATION)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState(0)
  const [selecting, setSelecting] = useState<BrowserPickerMode | false>(false)
  const lastMode = useRef<BrowserPickerMode>('element')
  // 批注列表只属于选取第一处时的草稿，全部填写后一次加入对话。
  const [notes, setNotes] = useState<PreviewNote[]>([])
  const [notesDraft, setNotesDraft] = useState<string | null>(null)
  const [focusNote, setFocusNote] = useState<string | null>(null)
  // 一次只展开一处编辑，其余收成摘要，避免条目一多就把网页挤小。
  const [activeNote, setActiveNote] = useState<string | null>(null)
  const [pageUrl, setPageUrl] = useState('')
  const [annotationError, setAnnotationError] = useState<string | null>(null)
  const pane = useRef<HTMLDivElement>(null)
  const obscured = useBrowserPreviewObscured(!inactive, pane)
  const suspended = inactive || obscured
  const address = useRef<HTMLInputElement>(null)
  const accountButton = useRef<HTMLButtonElement>(null)
  const selectButton = useRef<HTMLButtonElement>(null)
  const regionButton = useRef<HTMLButtonElement>(null)
  const pickerButton = () => lastMode.current === 'region' ? regionButton.current : selectButton.current
  const noteList = useRef<HTMLOListElement>(null)
  const restorePickerFocus = useRef(false)
  const dirtyInput = useRef(false)
  const page = useRef<LivePage | null>(null)
  const lastAddress = useRef(initialUrl ?? '')
  const generation = useRef(0)
  const resolvingRoute = useRef(false)
  const resolvingAddress = useRef(false)
  const follows = useRef({ since: 0, count: 0 })
  const pickingDraft = useRef<string | null>(null)
  // 重新选取时替换原元素或区域，保留已写的意见。
  const repickNote = useRef<string | null>(null)

  const closePage = useCallback(() => {
    const previous = page.current
    if (!previous) return
    page.current = null
    previous.unsubscribe?.()
    if (browser) void browser.close(previous.owner).catch(() => {})
    releaseResolution(previous.release)
  }, [browser])

  const open = async (requested: string, remember = false) => {
    const original = parsePreviewAddress(requested)
    if (!original) {
      setError(t('请输入有效的 HTTP(S) 地址或端口。'))
      address.current?.focus()
      return
    }
    if (!browser) return
    if (remember) addressHistory.remember(original.href)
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
    setSuggestLogin(false)
    setCredentialOffer(null)
    setError(null)
    setSuccess(0)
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
        setZoom(100)
        setNavigation(EMPTY_NAVIGATION)
        setStatus('opening')
        page.current = live
        const unsubscribe = route.onClosed?.(() => {
          if (page.current !== live) return
          closePage()
          setOwner(null)
          setNavigation(EMPTY_NAVIGATION)
          if (resolvingAddress.current) return
          setStatus('failed')
          setSelecting(false)
          pickingDraft.current = null
          setError(t('远程网页连接已断开，点击刷新重新连接。'))
        })
        if (page.current !== live) {
          unsubscribe?.()
          return
        }
        live.unsubscribe = unsubscribe
      }
      const opened = await browser.open(live.owner, resolved.href, {
        lockOrigin: route.restrictOrigin,
        ...(browser.credentials && { credentialsTarget: target, originalOrigin: original.origin }),
      })
      if (request !== generation.current || page.current !== live) return
      if (opened) {
        setOwner(live.owner)
      } else {
        closePage()
        setOwner(null)
        setNavigation(EMPTY_NAVIGATION)
        setStatus('failed')
        setError((message) => message ?? t('无法打开网页。请检查网址或服务器。'))
      }
    } catch (failure) {
      if (request !== generation.current) return
      resolvingRoute.current = false
      resolvingAddress.current = false
      closePage()
      setOwner(null)
      setNavigation(EMPTY_NAVIGATION)
      setStatus('failed')
      setError(friendlyError(failure, t('无法打开网页。请检查网址或服务器。')))
    }
  }

  // 登录等流程会跳到目标机的另一个端口，按用户输入新地址处理，为它另建转发。
  const followForwarded = (href: string): boolean => {
    const url = new URL(href)
    if (!resolveUrl || !isLoopbackUrl(url)) return false
    // 不同端口的网页各自保存登录状态，互相跳转时可能停不下来。
    const now = Date.now()
    if (now - follows.current.since > FOLLOW_WINDOW_MS) follows.current = { since: now, count: 0 }
    if (follows.current.count >= MAX_FOLLOWS) return false
    follows.current.count += 1
    if (url.hostname === '0.0.0.0') url.hostname = 'localhost'
    void open(url.href)
    return true
  }

  // 文档模式只加载文件内容：不解析地址、不转发端口，也不提供批注。
  const openDocument = async (doc: BrowserPreviewDocument) => {
    if (!browser) return
    const request = ++generation.current
    resolvingRoute.current = false
    resolvingAddress.current = false
    cancelPicking()
    closePage()
    setOwner(null)
    setZoom(100)
    setNavigation(EMPTY_NAVIGATION)
    setInput(doc.name)
    setStatus('opening')
    setError(null)
    setSuccess(0)
    const placeholder = new URL('about:blank')
    const live: LivePage = { owner: crypto.randomUUID(), original: placeholder, resolved: placeholder, lockOrigin: true }
    page.current = live
    const opened = await browser.openDocument(live.owner, doc.html).catch(() => false)
    if (request !== generation.current || page.current !== live) return
    if (opened) {
      setOwner(live.owner)
      return
    }
    closePage()
    setStatus('failed')
    setError(t('无法在网页预览中打开此文件。'))
  }

  const handleEvent = useEffectEvent((event: BrowserPreviewEvent) => {
    const live = page.current
    if (!live || event.owner !== live.owner) return
    // 等待新转发时，旧网页仍可能完成加载，不能把地址栏改回旧页。
    if (resolvingRoute.current && (event.type === 'loading' || event.type === 'navigation' || event.type === 'error')) return
    // 解析新地址时，旧页面仍可能发出事件。保留用户刚提交的地址和加载状态。
    if (resolvingAddress.current && (event.type === 'loading' || event.type === 'navigation' || event.type === 'error')) return
    switch (event.type) {
      case 'zoom':
        setZoom(event.percent)
        return
      case 'loading':
        if (!event.loading) setNavigation({ canGoBack: event.canGoBack, canGoForward: event.canGoForward })
        setStatus((previous) => event.loading ? 'loading' : previous === 'failed' ? previous : 'ready')
        return
      case 'navigation': {
        setSuggestLogin(false)
        const nextUrl = replacePreviewOrigin(event.url, live.resolved, live.original)
        live.navigated = true
        setNavigation({ canGoBack: event.canGoBack, canGoForward: event.canGoForward })
        setStatus((previous) => previous === 'opening' ? 'ready' : previous)
        lastAddress.current = nextUrl
        setPageUrl(nextUrl)
        onNavigate?.(nextUrl)
        if (!dirtyInput.current) setInput(nextUrl)
        return
      }
      case 'error':
        if (event.code === 'outside-forwarded-origin' || event.code === 'navigation-blocked') {
          if (event.code === 'outside-forwarded-origin' && followForwarded(event.url)) return
          setError(event.code === 'outside-forwarded-origin'
            ? t('网页要跳转到 {url}，不在当前转发的站点内。如需访问，请在地址栏输入该地址。', { url: new URL(event.url).origin })
            : previewDocument ? t('文件预览不能跳转到其他页面。') : t('只允许打开 HTTP(S) 网页。'))
          // 文件预览使用 data: 地址，主进程不会上报 HTTP 导航。拦截外链时保留当前文档。
          if (!previewDocument && !live.navigated) setStatus('failed')
          return
        }
        if (event.code === 'renderer-gone') setNavigation(EMPTY_NAVIGATION)
        setError(previewDocument ? t('无法在网页预览中打开此文件。') : t('无法打开网页。请检查网址或服务器。'))
        setStatus('failed')
        return
      case 'login-suggestions':
        if (!resolvingAddress.current && !accountsOpen) setSuggestLogin(event.show)
        return
      case 'credential-offer':
        setSuggestLogin(false)
        if (!resolvingAddress.current) setCredentialOffer(event.offer)
        return
      case 'selection-cancelled':
        pickingDraft.current = null
        repickNote.current = null
        setSelecting(false)
        if (!suspended) pickerButton()?.focus()
        return
      case 'selection': {
        const pickedFor = pickingDraft.current
        const replaceId = repickNote.current
        pickingDraft.current = null
        repickNote.current = null
        setSelecting(false)
        if (!pickedFor || draftKey !== pickedFor || suspended || (notes.length > 0 && notesDraft !== pickedFor)) return
        const url = new URL(replacePreviewOrigin(event.selection.url, live.resolved, live.original))
        const next = upsertPreviewNote(notes, { selection: event.selection, url }, replaceId, () => crypto.randomUUID())
        setAnnotationError(null)
        setNotes(next.notes)
        setNotesDraft(pickedFor)
        setActiveNote(next.id)
        setFocusNote(next.id)
        return
      }
      case 'window-hidden':
        generation.current += 1
        resolvingRoute.current = false
        resolvingAddress.current = false
        closePage()
        setHistoryQuery(null)
        setAccountsOpen(false)
        setCredentialOffer(null)
        if (onClose) {
          onClose()
          return
        }
        pickingDraft.current = null
        lastAddress.current = ''
        setInput('')
        setOwner(null)
        setNavigation(EMPTY_NAVIGATION)
        setSelecting(false)
        setNotes([])
        setNotesDraft(null)
        setActiveNote(null)
        setPageUrl('')
        setStatus('empty')
        setError(null)
        setSuccess(0)
    }
  })
  const openInitialUrl = useEffectEvent((url: string) => { void open(url) })
  const openInitialDocument = useEffectEvent((doc: BrowserPreviewDocument) => { void openDocument(doc) })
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
    if (previewDocument) openInitialDocument(previewDocument)
    else if (initialUrl) openInitialUrl(initialUrl)
  }, [previewDocument, initialUrl])

  const showPage = status === 'ready' || (status === 'loading' && !!page.current?.navigated)
  const historyOpen = historyQuery !== null && !suspended
  const currentOrigin = status === 'ready' && pageUrl ? parsePreviewAddress(pageUrl)?.origin : undefined
  const pageCovered = suspended || accountsOpen
  const changeZoom = (action: BrowserPreviewZoomAction) => {
    if (browser && owner && showPage && !pageCovered) void browser.zoom(owner, action).catch(() => {})
  }
  useLayoutEffect(() => {
    if (!browser || !owner || !pane.current) return
    const element = pane.current
    if (pageCovered || !showPage) {
      void browser.setBounds(owner, null).catch(() => {})
      return
    }
    let previous: string | undefined
    const sync = () => {
      const { x, y, width, height } = element.getBoundingClientRect()
      const bounds = width > 0 && height > 0 ? {
        x, y, width, height,
        ...(viewport && { viewport: { width: viewport.width, height: viewport.height } }),
      } : null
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
  }, [browser, owner, showPage, pageCovered, viewport])

  const cancelPicking = useCallback(() => {
    if (!pickingDraft.current) return
    pickingDraft.current = null
    repickNote.current = null
    setSelecting(false)
    const live = page.current
    if (browser && live) void browser.setSelecting(live.owner, false).catch(() => {})
  }, [browser])
  useEffect(() => {
    if (pickingDraft.current && (suspended || pickingDraft.current !== draftKey)) cancelPicking()
  }, [cancelPicking, draftKey, suspended])
  useLayoutEffect(() => {
    if (!focusNote) return
    const item = [...noteList.current?.children ?? []].find((child) => child instanceof HTMLElement && child.dataset.noteId === focusNote)
    item?.querySelector('textarea')?.focus()
    item?.scrollIntoView?.({ block: 'nearest' })
    setFocusNote(null)
  }, [focusNote])
  useLayoutEffect(() => {
    if (notes.length || !restorePickerFocus.current) return
    restorePickerFocus.current = false
    pickerButton()?.focus({ preventScroll: true })
  }, [notes.length])
  // 页面加载完或批注变化后，在网页里同步编号标记；整页刷新会清掉标记，所以按加载状态重发。
  const markers = JSON.stringify(previewMarkers(notes, pageUrl))
  useEffect(() => {
    if (!browser || !owner || status !== 'ready') return
    void browser.setMarkers(owner, JSON.parse(markers)).catch(() => {})
  }, [browser, owner, status, markers])

  const loading = status === 'opening' || status === 'loading'
  const draftMismatch = notes.length > 0 && draftKey !== notesDraft
  const unavailableDraft = annotationBlock ?? t('请先结束当前草稿操作，再添加批注。')
  let pickBlock: string | undefined
  if (previewDocument) pickBlock = t('HTML 文件预览不支持标注。')
  else if (loading) pickBlock = t('正在加载网页…')
  else if (status === 'failed') pickBlock = t('请刷新网页后再标注。')
  else if (status === 'empty') pickBlock = t('请先打开网页。')
  else if (!draftKey) pickBlock = unavailableDraft
  else if (draftMismatch) pickBlock = t('对话已切换，请返回原对话后添加批注')
  const canPick = !pickBlock

  const beginPicking = async (mode: BrowserPickerMode = lastMode.current, replaceId: string | null = null) => {
    const live = page.current
    if (!browser || !live || !draftKey || !canPick) return
    if (selecting) {
      cancelPicking()
      return
    }
    pickingDraft.current = draftKey
    repickNote.current = replaceId
    // 去标下一处时先收起正在编辑的一处；重选则保持展开，选好后原地替换。
    if (!replaceId) setActiveNote(null)
    lastMode.current = mode
    setSelecting(mode)
    setError(null)
    setSuccess(0)
    const hint = mode === 'region' ? t('拖动框选矩形区域 · Esc 退出') : t('点击或 Enter 选定 · ↑ ↓ 切换层级 · Esc 退出 · Ctrl+滚轮缩放')
    const accepted = await browser.setSelecting(live.owner, mode, hint).catch(() => false)
    if (!accepted && page.current === live && pickingDraft.current === draftKey) {
      cancelPicking()
      setError(t('暂时无法标注，请刷新后重试。'))
    }
  }

  const refresh = () => {
    const live = page.current
    if (previewDocument && (!live || status === 'failed')) {
      void openDocument(previewDocument)
      return
    }
    if (!browser || (!previewDocument && !lastAddress.current)) return
    if (!live || status === 'failed') {
      void open(lastAddress.current)
      return
    }
    cancelPicking()
    setError(null)
    setSuccess(0)
    void browser.reload(live.owner).catch(() => {
      if (page.current === live) setError(t('无法打开网页。请检查网址或服务器。'))
    })
  }

  const navigateHistory = (direction: 'goBack' | 'goForward') => {
    const live = page.current
    if (!browser || !live || loading || !(direction === 'goBack' ? canGoBack : canGoForward)) return
    setHistoryQuery(null)
    cancelPicking()
    dirtyInput.current = false
    setError(null)
    setSuccess(0)
    void browser[direction](live.owner).catch(() => {
      if (page.current === live) setError(t('无法打开网页。请检查网址或服务器。'))
    })
  }

  const clearNotes = () => {
    restorePickerFocus.current = true
    setNotes([])
    setNotesDraft(null)
    setActiveNote(null)
    setAnnotationError(null)
  }
  const removeNote = (id: string) => {
    if (notes.length === 1) {
      clearNotes()
      return
    }
    setNotes((previous) => previous.filter((note) => note.id !== id))
    if (activeNote === id) setActiveNote(null)
  }
  const activateNote = (id: string | null) => {
    setActiveNote(id)
    if (id) setFocusNote(id)
  }
  const updateNote = (id: string, patch: Partial<Pick<PreviewNote, 'comment' | 'includeScreenshot'>>) => {
    setNotes((previous) => previous.map((note) => note.id === id ? { ...note, ...patch } : note))
  }
  useEffect(() => {
    if (!success) return
    const timer = window.setTimeout(() => setSuccess(0), SUCCESS_NOTICE_MS)
    return () => window.clearTimeout(timer)
  }, [success])
  const addNotes = () => {
    if (!notes.length || notes.some((note) => !note.comment.trim())) return
    if (!notesDraft || draftKey !== notesDraft) {
      setAnnotationError(t('对话已切换，请返回原对话后添加批注'))
      return
    }
    // 逐条加入草稿；中途失败时只保留未加入的批注，避免重复添加。
    for (const [index, note] of notes.entries()) {
      const added = onAddAnnotation({
        draftKey: notesDraft,
        context: formatPreviewSelection(note.selection, note.url),
        comment: note.comment.trim(),
        screenshot: canAttachScreenshot && note.includeScreenshot
          ? previewScreenshotFile(note.selection.screenshot, note.selection.region ? 'region' : 'element')
          : undefined,
      })
      if (!added) {
        setNotes(notes.slice(index))
        setAnnotationError(t('对话已切换，请返回原对话后添加批注'))
        return
      }
    }
    clearNotes()
    setSuccess(notes.length)
  }

  const selectLabel = selecting === 'element' ? t('取消选取元素') : t('标注元素')
  const regionLabel = selecting === 'region' ? t('取消框选') : t('框选区域')
  const annotationNotice = draftMismatch
    ? (draftKey ? t('对话已切换，请返回原对话后添加批注') : unavailableDraft)
    : annotationError
  const submitAddress = (url: string) => {
    setHistoryQuery(null)
    void open(url, true)
  }
  const answerCredentialOffer = async (offer: BrowserCredentialOffer, save: boolean) => {
    const live = page.current
    const answer = browser?.credentials?.answerOffer
    if (!live || !answer) return
    setCredentialOffer(null)
    const saved = await answer(live.owner, offer.id, save).catch(() => false)
    if (save && !saved && page.current === live) setError(t('无法保存刚提交的网站账号。请检查系统密码存储后重试。'))
  }
  return (
    <section aria-label={t('浏览器')} className="@container flex min-h-0 min-w-0 flex-1 flex-col bg-qn-panel"
      onKeyDown={(event) => {
        if (owner && showPage && !pageCovered && !event.altKey && !event.nativeEvent.isComposing && (event.ctrlKey || event.metaKey)) {
          const action = browserPreviewZoomShortcut(event.key)
          if (action) {
            event.preventDefault()
            event.stopPropagation()
            changeZoom(action)
            return
          }
        }
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        if (!selecting) return
        cancelPicking()
        event.preventDefault()
        event.stopPropagation()
      }}>
      <form className="flex min-h-9 max-h-[40%] shrink-0 flex-col"
        onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setHistoryQuery(null) }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && historyOpen && !event.nativeEvent.isComposing) {
            event.preventDefault()
            event.stopPropagation()
            setHistoryQuery(null)
          }
        }}
        onSubmit={(event) => { event.preventDefault(); if (browser && !previewDocument && input.trim()) submitAddress(input) }}>
        <div className="qn-toolbar flex h-9 shrink-0 items-center gap-1 border-b border-qn-border bg-qn-sidebar px-2 @max-[400px]:gap-0 @max-[400px]:px-1">
          <IconButton size="sm" label={t('返回上一页')} disabled={!canGoBack || loading} onClick={() => navigateHistory('goBack')}>
            <ArrowLeft size={14} />
          </IconButton>
          <IconButton size="sm" label={t('前进到下一页')} disabled={!canGoForward || loading} onClick={() => navigateHistory('goForward')}>
            <ArrowRight size={14} />
          </IconButton>
          <IconButton size="sm" label={t('刷新')} disabled={status === 'empty' || loading} onClick={refresh}>
            <RotateCw size={14} className={cn(loading && 'animate-spin motion-reduce:animate-none')} />
          </IconButton>
          <div className="qn-input qn-toolbar flex h-7 min-w-0 flex-1 items-center py-0 pr-0.5 pl-2 has-[input:focus]:border-qn-accent has-[input:focus]:outline-qn-accent">
            <input ref={address} autoFocus={!initialUrl && !previewDocument && !suspended} aria-label={t('网页地址')}
              className="h-full min-w-0 flex-1 bg-transparent text-ui-sm outline-none placeholder:text-qn-muted"
              placeholder="http://localhost:5173" value={input} disabled={!browser} readOnly={!!previewDocument} spellCheck={false} autoComplete="off"
              onChange={(event) => {
                dirtyInput.current = true
                setInput(event.target.value)
                if (historyOpen || addressHistory.urls.length) setHistoryQuery(event.target.value)
              }} />
            <IconButton ref={addressHistory.trigger} size="sm" label={t('地址历史')} disabled={!browser || !!previewDocument}
              aria-expanded={historyOpen} aria-controls={historyOpen ? addressHistory.id : undefined}
              onClick={() => setHistoryQuery(historyOpen ? null : '')}><History size={14} /></IconButton>
            {browser?.credentials && !previewDocument && <IconButton ref={accountButton} size="sm" label={t('网站账号与密码')}
              onClick={() => { cancelPicking(); setHistoryQuery(null); setSuggestLogin(false); setAccountsOpen(true) }}><KeyRound size={14} /></IconButton>}
          </div>
          {/* 提示沿工具栏向左展开，避免被网页的原生视图遮挡。 */}
          <Tip label={pickBlock ?? selectLabel} side="left">
            <IconButton size="sm" ref={selectButton} label={selectLabel} tooltip={false}
              aria-pressed={selecting === 'element'} aria-description={pickBlock} className="aria-pressed:bg-qn-active aria-pressed:text-qn-text"
              disabled={!canPick || selecting === 'region'} onClick={() => void beginPicking('element')}>
              <MousePointer2 size={14} aria-hidden />
            </IconButton>
          </Tip>
          <Tip label={pickBlock ?? regionLabel} side="left">
            <IconButton size="sm" ref={regionButton} label={regionLabel} tooltip={false}
              aria-pressed={selecting === 'region'} aria-description={pickBlock} className="aria-pressed:bg-qn-active aria-pressed:text-qn-text"
              disabled={!canPick || selecting === 'element'} onClick={() => void beginPicking('region')}>
              <SquareDashed size={14} aria-hidden />
            </IconButton>
          </Tip>
          {owner && showPage && <IconButton size="sm" label={t('视口与缩放')} tooltipSide="top"
            aria-expanded={viewControlsOpen} aria-controls={viewControlsId} className="aria-expanded:bg-qn-active aria-expanded:text-qn-text"
            onClick={() => setViewControlsOpen((value) => !value)}><SlidersHorizontal size={14} /></IconButton>}
          {onClose && <>
            <span aria-hidden className="h-4 w-px shrink-0 bg-qn-border" />
            <IconButton size="sm" label={t('关闭浏览器')} onClick={onClose}><X size={14} /></IconButton>
          </>}
        </div>
        {/* 原生网页位于 DOM 上层，历史列表占用实际高度，让网页随剩余空间调整。 */}
        {historyOpen && <BrowserAddressHistory history={addressHistory} query={historyQuery}
          onClose={() => setHistoryQuery(null)} onChoose={submitAddress} />}
      </form>
      {owner && showPage && <Collapse id={viewControlsId} open={viewControlsOpen} className="shrink-0">
        <PreviewViewControls zoom={zoom} device={device} phone={phone} disabled={pageCovered}
          onZoom={changeZoom} onDeviceChange={setDevice} onPhoneChange={setPhone} />
      </Collapse>}
      {accountsOpen && browser?.credentials && <BrowserCredentialsDialog key={target} api={browser.credentials} target={target}
        currentOrigin={currentOrigin}
        owner={status === 'ready' ? owner : null} trigger={accountButton} onClose={() => setAccountsOpen(false)} />}
      {suggestLogin && currentOrigin && owner && browser?.credentials && !pageCovered && !credentialOffer && (
        <BrowserCredentialSuggestions key={owner} api={browser.credentials} target={target} origin={currentOrigin}
          owner={owner} onClose={() => setSuggestLogin(false)} onError={setError} />
      )}
      {credentialOffer && owner && browser?.credentials && !pageCovered && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-qn-border px-3 py-2 text-ui-sm text-qn-text">
          <p role="status" className="min-w-0 flex-1 break-all">
            {credentialOffer.update ? t('更新网站密码？') : t('保存网站账号？')}{' '}
            <bdi>{credentialOffer.origin}</bdi>{' · '}<bdi>{credentialOffer.username || t('仅密码')}</bdi>
          </p>
          <button type="button" className="qn-button-subtle" onClick={() => void answerCredentialOffer(credentialOffer, false)}>{t('暂不保存')}</button>
          <button type="button" className="qn-button" onClick={() => void answerCredentialOffer(credentialOffer, true)}>{credentialOffer.update ? t('更新密码') : t('保存')}</button>
        </div>
      )}
      {error && <ErrorNote message={error} variant="inline" onClose={() => setError(null)} />}
      {/* 操作提示直接浮在网页底部；这里只留读屏状态，避免出现提示条时网页视图被挤压重排。 */}
      <p role="status" className="sr-only">
        {selecting === 'region' && t('拖动框选矩形区域 · Esc 退出')}
        {selecting === 'element' && t('点击网页中的元素开始批注，按 Esc 退出选取。')}
      </p>
      <div className="grid min-h-0 flex-1 place-items-center overflow-hidden [container-type:size]">
        <div ref={pane} aria-busy={loading} className="grid min-h-0 w-full place-items-center overflow-hidden bg-qn-bg"
          style={viewport ? {
            width: `min(100cqw, ${viewport.width}px, 100cqh * ${viewport.width} / ${viewport.height})`,
            aspectRatio: `${viewport.width} / ${viewport.height}`,
          } : { height: '100%', maxWidth: device === 'tablet' ? 768 * zoom / 100 : undefined }}>
          {loading && <Spinner label={t('正在加载网页…')} />}
          {status === 'empty' && <EmptyState className="flex flex-col items-center gap-2">
            <Globe size={20} aria-hidden="true" />
            {browser ? t('输入网址、开发服务器地址或端口。') : t('内置浏览器不可用。')}
          </EmptyState>}
        </div>
      </div>
      {notes.length > 0 && <PreviewNotes notes={notes} activeId={activeNote} listRef={noteList} sendKey={sendKey}
        canAttachScreenshot={canAttachScreenshot} canPick={canPick && !selecting} canSubmit={!draftMismatch}
        notice={annotationNotice} onActivate={activateNote} onChange={updateNote} onRemove={removeNote}
        onRepick={(note) => void beginPicking(note.selection.region ? 'region' : 'element', note.id)}
        onPickMore={() => void beginPicking()} onClear={clearNotes} onSubmit={addNotes} />}
      {success > 0 && <div role="status" className="flex shrink-0 items-center gap-2 border-t border-qn-border px-3 py-1.5 text-ui-sm text-qn-muted">
        <Check size={14} className="shrink-0 text-qn-accent" aria-hidden />
        <span className="min-w-0 flex-1 truncate">
          {success > 1 ? t('已将 {count} 处批注添加到对话草稿', { count: success }) : t('已添加到对话草稿')}
        </span>
        {canPick && <button type="button"
          className="qn-press shrink-0 rounded-lg px-2 py-0.5 leading-5 text-qn-text hover:bg-qn-hover"
          onClick={() => void beginPicking()}>{t('继续标注')}</button>}
      </div>}
    </section>
  )
}
