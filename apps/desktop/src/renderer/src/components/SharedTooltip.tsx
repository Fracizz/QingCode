import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { tooltipCollisionPadding, tooltipDelay, tooltipEvents, tooltipSurface } from './primitives'

const selector = '[data-qn-tip], [data-qn-tip-trigger]'
const leaveDelay = 120
const offset = 6

type TipAnchor = HTMLElement | SVGElement
type ActiveTip = { anchor: TipAnchor; label: string; focus?: HTMLElement }

function findAnchor(target: EventTarget | null): TipAnchor | null {
  const anchor = target instanceof Element ? target.closest(selector) : null
  return (anchor instanceof HTMLElement || anchor instanceof SVGElement) && !anchor.hasAttribute('data-qn-tip-trigger') ? anchor : null
}

/** 密集列表用 data-qn-tip 声明提示，渲染进程只为当前项挂载浮层。 */
export function SharedTooltip() {
  const id = useId()
  const content = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState<ActiveTip | null>(null)

  useEffect(() => {
    let current: TipAnchor | null = null
    let focused: HTMLElement | undefined
    let shown = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let focusObserver: MutationObserver | undefined

    const close = () => {
      clearTimeout(timer)
      current = null
      focused = undefined
      shown = false
      setActive(null)
    }

    const show = (anchor: TipAnchor, focus?: HTMLElement) => {
      const label = anchor.dataset.qnTip
      if (!anchor.isConnected || !label) {
        close()
        return
      }
      shown = true
      tooltipEvents.dispatchEvent(new Event('shared-open'))
      setActive({ anchor, label, focus })
    }

    const open = (anchor: TipAnchor, focus?: HTMLElement) => {
      close()
      current = anchor
      focused = focus
      if (focus) show(anchor, focus)
      else timer = setTimeout(() => show(anchor), tooltipDelay)
    }

    const isContent = (target: EventTarget | null) => target instanceof Node && content.current?.contains(target)

    const onPointerDown = (event: PointerEvent) => {
      if (!isContent(event.target)) close()
    }

    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === 'touch' || event.buttons) return
      if (isContent(event.target)) {
        clearTimeout(timer)
        return
      }
      const anchor = findAnchor(event.target)
      if (!anchor) return
      if (anchor === current) {
        if (shown) clearTimeout(timer)
        return
      }
      open(anchor)
    }

    const onPointerOut = (event: PointerEvent) => {
      if (!current || focused || event.pointerType === 'touch') return
      if (findAnchor(event.target) !== current && !isContent(event.target)) return
      if (findAnchor(event.relatedTarget) === current || isContent(event.relatedTarget)) return
      if (!shown) close()
      else {
        clearTimeout(timer)
        timer = setTimeout(close, leaveDelay)
      }
    }

    const onFocusIn = (event: FocusEvent) => {
      const focus = event.target
      if (!(focus instanceof HTMLElement) || !focus.matches(':focus-visible')) return
      const showFocused = () => {
        const activeId = focus.getAttribute('aria-activedescendant')
        const anchor = findAnchor(activeId ? document.getElementById(activeId) : focus)
        if (anchor) open(anchor, focus)
        else close()
      }
      showFocused()
      if (focus.matches('[role="tree"], [aria-activedescendant]')) {
        focusObserver = new MutationObserver(showFocused)
        focusObserver.observe(focus, { attributes: true, attributeFilter: ['aria-activedescendant'] })
      }
    }

    const onFocusOut = (event: FocusEvent) => {
      focusObserver?.disconnect()
      focusObserver = undefined
      if (event.target === focused) close()
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !current) return
      // 原生弹窗需要 Esc 的默认行为来触发 cancel，例如关闭图片预览。
      if (shown && !document.querySelector('dialog[open]')) {
        event.preventDefault()
        event.stopPropagation()
      }
      close()
    }

    const onScroll = (event: Event) => {
      if (!focused && current && event.target instanceof Node && event.target.contains(current)) close()
    }

    document.addEventListener('pointerover', onPointerOver)
    document.addEventListener('pointerout', onPointerOut)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('focusin', onFocusIn)
    document.addEventListener('focusout', onFocusOut)
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('blur', close)
    tooltipEvents.addEventListener('tip-open', close)
    return () => {
      clearTimeout(timer)
      focusObserver?.disconnect()
      document.removeEventListener('pointerover', onPointerOver)
      document.removeEventListener('pointerout', onPointerOut)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('focusout', onFocusOut)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('blur', close)
      tooltipEvents.removeEventListener('tip-open', close)
    }
  }, [])

  useLayoutEffect(() => {
    const element = content.current
    if (!active || !element) return
    const { anchor, focus } = active
    const place = () => {
      const { top, right, bottom, left, width, height } = anchor.getBoundingClientRect()
      const { innerWidth, innerHeight } = window
      const anchorVisible = anchor.isConnected && (width > 0 || height > 0)
        && bottom > 0 && right > 0 && top < innerHeight && left < innerWidth
      element.hidden = !anchorVisible
      if (!anchorVisible) return

      const { offsetWidth, offsetHeight } = element
      const padding = tooltipCollisionPadding
      const above = top - offset - offsetHeight
      const below = bottom + offset
      const useTop = above >= padding.top || top - padding.top > innerHeight - padding.bottom - bottom
      const x = anchor.dataset.qnTipAlign === 'start' ? left : left + (width - offsetWidth) / 2
      element.dataset.side = useTop ? 'top' : 'bottom'
      element.style.left = `${Math.max(padding.left, Math.min(x, innerWidth - offsetWidth - padding.right))}px`
      element.style.top = `${Math.max(padding.top, Math.min(useTop ? above : below, innerHeight - offsetHeight - padding.bottom))}px`
    }
    place()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(place)
    observer?.observe(anchor)
    observer?.observe(element)
    const labelObserver = new MutationObserver(() => {
      const label = anchor.dataset.qnTip
      setActive(label ? { anchor, label, focus } : null)
    })
    labelObserver.observe(anchor, { attributes: true, attributeFilter: ['data-qn-tip'] })
    window.addEventListener('resize', place)
    document.addEventListener('scroll', place, true)

    const descriptions = focus?.getAttribute('aria-describedby')?.split(/\s+/).filter(Boolean) ?? []
    focus?.setAttribute('aria-describedby', [...descriptions, id].join(' '))
    return () => {
      observer?.disconnect()
      labelObserver.disconnect()
      window.removeEventListener('resize', place)
      document.removeEventListener('scroll', place, true)
      if (focus) {
        const remaining = focus.getAttribute('aria-describedby')?.split(/\s+/).filter((value) => value && value !== id)
        if (remaining?.length) focus.setAttribute('aria-describedby', remaining.join(' '))
        else focus.removeAttribute('aria-describedby')
      }
    }
  }, [active, id])

  if (!active) return null
  const availableHeight = `calc(100vh - ${tooltipCollisionPadding.top + tooltipCollisionPadding.bottom}px)`
  const maxHeight = active.anchor.dataset.qnTipSize === 'compact'
    ? `min(12rem, 25vh, ${availableHeight})`
    : availableHeight

  return createPortal(
    <div ref={content} id={id} role="tooltip" data-state="open"
      className={`${tooltipSurface} qn-scroll pointer-events-auto fixed overflow-auto overscroll-contain whitespace-pre-line text-qn-text`}
      style={{ maxHeight }}>
      {active.label}
    </div>,
    active.anchor.closest('dialog[open]') ?? document.body,
  )
}
