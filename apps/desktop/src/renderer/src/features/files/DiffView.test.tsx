// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { DiffView } from './DiffView'

it('Git 差异按旧版本选择连续行，确认后把源码与批注交给对话草稿', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const submit = vi.fn().mockReturnValue(true)
  const beginAnnotation = vi.fn().mockReturnValue(submit)
  const click = (label: string) => [...host.querySelectorAll('button')].find((button) =>
    button.textContent?.trim() === label || button.getAttribute('aria-label') === label)!
  try {
    await act(() => root.render(<DiffView targetId="local" path="/work/a.ts" status="ready" referencePath="a.ts"
      diff={'@@ -3,3 +3,2 @@\n-old\n-  gone\n+next\n common'} beginAnnotation={beginAnnotation} />))
    await act(() => click('旧版本第 3 行').click())
    await act(() => click('旧版本第 4 行').dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })))
    await act(() => click('添加批注').click())
    expect(beginAnnotation).toHaveBeenCalledExactlyOnceWith('a.ts#L3-L4 (差异中的旧版本)\nold\n  gone')
    const area = document.body.querySelector('textarea[aria-label="批注内容"]')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, '为什么删除？')
      area.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const confirm = [...document.body.querySelectorAll('button')].find((button) => button.textContent === '添加到对话草稿')!
    await act(() => confirm.click())
    expect(submit).toHaveBeenCalledExactlyOnceWith('为什么删除？')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
