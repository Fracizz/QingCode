// @vitest-environment jsdom
import { act, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { ContextUsagePopover } from '../components/ContextUsageDetails'
import { TooltipProvider } from '../components/primitives'
import { useBrowserPreviewObscured } from './useBrowserPreviewObscured'

function Preview() {
  const pane = useRef<HTMLDivElement>(null)
  const obscured = useBrowserPreviewObscured(true, pane)
  return <div ref={pane} data-obscured={obscured} />
}

it('对话用量留在聊天区时网页可见，浮层与网页重叠时才让出原生视图', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const page = new DOMRect(480, 90, 420, 400)
  let usage = new DOMRect(56, 180, 368, 240)
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-obscured') ? page : usage
  })
  const obscured = () => host.querySelector<HTMLElement>('[data-obscured]')!.dataset.obscured
  try {
    await act(() => root.render(<TooltipProvider>
      <Preview />
      <ContextUsagePopover agent="codex" open />
    </TooltipProvider>))
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('对话用量')
    expect(obscured()).toBe('false')

    usage = new DOMRect(150, 180, 368, 240)
    await act(async () => { await new Promise(requestAnimationFrame) })
    expect(obscured()).toBe('true')

    usage = new DOMRect(56, 180, 368, 240)
    await act(async () => { await new Promise(requestAnimationFrame) })
    expect(obscured()).toBe('false')
  } finally {
    await act(() => root.unmount())
    host.remove()
    rect.mockRestore()
    vi.unstubAllGlobals()
  }
})
