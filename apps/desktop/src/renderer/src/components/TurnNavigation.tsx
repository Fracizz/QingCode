import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { t, type ItemView } from '@qn/codex-client'
import { splitUserText } from '../lib/attachments'
import { isAtBottom } from '../lib/diff'
import { coveredTop } from '../lib/glass'
import type { TurnEntry } from '../lib/turnGroups'
import { Tip } from './primitives'

type TurnLink = { id: string; index: number; prompt: string; reply?: string }
const MAX_BUTTONS = 32
const OVERSCAN = 8
const RAIL_PADDING = 2
const replyExcerpts = new WeakMap<ItemView, string>()
const prompts = new WeakMap<ItemView, { text: string; files: ReturnType<typeof splitUserText>['files']; skills: string[] }>()

const excerpt = (text: string, limit: number) => {
  const compact = text.trim().replace(/\s+/g, ' ')
  return compact.length > limit ? compact.slice(0, limit) + '…' : compact
}

function turnLinks(flow: TurnEntry[]): TurnLink[] {
  const links: TurnLink[] = []
  flow.forEach((entry, index) => {
    if (entry.kind !== 'item') return
    const { item } = entry
    if (item.kind === 'user') {
      let parts = prompts.get(item)
      if (!parts) {
        const { text, files, skills } = splitUserText(item.text, item.skills)
        parts = { text: excerpt(text, 180), files, skills }
        prompts.set(item, parts)
      }
      const { text, files, skills } = parts
      const prompt = text || [
        item.images?.length ? t('图片') : '',
        item.files?.length || files.length ? t('附件') : '',
        ...skills.map((name) => '/' + name),
      ].filter(Boolean).join(' · ') || t('用户消息')
      links.push({ id: entry.key, index, prompt })
    } else if (item.kind === 'agent') {
      const link = links.at(-1)
      const reply = replyExcerpts.get(item) ?? excerpt(item.text, 320)
      if (!item.streaming) replyExcerpts.set(item, reply)
      if (link && reply) link.reply = reply
    }
  })
  return links
}

