import { t } from '@qn/codex-client'
import { useEffectEvent, useLayoutEffect, useState } from 'react'
import { ResizeHandle } from '../../../../desktop/src/renderer/src/components/ResizeHandle'
import { useComposerResize } from '../../../../desktop/src/renderer/src/features/composer/ComposerResize'
import { MOBILE_COMPOSER_MIN_HEIGHT as MIN_HEIGHT } from '../../../../desktop/src/renderer/src/features/composer/composerHeight'
import { useMobilePreferences } from '../mobilePreferences'
import { LONG_PRESS_SLOP } from '../sortable'

const HOLD_MS = 1000

export function setComposerHeight(composerHeight: number | null) {
  useMobilePreferences.getState().update({ composerHeight })
}

/** 只在松手时保存，系统中断手势时丢弃预览并恢复原来的自动或手动高度。 */
export function MobileComposerResize() {
  const height = useMobilePreferences((state) => state.composerHeight)
  const [preview, setPreview] = useState<number | null>(null)
  const { root, layout } = useComposerResize(preview ?? height, MIN_HEIGHT, true)
  const measure = useEffectEvent(() => layout)

  useLayoutEffect(() => {
    const wrapper = root.current
    const card = wrapper?.parentElement
    const handle = wrapper?.querySelector<HTMLElement>('.qn-composer-resizer')
    if (!wrapper || !card || !handle) return
    let timer: number | undefined
    let start: Touch | undefined
    let anchorY = 0
    let initial: number | undefined
    let next: number | null = null
    const cancel = () => {
      if (!start) return
      window.clearTimeout(timer)
      start = undefined
      initial = undefined
      next = null
      delete wrapper.dataset.holding
      setPreview(null)
    }
    const begin = (event: TouchEvent) => {
      // 第二根手指可能落在卡片之外，也要取消本次长按。
      if (event.touches.length !== 1) return cancel()
      if (!(event.target instanceof Node) || !card.contains(event.target)) return
      const point = event.touches[0]
      const rect = handle.getBoundingClientRect()
      if (!point || point.clientX < rect.left || point.clientX >= rect.right ||
          point.clientY < rect.top || point.clientY >= rect.bottom) return
      start = point
      anchorY = point.clientY
      timer = window.setTimeout(() => {
        initial = measure().current
        wrapper.dataset.holding = ''
        navigator.vibrate?.(12)
      }, HOLD_MS)
    }
    const move = (event: TouchEvent) => {
      if (!start) return
      const point = event.touches[0]
      if (event.touches.length !== 1 || point?.identifier !== start.identifier || !event.cancelable) return cancel()
      if (initial === undefined) {
        anchorY = point.clientY
        if (Math.hypot(point.clientX - start.clientX, point.clientY - start.clientY) > LONG_PRESS_SLOP) cancel()
        return
      }
      event.preventDefault()
      const value = Math.round(Math.max(MIN_HEIGHT, Math.min(measure().max, initial + anchorY - point.clientY)))
      next = value === initial ? null : value
      setPreview(next)
    }
    const end = (event: TouchEvent) => {
      if (!start) return
      if (initial !== undefined && event.cancelable) event.preventDefault()
      if (next !== null && !event.touches.length) setComposerHeight(next)
      cancel()
    }
    const contextMenu = (event: Event) => { if (start) event.preventDefault() }
    // 触摸落在下方编辑器上，普通滑动直接由它滚动。长按成立后才拦截原生滚动。
    document.addEventListener('touchstart', begin, { capture: true, passive: true })
    card.addEventListener('touchmove', move, { passive: false })
    card.addEventListener('touchend', end)
    card.addEventListener('touchcancel', cancel)
    card.addEventListener('contextmenu', contextMenu)
    window.addEventListener('blur', cancel)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('touchstart', begin, true)
      card.removeEventListener('touchmove', move)
      card.removeEventListener('touchend', end)
      card.removeEventListener('touchcancel', cancel)
      card.removeEventListener('contextmenu', contextMenu)
      window.removeEventListener('blur', cancel)
    }
  }, [root])

  return (
    <div ref={root} className="qn-composer-resize"
      onPointerDownCapture={(event) => { if (event.pointerType === 'touch') event.stopPropagation() }}>
      <ResizeHandle orientation="horizontal" direction={-1} value={layout.current} min={MIN_HEIGHT}
        max={Math.max(layout.max, layout.current)}
        onChange={(value) => {
          const next = Math.round(Math.min(value, layout.max))
          if (next !== layout.current) setComposerHeight(next)
        }}
        onReset={() => setComposerHeight(null)}
        label={t('长按 1 秒后拖动调整输入框高度')} className="qn-composer-resizer" />
    </div>
  )
}
