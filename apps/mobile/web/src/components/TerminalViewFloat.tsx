import { t } from '@qn/codex-client'
import { MessagesSquare, Terminal as TerminalIcon } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from 'react'
import type { TerminalView } from '../agents'
import { LONG_PRESS_SLOP } from '../sortable'
import { readTerminalFloat, saveTerminalFloat } from '../terminalPreferences'
import { clampFloat, floatBounds, snapFloat, type FloatBounds, type FloatPosition } from './terminalFloatBounds'
import { useTuckedWhileScrolling } from './useTuckedWhileScrolling'

/** 首次出现时带文字的时长，之后只留图标。 */
const HINT_MS = 4000
/** 点出后没有再点的停留时长，之后回到贴边。 */
const EXPAND_MS = 3000
/** 贴边时退到屏幕外的宽度，露出 26px 供点按。 */
const DOCK_HIDDEN = 18
const NARROW = '(max-width: 460px)'

/** 窄屏顶栏放不下分段切换，改用悬浮按钮；宽度与 terminal.css 的窄屏断点一致。 */
export function useNarrowTerminal(): boolean {
  const [narrow, setNarrow] = useState(() => window.matchMedia?.(NARROW).matches ?? false)
  useEffect(() => {
    const media = window.matchMedia?.(NARROW)
    if (!media) return
    const change = () => setNarrow(media.matches)
    change()
    media.addEventListener('change', change)
    return () => media.removeEventListener('change', change)
  }, [])
  return narrow
}

type Layout = FloatBounds & { inset: number }
type Press = { id: number; x: number; y: number; origin: FloatPosition; last: FloatPosition; dragging: boolean }

/** 悬浮的「聊天 / 终端」切换：图标表示点按后进入的视图，按住可在右上区域拖动，靠近右边缘时吸附。
 * 贴边后一直半隐藏，点一下才滑出，再点切换。 */
export function TerminalViewFloat({ panel, view, onChange }: {
  panel: RefObject<HTMLElement | null>
  view: TerminalView
  onChange: (view: TerminalView) => void
}) {
  const [saved] = useState(readTerminalFloat)
  const [position, setPosition] = useState<FloatPosition>(saved ?? { top: 0, right: 0 })
  const [layout, setLayout] = useState<Layout | null>(null)
  const [dragging, setDragging] = useState(false)
  const [hint, setHint] = useState(!saved)
  const [expanded, setExpanded] = useState(false)
  const press = useRef<Press | null>(null)
  const suppressClick = useRef(false)
  const tucked = useTuckedWhileScrolling(panel, undefined, '.qn-view-float')
  const terminal = view === 'terminal'

  useLayoutEffect(() => {
    const node = panel.current
    if (!node) return
    const content = node.querySelector(terminal ? '.qn-terminal-surface' : '.qn-chat-surface')
    const measure = () => {
      const rect = node.getBoundingClientRect()
      const width = document.documentElement.clientWidth
      const next = {
        ...floatBounds({ width, height: rect.height, contentTop: content ? content.getBoundingClientRect().top - rect.top : 0, terminal }),
        inset: width - rect.right,
      }
      setLayout((current) => current && (Object.keys(next) as (keyof Layout)[]).every((key) => current[key] === next[key]) ? current : next)
    }
    measure()
    // 键盘、旋转、提示条和搜索栏都会改变可放置范围，保留原落点供空间恢复后使用。
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(node)
    if (content) observer?.observe(content)
    return () => observer?.disconnect()
  }, [panel, terminal])

  useEffect(() => {
    if (!hint) return
    const timer = setTimeout(() => {
      setHint(false)
      // 记下默认落点，提示不再出现。
      if (!readTerminalFloat()) saveTerminalFloat({ top: 0, right: 0 })
    }, HINT_MS)
    return () => clearTimeout(timer)
  }, [hint])

  useEffect(() => {
    if (!expanded) return
    // 转去滑动内容时立即收回，不等计时。
    if (tucked) { setExpanded(false); return }
    const timer = setTimeout(() => setExpanded(false), EXPAND_MS)
    return () => clearTimeout(timer)
  }, [expanded, tucked])

  // 吸附后 right 记为 0，两种视图都紧贴边缘：终端的滚动条间隙若在滑出时生效，第二下会点空。
  const snapped = position.right === 0 && !dragging
  const docked = snapped && !expanded && !hint
  const clamped = layout ? clampFloat(position, layout) : position
  const shown = snapped ? { ...clamped, right: 0 } : clamped

  function onPointerDown(event: PointerEvent<HTMLButtonElement>) {
    if (!event.isPrimary || event.button !== 0 || press.current) return
    suppressClick.current = false
    // 按下即捕获，快速甩动时首个移动事件可能已在按钮外。
    event.currentTarget.setPointerCapture?.(event.pointerId)
    press.current = { id: event.pointerId, x: event.clientX, y: event.clientY, origin: shown, last: shown, dragging: false }
  }

  function onPointerMove(event: PointerEvent<HTMLButtonElement>) {
    const start = press.current
    if (start?.id !== event.pointerId || !layout) return
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    if (!start.dragging) {
      if (Math.hypot(dx, dy) <= LONG_PRESS_SLOP) return
      start.dragging = true
      suppressClick.current = true
      setDragging(true)
      setHint(false)
      setExpanded(false)
    }
    start.last = clampFloat({ top: start.origin.top + dy, right: start.origin.right - dx }, layout)
    setPosition(start.last)
  }

  function finish(event: PointerEvent<HTMLButtonElement>, cancelled: boolean) {
    const start = press.current
    if (start?.id !== event.pointerId) return
    press.current = null
    if (!start.dragging) return
    setDragging(false)
    const next = layout ? snapFloat(cancelled ? start.origin : start.last, layout) : start.origin
    setPosition(next)
    saveTerminalFloat(next)
  }

  const Icon = terminal ? MessagesSquare : TerminalIcon
  return <button type="button" className="qn-view-float" aria-label={terminal ? t('切换到聊天') : t('切换到终端')}
    style={{ top: shown.top, right: shown.right - (layout?.inset ?? 0), transform: docked ? `translateX(${DOCK_HIDDEN}px)` : undefined }}
    data-dragging={dragging || undefined} data-tucked={(tucked && !dragging) || undefined}
    data-docked={docked || undefined}
    onPointerDown={onPointerDown} onPointerMove={onPointerMove}
    onPointerUp={(event) => finish(event, false)} onPointerCancel={(event) => finish(event, true)}
    onLostPointerCapture={(event) => finish(event, true)}
    onContextMenu={(event) => event.preventDefault()}
    onClick={(event) => {
      // 拖动松手可能合成一次点击；键盘触发的点击 detail 为 0，照常切换。
      if (suppressClick.current && event.detail !== 0) { suppressClick.current = false; return }
      if (docked && event.detail !== 0) { setExpanded(true); return }
      setHint(false)
      setExpanded(false)
      onChange(terminal ? 'chat' : 'terminal')
    }}>
    <Icon size={20} strokeWidth={1.75} aria-hidden />
    {hint && <span>{terminal ? t('聊天') : t('终端')}</span>}
  </button>
}
