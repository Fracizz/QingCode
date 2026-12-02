import { useLayoutEffect, useState } from 'react'

// 原生预览位于渲染内容上方，应用弹出模态框或进入布局动画时先隐藏网页。
const overlay = '[role="dialog"][data-state], [role="alertdialog"][data-state], [role="menu"][data-state="open"], [role="listbox"][data-state="open"]'

export function useBrowserPreviewObscured(enabled: boolean): boolean {
  const [obscured, setObscured] = useState(false)
  useLayoutEffect(() => {
    if (!enabled || typeof MutationObserver === 'undefined') return
    const read = () => setObscured(document.documentElement.hasAttribute('data-qn-vt') ||
      document.body.hasAttribute('data-qn-resize') || !!document.querySelector(overlay))
    read()
    const observer = new MutationObserver((records) => {
      if (records.some((record) => record.type === 'attributes' ||
        [...record.addedNodes, ...record.removedNodes].some((node) => node instanceof Element &&
          (node.matches(overlay) || node.querySelector(overlay))))) read()
    })
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-qn-vt', 'data-qn-resize', 'data-state'],
    })
    return () => observer.disconnect()
  }, [enabled])
  return enabled && obscured
}
