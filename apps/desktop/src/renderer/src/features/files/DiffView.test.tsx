// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { DiffView } from './DiffView'

vi.mock('../../lib/shiki', () => ({ highlightTokens: async () => null }))

it('右键批注实际划选的差异内容，提交后可以继续批注其他选区', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const submit = vi.fn().mockReturnValue(true)
  const beginAnnotation = vi.fn().mockReturnValue(submit)
  const selection = window.getSelection()!
  const rightClick = (element: Element) => act(() => {
    element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }))
  })
  const annotate = async (element: Element, text: string) => {
    await rightClick(element)
    const item = document.body.querySelector<HTMLElement>('[role="menuitem"]')!
    expect(item.textContent).toBe('添加批注')
    await act(() => item.click())
    const area = document.body.querySelector('textarea[aria-label="批注内容"]')!
    expect(document.activeElement).toBe(area)
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, text)
      area.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const confirm = [...document.body.querySelectorAll('button')].find((button) => button.textContent === '添加到对话草稿')!
    await act(() => confirm.click())
  }
  try {
    await act(() => root.render(<DiffView targetId="local" path="/work/a.ts" status="ready" referencePath="a.ts"
      diff={'@@ -3,3 +3,2 @@\n-old\n-  gone\n+next\n common'} beginAnnotation={beginAnnotation} />))
    const line = (index: number) => host.querySelector(`[data-diff-line="${index}"]`)!
    // 一行由多段组成，把行内偏移换成所在的文字节点和它里面的位置。
    const at = (element: Element, offset: number): [Node, number] => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) {
        const length = walker.currentNode.textContent!.length
        if (offset <= length) return [walker.currentNode, offset]
        offset -= length
      }
      throw new Error('偏移超出这一行')
    }
    const [old, gone, next, common] = [line(1), line(2), line(3), line(4)] as const
    expect(host.querySelector('button')).toBeNull()
    await rightClick(old)
    expect(document.body.querySelector('[role="menu"]')).toBeNull()

    // 反向划选按屏幕顺序引用，保留首尾部分且去掉行号列。
    selection.setBaseAndExtent(...at(gone, 5), ...at(old, 2))
    await annotate(gone, '为什么删除？')
    expect(beginAnnotation).toHaveBeenNthCalledWith(1, 'a.ts#L3-L4 (差异中的旧版本)\nld\n-  go')
    expect(submit).toHaveBeenNthCalledWith(1, '为什么删除？')

    // 停在下一行开头时，该行不计入批注。
    selection.setBaseAndExtent(...at(gone, 3), ...at(common, 0))
    await annotate(next, '核对这处替换')
    expect(beginAnnotation).toHaveBeenNthCalledWith(2, 'a.ts (差异片段)\ngone\n+next')
    expect(submit).toHaveBeenNthCalledWith(2, '核对这处替换')
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  } finally {
    selection.removeAllRanges()
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
