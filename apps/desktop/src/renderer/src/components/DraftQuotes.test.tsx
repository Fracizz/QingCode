// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { DraftQuotes } from './DraftQuotes'

it('shows the quote with its note and lets both be edited or removed', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onEdit = vi.fn()
  const onRemove = vi.fn()
  const type = (label: string, value: string) => act(() => {
    const field = host.querySelector<HTMLTextAreaElement>(`[aria-label="${label}"]`)!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  try {
    await act(() => root.render(<DraftQuotes annotations={[{ id: 'a', quote: '原文', comment: '批注' }]} onEdit={onEdit} onRemove={onRemove} />))
    expect(host.querySelector('summary')?.textContent).toContain('原文批注')
    await type('编辑批注', '新批注')
    expect(onEdit).toHaveBeenLastCalledWith('a', { comment: '新批注' })
    await type('编辑引用文字', '新原文')
    expect(onEdit).toHaveBeenLastCalledWith('a', { quote: '新原文' })
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="移除引用 原文"]')!.click())
    expect(onRemove).toHaveBeenCalledExactlyOnceWith('a')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
