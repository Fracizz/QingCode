import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { TableOfContents } from 'lucide-react'
import { t } from '@qn/codex-client'
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../components/primitives'
import { IconButton } from '../../components/ui'
import { cn } from '../../lib/cn'

export type OutlineItem = { id: string; level: number; text: string }

const COLLAPSED_KEY = 'qn-markdown-outline-collapsed'
const MIN_HEADINGS = 3
/** 标题进入顶部这段距离内即算当前小节。 */
const ACTIVE_OFFSET_PX = 32

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

function headingElements(preview: HTMLElement): HTMLElement[] {
  // 脚注区的标题只供读屏使用，不进大纲。
  return [...preview.querySelectorAll<HTMLElement>(':is(h1, h2, h3, h4, h5, h6)[id]:not(.sr-only)')]
}

/** 从渲染结果取标题，代码块里的 # 不会混入。缩进按文档里最高的标题级别计算。 */
export function readOutline(preview: HTMLElement): OutlineItem[] {
  const items = headingElements(preview).flatMap((element) => {
    const text = element.textContent.trim() || element.querySelector('img')?.alt
    return text ? [{ id: element.id, level: Number(element.tagName[1]), text }] : []
  })
  const top = Math.min(...items.map((item) => item.level))
  return items.map((item) => ({ ...item, level: item.level - top }))
}

/** 当前小节：最后一个越过顶部的标题；滚到底时取最后一个可见的标题。 */
function activeHeading(preview: HTMLElement): string | undefined {
  const headings = headingElements(preview)
  const { top, bottom } = preview.getBoundingClientRect()
  const atEnd = preview.scrollTop > 0 && preview.scrollTop + preview.clientHeight >= preview.scrollHeight - 1
  const limit = atEnd ? bottom : top + ACTIVE_OFFSET_PX
  return (headings.findLast((element) => element.getBoundingClientRect().top < limit) ?? headings[0])?.id
}

function OutlineList({ items, activeId, onSelect }: {
  items: OutlineItem[]
  activeId?: string
  onSelect: (id: string) => void
}) {
  const list = useRef<HTMLUListElement>(null)
  useEffect(() => {
    list.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
  }, [activeId])
  return (
    <ul ref={list} className="qn-scroll min-h-0 flex-1 overflow-y-auto px-1 pb-2">
      {items.map((item) => (
        <li key={item.id}>
          <button type="button" aria-current={item.id === activeId ? 'location' : undefined}
            style={{ paddingLeft: 8 + item.level * 12 }}
            className={cn('w-full rounded-lg py-1 pr-2 text-left text-ui-sm outline-none hover:bg-qn-hover hover:text-qn-text focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-qn-outline-hover',
              item.id === activeId ? 'bg-qn-active text-qn-text' : 'text-qn-muted')}
            onClick={() => onSelect(item.id)}>
            <span className="line-clamp-2 wrap-anywhere">{item.text}</span>
          </button>
        </li>
      ))}
    </ul>
  )
}

/**
 * Markdown 大纲。所在容器够宽时在右侧展开，可收起；窄容器里只留一个按钮，点开弹层。
 * 宽窄由外层的 @container 决定，正文右侧的让位也由外层按 data-qn-outline 处理。
 */
export function MarkdownOutline({ preview, content, onSelect }: {
  preview: RefObject<HTMLElement | null>
  content: string
  onSelect: (id: string) => void
}) {
  const [items, setItems] = useState<OutlineItem[]>([])
  const [activeId, setActiveId] = useState<string>()
  const [collapsed, setCollapsed] = useState(readCollapsed)
  const [menuOpen, setMenuOpen] = useState(false)
  const jumping = useRef(false)
  const jumped = useRef(false)

  useLayoutEffect(() => {
    if (!preview.current) return
    setItems(readOutline(preview.current))
    setActiveId(activeHeading(preview.current))
  }, [preview, content])

  useEffect(() => {
    const element = preview.current
    if (!element) return
    let frame = 0
    const update = () => {
      frame = 0
      // 跳转后保留用户点选的小节：靠近文末的标题滚不到顶部，按位置计算会标到别处。
      if (jumping.current) jumping.current = false
      else setActiveId(activeHeading(element))
    }
    const onScroll = () => { frame ||= requestAnimationFrame(update) }
    element.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      element.removeEventListener('scroll', onScroll)
      cancelAnimationFrame(frame)
    }
  }, [preview])

  if (items.length < MIN_HEADINGS) return null

  const select = (id: string) => {
    const before = preview.current?.scrollTop
    onSelect(id)
    // 位置没变就不会有滚动事件，不能误跳过用户之后的滚动。
    jumping.current = preview.current?.scrollTop !== before
    setActiveId(id)
  }
  const collapse = (value: boolean) => {
    setCollapsed(value)
    try {
      localStorage.setItem(COLLAPSED_KEY, value ? '1' : '0')
    } catch {
      // 存储不可用时只在本次运行内生效。
    }
  }
  const toggleClass = 'absolute right-3 top-2 z-10 bg-qn-panel'

  return <>
    {collapsed ? (
      <IconButton label={t('显示大纲')} size="sm" className={cn(toggleClass, 'hidden @2xl:inline-flex')}
        onClick={() => collapse(false)}>
        <TableOfContents size={14} />
      </IconButton>
    ) : (
      <nav aria-label={t('大纲')} data-qn-outline-open=""
        className="hidden w-56 shrink-0 flex-col border-l border-qn-border @2xl:flex">
        <div className="flex h-8 shrink-0 items-center justify-between pl-3 pr-1.5 text-ui-sm text-qn-muted">
          {t('大纲')}
          <IconButton label={t('收起大纲')} size="sm" onClick={() => collapse(true)}>
            <TableOfContents size={14} />
          </IconButton>
        </div>
        <OutlineList items={items} activeId={activeId} onSelect={select} />
      </nav>
    )}
    <PopoverRoot open={menuOpen} onOpenChange={setMenuOpen}>
      <PopoverTrigger asChild>
        <IconButton label={t('大纲')} size="sm" data-qn-outline="" className={cn(toggleClass, '@2xl:hidden')}>
          <TableOfContents size={14} />
        </IconButton>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={t('大纲')} className="flex max-h-[min(24rem,60vh)] w-64 flex-col pt-1"
        onCloseAutoFocus={(event) => {
          // 选中标题后焦点留在正文，不退回按钮。
          if (jumped.current) event.preventDefault()
          jumped.current = false
        }}>
        <OutlineList items={items} activeId={activeId} onSelect={(id) => {
          jumped.current = true
          select(id)
          setMenuOpen(false)
        }} />
      </PopoverContent>
    </PopoverRoot>
  </>
}
