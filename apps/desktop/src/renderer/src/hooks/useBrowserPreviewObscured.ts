import { useLayoutEffect, useState, type RefObject } from 'react'

// Radix 的 Popover 也使用 dialog 角色，但只遮挡浮层自身所在的区域。
const dialogs = '[role="dialog"][data-state]:not([data-qn-popover]), [role="alertdialog"][data-state]'
const floatingPanels = '[data-qn-popover][data-state], [role="menu"][data-state="open"], [role="listbox"][data-state="open"]'
const overlays = `${dialogs}, ${floatingPanels}`

export function useBrowserPreviewObscured(enabled: boolean, pane: RefObject<HTMLDivElement | null>): boolean {
  const [obscured, setObscured] = useState(false)
  useLayoutEffect(() => {
    if (!enabled || typeof MutationObserver === 'undefined') return
    let previous: boolean | undefined
    let frame = 0
    const read = () => {
      cancelAnimationFrame(frame)
      // 原生预览位于渲染内容上方，窗口级对话框和布局转场需要暂时隐藏整块网页。
      const windowCovered = document.documentElement.hasAttribute('data-qn-vt') || !!document.querySelector(dialogs)
      const panels = windowCovered ? [] : [...document.querySelectorAll(floatingPanels)]
      const measure = () => {
        const page = panels.length ? pane.current?.getBoundingClientRect() : undefined
        const covered = windowCovered || !!(page && page.width > 0 && page.height > 0 && panels.some((panel) => {
          const rect = panel.getBoundingClientRect()
          return rect.width > 0 && rect.height > 0 && rect.left < page.right && rect.right > page.left &&
            rect.top < page.bottom && rect.bottom > page.top
        }))
        if (covered !== previous) {
          previous = covered
          setObscured(covered)
        }
        // 浮层挂载后才完成定位，且可能随窗口、滚动或动画移动。
        if (page) frame = requestAnimationFrame(measure)
      }
      measure()
    }
    read()
    const observer = new MutationObserver((records) => {
      if (records.some((record) => record.type === 'attributes' ||
        [...record.addedNodes, ...record.removedNodes].some((node) => node instanceof Element &&
          (node.matches(overlays) || node.querySelector(overlays))))) read()
    })
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-qn-vt', 'data-state'],
    })
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [enabled, pane])
  return enabled && obscured
}
