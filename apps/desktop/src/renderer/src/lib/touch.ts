// 桌面端的触屏适配。行内按钮靠 hover 样式显出，手指点按产生的 :hover 会随界面重排消失，
// 落点也可能在按钮显出后重新判定。触摸期间改用属性驱动，配合 styles.css 的 hover 变体。

const TOUCH_INPUT = 'data-qn-touch-input'
const TOUCHED = 'data-qn-touched'
const GROUP = '.group, [class*="group/"]'

function groupsOf(target: EventTarget | null): Element[] {
  const groups: Element[] = []
  let group = target instanceof Element ? target.closest(GROUP) : null
  while (group) {
    groups.push(group)
    group = group.parentElement?.closest(GROUP) ?? null
  }
  return groups
}

/** 点按一行或一条消息即显出操作。点按前还看不见的按钮不响应这次点按，再点一次才执行。 */
export function trackTouch(document: Document): () => void {
  const root = document.documentElement
  let touched: Element[] = []
  let hidden = new Set<Element>()
  const reveal = (groups: Element[]) => {
    for (const group of touched) if (!groups.includes(group)) group.removeAttribute(TOUCHED)
    for (const group of groups) group.setAttribute(TOUCHED, '')
    touched = groups
  }
  const onPointerDown = (event: PointerEvent) => {
    hidden = new Set()
    if (event.pointerType !== 'touch') {
      root.removeAttribute(TOUCH_INPUT)
      reveal([])
      return
    }
    root.setAttribute(TOUCH_INPUT, '')
    for (const button of groupsOf(event.target)[0]?.querySelectorAll('button') ?? []) {
      if (!button.checkVisibility({ opacityProperty: true })) hidden.add(button)
    }
  }
  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse' || !root.hasAttribute(TOUCH_INPUT)) return
    root.removeAttribute(TOUCH_INPUT)
    reveal([])
  }
  const onClick = (event: MouseEvent) => {
    // 键盘触发的 click 没有点击次数，不属于这次点按。
    if (!root.hasAttribute(TOUCH_INPUT) || event.detail === 0) return
    const button = event.target instanceof Element ? event.target.closest('button') : null
    if (button && hidden.has(button)) {
      event.preventDefault()
      event.stopPropagation()
    }
    hidden = new Set()
    reveal(groupsOf(event.target))
  }
  document.addEventListener('pointerdown', onPointerDown, true)
  document.addEventListener('pointermove', onPointerMove, true)
  document.addEventListener('click', onClick, true)
  return () => {
    document.removeEventListener('pointerdown', onPointerDown, true)
    document.removeEventListener('pointermove', onPointerMove, true)
    document.removeEventListener('click', onClick, true)
    root.removeAttribute(TOUCH_INPUT)
    reveal([])
  }
}

const TAP_MOVE = 12
const TAP_MS = 400

/**
 * 双指轻点等同右键。系统或浏览器已为这次手势派发 contextmenu 时不再补发；
 * 双指滚动和缩放会移动手指或触发 pointercancel，不算轻点。
 */
export function trackTwoFingerTap(document: Document): () => void {
  const points = new Map<number, { x: number; y: number }>()
  let tap: { target: Element; x: number; y: number; at: number; fingers: number } | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  const moved = (event: PointerEvent) => {
    const start = points.get(event.pointerId)
    return !!start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > TAP_MOVE
  }
  const onPointerDown = (event: PointerEvent) => {
    if (event.pointerType !== 'touch') return
    if (event.isPrimary) {
      points.clear()
      tap = event.target instanceof Element
        ? { target: event.target, x: event.clientX, y: event.clientY, at: event.timeStamp, fingers: 0 } : null
    }
    points.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (tap) tap.fingers += 1
  }
  const onPointerMove = (event: PointerEvent) => {
    if (moved(event)) tap = null
  }
  const onPointerUp = (event: PointerEvent) => {
    if (!points.has(event.pointerId)) return
    if (moved(event)) tap = null
    points.delete(event.pointerId)
    if (points.size || !tap) return
    const { target, x, y, at, fingers } = tap
    tap = null
    if (fingers !== 2 || event.timeStamp - at > TAP_MS) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (!target.isConnected) return
      target.dispatchEvent(new PointerEvent('contextmenu', {
        bubbles: true, cancelable: true, composed: true, button: 2, clientX: x, clientY: y, pointerType: 'touch',
      }))
    }, 80)
  }
  const onCancel = (event: PointerEvent) => {
    // 编辑菜单会派发合成的 pointercancel 来取消外层长按，不代表手指离开。
    if (!event.isTrusted) return
    points.delete(event.pointerId)
    tap = null
  }
  const onContextMenu = () => {
    clearTimeout(timer)
    tap = null
  }
  document.addEventListener('pointerdown', onPointerDown, true)
  document.addEventListener('pointermove', onPointerMove, true)
  document.addEventListener('pointerup', onPointerUp, true)
  document.addEventListener('pointercancel', onCancel, true)
  document.addEventListener('contextmenu', onContextMenu, true)
  return () => {
    clearTimeout(timer)
    document.removeEventListener('pointerdown', onPointerDown, true)
    document.removeEventListener('pointermove', onPointerMove, true)
    document.removeEventListener('pointerup', onPointerUp, true)
    document.removeEventListener('pointercancel', onCancel, true)
    document.removeEventListener('contextmenu', onContextMenu, true)
  }
}
