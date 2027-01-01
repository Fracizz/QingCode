import { useEffect, useRef, type ComponentProps } from 'react'
import { LONG_PRESS_MS, LONG_PRESS_SLOP } from '../sortable'
import { Button } from './ui'

/** Marks the button whose menu also opens when its row is held. */
export const HOLD_MENU = '[data-hold-menu]'

/**
 * A menu button that also opens when the surrounding row is held. For rows outside a SortableList, which
 * handles its own holds. Listeners are native because touchmove and touchend must be cancelable.
 */
export function HoldMenuButton({ row: rowSelector, ...props }: ComponentProps<typeof Button> & { row: string }) {
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const row = button.current?.closest<HTMLElement>(rowSelector)
    if (!row) return
    let timer: number | undefined
    let start: { x: number; y: number } | null = null
    let held = false
    const reset = () => {
      window.clearTimeout(timer)
      start = null
      held = false
    }
    const begin = (event: TouchEvent) => {
      reset()
      const touch = event.touches[0]
      const control = (event.target as Element).closest('button, a, input, textarea')
      // The row's own trigger may be held. Its other buttons keep their own behavior.
      if (!touch || event.touches.length > 1 || (control && !control.matches('.qn-row-trigger'))) return
      start = { x: touch.clientX, y: touch.clientY }
      timer = window.setTimeout(() => {
        if (!button.current || button.current.disabled) return
        held = true
        navigator.vibrate?.(12)
        button.current.click()
      }, LONG_PRESS_MS)
    }
    const move = (event: TouchEvent) => {
      const touch = event.touches[0]
      if (held) {
        if (event.cancelable) event.preventDefault()
      } else if (start && touch && Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > LONG_PRESS_SLOP) reset()
    }
    const end = (event: TouchEvent) => {
      // Without this the release would click whatever the opened sheet placed under the finger.
      if (held && event.cancelable) event.preventDefault()
      reset()
    }
    const contextMenu = (event: Event) => { if (start) event.preventDefault() }
    row.addEventListener('touchstart', begin, { passive: true })
    row.addEventListener('touchmove', move, { passive: false })
    row.addEventListener('touchend', end)
    row.addEventListener('touchcancel', reset)
    row.addEventListener('contextmenu', contextMenu)
    return () => {
      reset()
      row.removeEventListener('touchstart', begin)
      row.removeEventListener('touchmove', move)
      row.removeEventListener('touchend', end)
      row.removeEventListener('touchcancel', reset)
      row.removeEventListener('contextmenu', contextMenu)
    }
  }, [rowSelector])
  return <Button ref={button} {...props} />
}
