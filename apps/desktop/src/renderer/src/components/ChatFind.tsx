import { searchJump, type ContentHit, findChatMessages, t, type ItemView, type ThreadHistoryCursor } from '@qn/codex-client'
import { ArrowDown, ArrowUp, CornerLeftUp, RotateCw, Search, X } from 'lucide-react'
import { useSyncExternalStore, createContext, useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type ReactNode, type RefObject } from 'react'
import './chatFind.css'

// 不修改 React 管理的正文节点。查询跨越 Markdown 节点时保留整条消息的定位边框。
function highlightText(row: HTMLElement, query: string) {
  const registry = globalThis.CSS?.highlights
  if (!registry || typeof Highlight === 'undefined') return
  const name = 'qn-chat-match'
  const highlight = registry.get(name) ?? new Highlight()
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
  const needle = query.toLowerCase()
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent ?? ''
    const index = text.toLowerCase().indexOf(needle)
    if (index < 0 || index + query.length > text.length) continue
    const range = new Range()
    range.setStart(node, index)
    range.setEnd(node, index + query.length)
    highlight.add(range)
    registry.set(name, highlight)
    return () => {
      highlight.delete(range)
      if (!highlight.size) registry.delete(name)
    }
  }
}

const QuoteSearch = createContext<((before: string, text: string) => void) | null>(null)

export function FindQuote({ before, text }: { before: string; text: string }) {
  const open = useContext(QuoteSearch)
  return open && <button type="button" className="qn-find-quote" aria-label={t('查找引用原文')} data-qn-tip={t('查找引用原文')}
    onClick={() => open(before, text)}><CornerLeftUp size={14} aria-hidden /></button>
}

export const ChatFindTrigger = createContext<{
  ref: RefObject<HTMLButtonElement | null>
  'aria-expanded': boolean
  onClick: () => void
} | null>(null)

type Props = {
  /** 桌面主聊和侧聊将查找按钮放入顶栏。 */
  header?: ReactNode
  /** 手机终端聊天从操作菜单展开查找栏，不常驻按钮。 */
  openRef?: RefObject<(() => void) | null>
  children: ReactNode
  registerBackHandler?: (close: () => void) => () => void
  tools?: ReactNode
  searchKey?: string
  chatKey: string | null
  visible?: boolean
  items?: readonly ItemView[]
  entries?: readonly { key: string }[]
  scrollRef: RefObject<HTMLDivElement | null>
  cursor?: ThreadHistoryCursor | string | null
  loadEarlier: () => Promise<void>
  onJump: (key: string) => void
}

type Request = { query: string; before?: string; hit?: ContentHit }
const noItems: ItemView[] = []

