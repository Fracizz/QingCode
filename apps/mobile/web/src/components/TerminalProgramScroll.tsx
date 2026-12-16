import { t } from '@qn/codex-client'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { programScrollRate, type ProgramScrollMode } from './terminalScrollInput'
import { Button } from './ui'

// 滚速取决于手指位移，与胶囊的反馈行程分开。
const FULL_SPEED_DISTANCE = 24

export function TerminalProgramScroll({ mode, scroll, page }: {
  mode: ProgramScrollMode
  scroll: (lines: number) => void
  page: (direction: -1 | 1) => void
}) {
  const capsule = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: number; y: number; travel: number; ratio: number } | null>(null)
  const [offset, setOffset] = useState(0)
  const [dragging, setDragging] = useState(false)
  useEffect(() => {
    if (!dragging) return
    let last = performance.now()
    let remainder = 0
    const timer = window.setInterval(() => {
      if (!drag.current) return
      const now = performance.now()
      const rate = programScrollRate(drag.current.ratio)
      remainder = rate ? remainder + rate * Math.min(100, now - last) / 1000 : 0
      last = now
      const lines = Math.trunc(remainder)
      remainder -= lines
      if (lines) scroll(lines)
    }, 30)
    return () => window.clearInterval(timer)
  }, [dragging, scroll])

  const start = (event: PointerEvent<HTMLDivElement>) => {
    const bar = capsule.current
    if (event.button !== 0 || drag.current || !bar?.parentElement) return
    const travel = Math.min(10, Math.max(0, (bar.parentElement.clientHeight - bar.offsetHeight) / 2))
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { id: event.pointerId, y: event.clientY, travel, ratio: 0 }
    setDragging(true)
  }
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current
    if (current?.id !== event.pointerId) return
    const distance = event.clientY - current.y
    current.ratio = Math.max(-1, Math.min(1, distance / FULL_SPEED_DISTANCE))
    setOffset(current.ratio * current.travel)
  }
  const stop = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== event.pointerId) return
    drag.current = null
    setOffset(0)
    setDragging(false)
  }

  return <div ref={capsule} className="qn-terminal-program-scroll" data-mode={mode} data-dragging={dragging || undefined}
    style={{ transform: `translateY(calc(-50% + ${offset}px))` }} role="group" aria-label={t('滚动终端输出')}>
    <Button aria-label={t('向上翻一页')} onClick={() => page(-1)}><ChevronUp size={18} aria-hidden /></Button>
    {mode === 'wheel' && <div className="qn-terminal-program-track" aria-hidden="true"
      onPointerDown={start} onPointerMove={move} onPointerUp={stop} onPointerCancel={stop} onLostPointerCapture={stop} />}
    <Button aria-label={t('向下翻一页')} onClick={() => page(1)}><ChevronDown size={18} aria-hidden /></Button>
  </div>
}