export function TurnNavigation({
  chatKey, flow, firstVisible, hasNewer, scrollRef, contentRef, onJump,
}: {
  /** 当前对话标识；换对话时重置轮次栏状态，但不卸载节点（见下方残影说明）。 */
  chatKey: string | null
  flow: TurnEntry[]
  firstVisible: number
  hasNewer: boolean
  scrollRef: RefObject<HTMLDivElement | null>
  contentRef: RefObject<HTMLDivElement | null>
  onJump: (id: string, index: number) => void
}) {
  const links = useMemo(() => turnLinks(flow), [flow])
  const railRef = useRef<HTMLElement>(null)
  const [activeId, setActiveId] = useState<string>()
  const [focusedId, setFocusedId] = useState<string>()
  const [windowStart, setWindowStart] = useState(() => Math.max(0, links.length - MAX_BUTTONS))
  const pendingFocus = useRef<number | null>(null)
  const [renderedChat, setRenderedChat] = useState(chatKey)
  if (renderedChat !== chatKey) {
    setRenderedChat(chatKey)
    setActiveId(undefined)
    setFocusedId(undefined)
    setWindowStart(Math.max(0, links.length - MAX_BUTTONS))
    pendingFocus.current = null
  }
  const lastId = links.at(-1)?.id
  // 本地分页可以从一轮的中间开始；用户消息尚未挂载时仍能标出当前轮。
  const leadingId = (links.findLast(({ index }) => index < firstVisible) ?? links[0])?.id
  const activeIndex = links.findIndex(({ id }) => id === activeId)
  const currentIndex = activeIndex < 0 ? links.length - 1 : activeIndex
  const currentId = links[currentIndex]?.id
  const first = Math.min(windowStart, Math.max(0, links.length - MAX_BUTTONS))
  const end = Math.min(links.length, first + MAX_BUTTONS)
  const visible = links.slice(first, end)
  const tabId = visible.find(({ id }) => id === focusedId)?.id ??
    visible.find(({ id }) => id === currentId)?.id ?? visible[0]?.id

  function updateWindow(rail: HTMLElement) {
    const height = rail.querySelector('button')?.offsetHeight || 20
    setWindowStart(Math.max(0, Math.floor((rail.scrollTop - RAIL_PADDING) / height) - OVERSCAN))
  }

  function revealButton(rail: HTMLElement, position: number) {
    const height = rail.querySelector('button')?.offsetHeight || 20
    const top = RAIL_PADDING + position * height
    const bottom = top + height
    if (top < rail.scrollTop) rail.scrollTop = top
    else if (bottom > rail.scrollTop + rail.clientHeight) rail.scrollTop = bottom - rail.clientHeight
    updateWindow(rail)
  }

  useLayoutEffect(() => {
    const scroll = scrollRef.current
    const content = contentRef.current
    if (!scroll || !content || leadingId === undefined || lastId === undefined) return

    const update = () => {
      if (!hasNewer && isAtBottom(scroll.scrollTop, scroll.scrollHeight, scroll.clientHeight, 1)) {
        setActiveId(lastId)
        return
      }
      const readingLine = scroll.getBoundingClientRect().top + coveredTop(scroll) + Math.min(24, scroll.clientHeight / 3)
      const anchors = content.querySelectorAll<HTMLElement>('[data-turn-anchor]')
      let low = 0
      let high = anchors.length
      while (low < high) {
        const middle = (low + high) >>> 1
        if (anchors[middle]!.getBoundingClientRect().top <= readingLine) low = middle + 1
        else high = middle
      }
      setActiveId(anchors[low - 1]?.dataset.turnAnchor ?? leadingId)
    }
    update()
    scroll.addEventListener('scroll', update, { passive: true })
    let frame = 0
    const resize = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(update)
    })
    resize.observe(scroll)
    resize.observe(content)
    return () => {
      scroll.removeEventListener('scroll', update)
      resize.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [contentRef, scrollRef, firstVisible, hasNewer, leadingId, lastId])

  useLayoutEffect(() => {
    const rail = railRef.current
    if (!rail || currentIndex < 0 || rail.contains(document.activeElement)) return
    revealButton(rail, currentIndex)
  }, [currentIndex, links.length])

  useLayoutEffect(() => {
    if (pendingFocus.current === null) return
    const button = railRef.current?.querySelector<HTMLElement>(`[data-turn-position="${pendingFocus.current}"]`)
    if (button) {
      pendingFocus.current = null
      button.focus({ preventScroll: true })
    }
  }, [first, end])

  const moveFocus = (event: KeyboardEvent<HTMLButtonElement>, position: number) => {
    const rail = railRef.current
    if (!rail || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    let next: number
    switch (event.key) {
      case 'ArrowUp':
        next = Math.max(0, position - 1)
        break
      case 'ArrowDown':
        next = Math.min(links.length - 1, position + 1)
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = links.length - 1
        break
      default:
        return
    }
    event.preventDefault()
    const button = rail.querySelector<HTMLElement>(`[data-turn-position="${next}"]`)
    if (button) {
      button.focus({ preventScroll: true })
      revealButton(rail, next)
    } else {
      pendingFocus.current = next
      revealButton(rail, next)
    }
  }

  // 只有一轮时没有可跳转的目标，清空刻度但保留节点：
  // 卸载合成层会让 Chromium 把旧刻度留在屏幕上（看得见却点不动），清空内容并同时摘掉
  // will-change 才会触发该区域重绘。换对话也因此不再给本组件加 key。
  const empty = links.length < 2

  return (
    // 轮次栏随消息区高度变化垂直居中移动；有刻度时单独合成层，避免空白边距留下旧刻度残影
    <nav ref={railRef} aria-label={empty ? undefined : t('对话轮次')} aria-hidden={empty || undefined}
      className={`absolute inset-y-0 left-0 z-10 my-auto flex h-fit max-h-[min(100%,18rem)] w-6 flex-col items-center overflow-y-auto overscroll-contain [--qn-turn-row-height:round(calc(var(--spacing)*5),2px)] [overflow-anchor:none] [scrollbar-width:none] ${empty ? 'pointer-events-none' : 'will-change-transform'}`}
      style={{ paddingBlock: RAIL_PADDING }}
      onScroll={(event) => updateWindow(event.currentTarget)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusedId(undefined)
      }}
    >
      {!empty && <>
        {/* 占位与按钮共用整数行高，避免紧凑密度下累计偏移。 */}
        {first > 0 && <div aria-hidden className="shrink-0" style={{ height: `calc(${first} * var(--qn-turn-row-height))` }} />}
        {visible.map(({ id, index, prompt, reply }, offset) => {
          const position = first + offset
          return (
            <Tip key={id} side="right" className="qn-turn-preview w-72 max-w-(--radix-tooltip-content-available-width) p-3"
              label={<>
                <p className="line-clamp-2 font-semibold">{prompt}</p>
                {reply && <p className="mt-1 line-clamp-3 text-qn-muted">{reply}</p>}
            </>}
          >
            <button
              type="button"
              data-turn-position={position}
              aria-label={t('跳转到第 {index} 轮，{prompt}', { index: position + 1, prompt: excerpt(prompt, 64) })}
              aria-current={id === currentId ? 'location' : undefined}
              tabIndex={id === tabId ? 0 : -1}
              className="group/turn grid h-(--qn-turn-row-height) w-5 shrink-0 place-items-center rounded-md focus-visible:outline-offset-[-2px]"
              onClick={() => onJump(id, index)}
              onFocus={() => setFocusedId(id)}
              onKeyDown={(event) => moveFocus(event, position)}
            >
              <span aria-hidden="true" className={`h-[2px] rounded-full group-hover/turn:w-4 group-hover/turn:bg-qn-text ${id === currentId ? 'w-4 bg-qn-text' : 'w-2.5 bg-qn-muted'}`} />
            </button>
          </Tip>
        )
      })}
      {end < links.length && <div aria-hidden className="shrink-0" style={{ height: `calc(${links.length - end} * var(--qn-turn-row-height))` }} />}
      </>}
    </nav>
  )
}