/** 查找栏放在滚动区外。按消息 ID 定位，虚拟列表先挂载目标所在的窗口。 */
export function ChatFind({ searchKey, children, header, openRef, tools, registerBackHandler, chatKey, visible = true, items = noItems, entries, scrollRef, cursor, loadEarlier, onJump }: Props) {
  const [request, setRequest] = useState<Request | null>(null)
  const [selection, setSelection] = useState<string>()
  const [pause, setPause] = useState<'retry' | 'more'>()
  const restoreFocus = useRef(false)
  const input = useRef<HTMLInputElement>(null)
  const opener = useRef<HTMLButtonElement>(null)
  const load = useRef(loadEarlier)
  const jump = useRef(onJump)
  const scanned = useRef(new Set<string>())
  const query = request?.query.trim() ?? ''
  const page = typeof cursor === 'string' ? cursor : cursor && ('turns' in cursor
    ? cursor.turns : JSON.stringify([cursor.turn.id, cursor.items]))
  const matches = useMemo(() => findChatMessages(items, query, request?.before, entries), [items, entries, query, request?.before])
  const hit = request?.hit
  const pending = useSyncExternalStore(searchJump.subscribe, searchJump.get)
  const located = useMemo(() => {
    if (!hit || hit.child) return
    const role = hit.role === 'user' ? 'user' : 'agent'
    const ids = new Set(items.filter((item) => item.kind === role).map((item) => item.id))
    return matches.filter((id) => ids.has(id)).at(-1 - hit.occurrence)
  }, [hit, items, matches])
  const selected = selection ? matches.indexOf(selection) : -1
  // 旧记录只有引用文本。来源未确认或存在多个候选时，不自动选中任意一条。
  const index = hit ? (located ? matches.indexOf(located) : -1) : selected >= 0 ? selected : request?.before && (page || matches.length !== 1) ? -1 : matches.length - 1
  const id = matches[index]

  const open = useCallback((before?: string, text = '') => {
    setRequest({ query: text, before })
    setSelection(undefined)
    setPause(undefined)
    scanned.current.clear()
  }, [])
  const close = useCallback(() => {
    restoreFocus.current = true
    setRequest(null)
  }, [])
  const opened = request !== null
  useEffect(() => {
    if (opened) return registerBackHandler?.(close)
  }, [opened, close, registerBackHandler])
  useLayoutEffect(() => {
    load.current = loadEarlier
    jump.current = onJump
  })
  useLayoutEffect(() => { setRequest(null) }, [chatKey, visible])
  useEffect(() => {
    if (!pending || !visible || !items.length || pending.key !== searchKey || searchJump.get() !== pending) return
    searchJump.set()
    scanned.current.clear()
    setPause(undefined)
    setSelection(undefined)
    setRequest({ query: pending.hit.snippet, hit: pending.hit })
  }, [pending, visible, searchKey, items.length, chatKey])
  useLayoutEffect(() => {
    if (opened) input.current?.focus({ preventScroll: true })
    else if (restoreFocus.current) opener.current?.focus({ preventScroll: true })
    restoreFocus.current = false
  }, [opened])

  const focusSearch = useCallback(() => {
    if (!input.current) open()
    else { input.current.focus(); input.current.select() }
  }, [open])
  useImperativeHandle(openRef, () => focusSearch, [focusSearch])
  useEffect(() => {
    if (!visible) return
    const handle = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.shiftKey || event.altKey || !(event.metaKey || event.ctrlKey) ||
        event.key.toLowerCase() !== 'f' || !(event.target instanceof Element)) return
      const scope = scrollRef.current?.closest('[data-chat-find-scope]')
      if (!scope || event.target.closest('[data-chat-find-scope]') !== scope) return
      event.preventDefault()
      focusSearch()
    }
    document.addEventListener('keydown', handle)
    return () => document.removeEventListener('keydown', handle)
  }, [visible, scrollRef, focusSearch])

  // 每次只追读一页，关闭、换会话和改变查询均会取消后续读取。游标无进展时允许手工重试。
  useEffect(() => {
    if (!visible || !query || !page || pause || located || hit?.child) return
    if (scanned.current.size >= 20) { setPause('more'); return }
    let cancelled = false
    const timer = setTimeout(async () => {
      if (!scanned.current.has(page)) {
        scanned.current.add(page)
        try {
          await load.current()
        } catch {
          if (!cancelled) setPause('retry')
          return
        }
      }
      // 新页已提交时，游标变化会清理本次 effect；没有新页时停止。
      if (!cancelled) retry = setTimeout(() => setPause('retry'), 300)
    }, scanned.current.size ? 50 : 320)
    let retry: ReturnType<typeof setTimeout> | undefined
    return () => { cancelled = true; clearTimeout(timer); clearTimeout(retry) }
  }, [visible, request, query, page, pause, located, hit])

  // 跳转可能先切换历史窗口。绘制前提交新窗口，避免标记匹配项时读到上一页的 DOM。
  useLayoutEffect(() => {
    const box = scrollRef.current
    if (!id || !box || !visible) return
    jump.current(id)
    let marked: HTMLElement | undefined
    let clearText: (() => void) | undefined
    const mark = () => {
      marked = Array.from(box.querySelectorAll<HTMLElement>('[data-chat-entry]')).find((entry) => entry.dataset.chatEntry === id)
      if (!marked) return
      marked.dataset.findResult = ''
      clearText = highlightText(marked, query)
    }
    const frame = requestAnimationFrame(mark)
    return () => {
      cancelAnimationFrame(frame)
      if (marked) delete marked.dataset.findResult
      clearText?.()
    }
  }, [id, query, visible, scrollRef])

  function move(delta: number) {
    if (hit) setRequest({ query })
    if (matches.length) setSelection(matches[index < 0 ? (delta > 0 ? 0 : matches.length - 1) : (index + delta + matches.length) % matches.length])
  }
  const status = pause === 'retry' ? t('加载历史失败') : pause === 'more' ? t('继续查找历史')
    : page && query ? t('正在查找更早消息…') : query && !matches.length ? t('未找到匹配消息')
      : request?.before ? t('查找引用原文') : t('查找对话正文')

  const canFind = items.length > 0 || !!cursor || opened
  const showInlineButton = !header && !openRef
  return <QuoteSearch.Provider value={open}>
    {header && <ChatFindTrigger.Provider value={canFind ? {
      ref: opener, 'aria-expanded': opened, onClick: () => opened ? close() : open(),
    } : null}>{header}</ChatFindTrigger.Provider>}
    {hit && !located && (hit.child || !page || pause) && <div role="status" className="px-3 py-1 text-sm text-qn-muted">
      {hit.child ? t('命中子代理消息，已打开所属主对话') : t('未定位到原消息，已打开对话')}
    </div>}
    {(opened || tools || (showInlineButton && canFind)) && <div className="qn-chat-find" role="search">
      {request ? <>
        <input ref={input} value={request.query} aria-label={t('查找对话正文')} placeholder={t('查找对话正文')}
          onChange={(event) => open(undefined, event.target.value)} onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Escape') close()
            else if (event.key === 'Enter') move(event.shiftKey ? -1 : 1)
            else return
            event.preventDefault()
            event.stopPropagation()
          }} />
        <span role="status" data-qn-tip={status} aria-label={status}>{index + 1}/{matches.length}{query && page && !pause && !located && !hit?.child && '…'}</span>
        {pause && <button type="button" aria-label={t('继续查找历史')} data-qn-tip={status} onClick={() => {
          scanned.current.clear()
          setPause(undefined)
        }}><RotateCw size={15} aria-hidden /></button>}
        <button type="button" aria-label={t('上条匹配消息')} disabled={!matches.length} onClick={() => move(-1)}><ArrowUp size={16} aria-hidden /></button>
        <button type="button" aria-label={t('下条匹配消息')} disabled={!matches.length} onClick={() => move(1)}><ArrowDown size={16} aria-hidden /></button>
        <button type="button" aria-label={t('关闭对话查找')} onClick={close}><X size={16} aria-hidden /></button>
      </> : <>
        {tools}
        {showInlineButton && <button type="button" ref={opener} aria-label={t('查找对话正文')} data-qn-tip={t('查找对话正文')} onClick={() => open()}>
          <Search size={15} aria-hidden />
        </button>}
      </>}
    </div>}
    {children}
  </QuoteSearch.Provider>
}
