import { useLayoutEffect, useRef, useState } from 'react'
import { t } from '@qn/codex-client'
import { ResizeHandle } from '../../components/ResizeHandle'
import { composerHeightLayout } from './composerHeight'

/** 输入框的高度以最近的定高容器（主聊、侧聊或手机对话页）为准，侧聊和分栏各按自己的可用空间计算。 */
function sizeContainer(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    if (getComputedStyle(node).containerType === 'size') return node
  }
  return null
}

/** 手机与桌面共用尺寸计算，手势分别处理。 */
export function useComposerResize(height: number | null, min: number, grow: boolean) {
  const root = useRef<HTMLDivElement>(null)
  const [layout, setLayout] = useState({ current: min, max: min })

  useLayoutEffect(() => {
    const card = root.current?.parentElement
    const editor = card?.querySelector<HTMLElement>('.qn-composer-editor')
    if (!card || !editor) return
    const container = sizeContainer(card)
    const measure = () => {
      const available = container?.clientHeight ?? window.innerHeight
      // 隐藏的对话量不到尺寸，等重新显示时再算。
      if (!available || !card.offsetHeight) return
      const next = composerHeightLayout(height, min, available, card.offsetHeight - editor.offsetHeight)
      if (next.height !== null) card.style.setProperty('--qn-composer-height', `${next.height}px`)
      if (grow) card.style.setProperty('--qn-composer-limit', `${next.max}px`)
      const current = grow ? editor.offsetHeight : next.height ?? editor.offsetHeight
      setLayout((previous) => previous.current === current && previous.max === next.max ? previous : { current, max: next.max })
    }
    card.toggleAttribute('data-composer-grow', grow)
    if (height === null) {
      card.style.removeProperty('--qn-composer-height')
      card.removeAttribute('data-composer-resized')
    } else {
      card.style.setProperty('--qn-composer-height', `${height}px`)
      card.setAttribute('data-composer-resized', '')
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    let frame: number | null = null
    // 下一帧再改高度，避免在 ResizeObserver 回调中改变被观察元素的尺寸。
    const observer = new ResizeObserver(() => {
      frame ??= requestAnimationFrame(() => {
        frame = null
        measure()
      })
    })
    for (const element of [container, card, editor]) if (element) observer.observe(element)
    return () => {
      observer.disconnect()
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [height, min, grow])

  // 编辑消息等场景会卸下拖拽条但保留卡片，恢复自动高度。
  useLayoutEffect(() => {
    const card = root.current?.parentElement
    return () => {
      card?.style.removeProperty('--qn-composer-limit')
      card?.removeAttribute('data-composer-grow')
      card?.style.removeProperty('--qn-composer-height')
      card?.removeAttribute('data-composer-resized')
    }
  }, [])

  return { root, layout }
}

/**
 * 放在输入框卡片内，拖动卡片上边缘调整编辑区高度。
 * 高度直接写到卡片的 CSS 变量，不重建编辑器，光标、撤销记录和输入法组字都不受影响。
 */
export function ComposerResize({ height, min, grow = false, onChange }: {
  /** 用户拖出的编辑区高度；null 表示随内容自动增高。 */
  height: number | null
  /** 手机手动高度作为下限，换行后仍可继续向上增高。 */
  grow?: boolean
  min: number
  onChange: (height: number | null) => void
}) {
  const { root, layout } = useComposerResize(height, min, grow)
  return (
    <div ref={root} className="qn-composer-resize">
      <ResizeHandle
        orientation="horizontal"
        direction={-1}
        value={layout.current}
        min={min}
        max={Math.max(layout.max, layout.current)}
        onChange={(next) => {
          const value = Math.round(Math.min(next, layout.max))
          // 只按下没移动时保持自动高度。
          if (value !== layout.current) onChange(value)
        }}
        onReset={() => onChange(null)}
        label={t('调整输入框高度（双击复位）')}
        className="qn-composer-resizer"
      />
    </div>
  )
}
