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

/** 悬浮的「聊天 / 终端」切换：图标表示点按后进入的视图，按住可在右上区域拖动，靠近右边缘时吸附。 */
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

  const shown = layout ? clampFloat(position, layout) : position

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
    const next = cancelled || !layout ? start.origin : snapFloat(start.last, layout)
    setPosition(next)
    saveTerminalFloat(next)
  }

  const Icon = terminal ? MessagesSquare : TerminalIcon
  return <button type="button" className="qn-view-float" aria-label={terminal ? t('切换到聊天') : t('切换到终端')}
    style={{ top: shown.top, right: shown.right - (layout?.inset ?? 0) }}
    data-dragging={dragging || undefined} data-tucked={(tucked && !dragging) || undefined}
    data-edge={shown.right === 0 || undefined}
    onPointerDown={onPointerDown} onPointerMove={onPointerMove}
    onPointerUp={(event) => finish(event, false)} onPointerCancel={(event) => finish(event, true)}
    onLostPointerCapture={(event) => finish(event, true)}
    onContextMenu={(event) => event.preventDefault()}
    onClick={(event) => {
      // 拖动松手可能合成一次点击；键盘触发的点击 detail 为 0，照常切换。
      if (suppressClick.current && event.detail !== 0) { suppressClick.current = false; return }
      setHint(false)
      onChange(terminal ? 'chat' : 'terminal')
    }}>
    <Icon size={20} strokeWidth={1.75} aria-hidden />
    {hint && <span>{terminal ? t('聊天') : t('终端')}</span>}
  </button>
}
