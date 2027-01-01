import { useEffect, useRef, type ComponentProps, type RefObject } from 'react'
import { LONG_PRESS_MS, LONG_PRESS_SLOP } from '../sortable'
import type { PopupAnchor } from '../popup'
import { Button } from './ui'

/** Marks the button whose menu also opens when its row is held. */
export const HOLD_MENU = '[data-hold-menu]'

/**
 * Keeps the system's own long press from selecting the text of an element that has a hold menu.
 * It lasts only while the finger is down, so the text still belongs to a selection made around it.
 */
export function blockSelectionWhileTouched(element: HTMLElement, target: EventTarget) {
  element.dataset.holdTouch = ''
  const release = () => {
    delete element.dataset.holdTouch
    target.removeEventListener('touchend', release)
    target.removeEventListener('touchcancel', release)
  }
  // Touch events keep going to the node that was touched, even after it leaves the page.
  target.addEventListener('touchend', release)
  target.addEventListener('touchcancel', release)
}

/**
 * Reports a touch held still on an element. Listeners are native because touchmove and touchend must be cancelable.
 * `accepts` decides at touch start whether this touch may become a hold. It can name the part that is held.
 */
function listenForHold(element: HTMLElement, accepts: (target: Element) => boolean | Element, onHold: (anchor: PopupAnchor) => void): () => void {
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
    const accepted = touch && event.touches.length === 1 && accepts(event.target as Element)
    if (!accepted) return
    const point = { x: touch.clientX, y: touch.clientY }
    const pressed = accepted === true ? element : accepted
    if (pressed instanceof HTMLElement && event.target) blockSelectionWhileTouched(pressed, event.target)
    start = point
    timer = window.setTimeout(() => {
      held = true
      onHold({ element: pressed, ...point })
    }, LONG_PRESS_MS)
  }
  const move = (event: TouchEvent) => {
    const touch = event.touches[0]
    if (held) {
      if (event.cancelable) event.preventDefault()
    } else if (start && touch && Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > LONG_PRESS_SLOP) reset()
  }
  const end = (event: TouchEvent) => {
    // Without this the release would click whatever the opened menu placed under the finger.
    if (held && event.cancelable) event.preventDefault()
    reset()
  }
  const contextMenu = (event: Event) => { if (start) event.preventDefault() }
  element.addEventListener('touchstart', begin, { passive: true })
  element.addEventListener('touchmove', move, { passive: false })
  element.addEventListener('touchend', end)
  element.addEventListener('touchcancel', reset)
  element.addEventListener('contextmenu', contextMenu)
  return () => {
    reset()
    element.removeEventListener('touchstart', begin)
    element.removeEventListener('touchmove', move)
    element.removeEventListener('touchend', end)
    element.removeEventListener('touchcancel', reset)
    element.removeEventListener('contextmenu', contextMenu)
  }
}

/**
 * Calls `onHold` when the element is held. Without a callback the element keeps the browser's own behavior.
 * `part` limits the hold to a matching child.
 */
export function useHold(ref: RefObject<HTMLElement | null>, onHold: ((anchor: PopupAnchor) => void) | undefined, part?: string) {
  const latest = useRef(onHold)
  useEffect(() => { latest.current = onHold }, [onHold])
  const enabled = Boolean(onHold)
  useEffect(() => {
    const element = ref.current
    if (!element || !enabled) return
    return listenForHold(element, (target) => {
      // While text is selected, holding adjusts the selection. Links inside open their own menu.
      if (window.getSelection()?.toString().trim() || target.closest('[data-own-hold]')) return false
      if (!part) return true
      const held = target.closest(part)
      return held?.parentElement === element && held
    }, (anchor) => {
      navigator.vibrate?.(12)
      latest.current?.(anchor)
    })
  }, [ref, enabled, part])
}

/** A menu button that also opens when the surrounding row is held. For rows outside a SortableList, which handles its own holds. */
export function HoldMenuButton({ row: rowSelector, ...props }: ComponentProps<typeof Button> & { row: string }) {
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const row = button.current?.closest<HTMLElement>(rowSelector)
    if (!row) return
    return listenForHold(row, (target) => {
      const control = target.closest('button, a, input, textarea')
      // The row's own trigger may be held. Its other buttons keep their own behavior.
      return !button.current?.disabled && (!control || control.matches('.qn-row-trigger'))
    }, () => {
      if (!button.current || button.current.disabled) return
      navigator.vibrate?.(12)
      button.current.click()
    })
  }, [rowSelector])
  return <Button ref={button} {...props} />
}
