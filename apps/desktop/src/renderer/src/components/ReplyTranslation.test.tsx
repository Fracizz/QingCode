// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { ReplyTranslation } from './ReplyTranslation'

it.each([false, true])('shows translated replies by default and toggles the original (mobile = %s)', async mobile => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const item = { id: 'a', kind: 'agent', text: 'Done', replyTranslation: '完成', streaming: false } as const
  try {
    await act(() => root.render(<ReplyTranslation item={item} mobile={mobile}>
      {(text, action) => <><p>{text}</p><footer>{action}</footer></>}
    </ReplyTranslation>))
    const button = host.querySelector('button')!
    expect(host.querySelector('p')!.textContent).toBe('完成')
    expect(button.closest('footer')).not.toBeNull()
    expect(button.getAttribute('aria-label')).toBe('查看原文')
    await act(() => button.click())
    expect(host.querySelector('p')!.textContent).toBe('Done')
    expect(button.getAttribute('aria-label')).toBe('查看译文')
    await act(() => button.click())
    expect(host.querySelector('p')!.textContent).toBe('完成')
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
