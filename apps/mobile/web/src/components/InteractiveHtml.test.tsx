// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { InteractiveHtml } from './InteractiveHtml'

vi.mock('../browserGateway', async (original) => ({
  ...await original<typeof import('../browserGateway')>(), browserBuild: true,
}))

it('手机网页只向当前沙箱提供的一次性端口交付文档，忽略无关消息和后续导航', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const html = '<script>document.body.append(42)</script>'
  try {
    await act(() => root.render(<InteractiveHtml title="preview.html" html={html} notice="" />))
    const frame = host.querySelector('iframe')!
    expect(frame.getAttribute('src')).toBe('/web/html-preview')
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
    expect(frame.hasAttribute('srcdoc')).toBe(false)
    const port = { postMessage: vi.fn(), close: vi.fn() }
    const ready = (source: Window, origin: string) => window.dispatchEvent(new MessageEvent('message', {
      data: 'qn-html-preview', source, origin, ports: [port as unknown as MessagePort],
    }))
    ready(window, 'null')
    ready(frame.contentWindow!, location.origin)
    expect(port.postMessage).not.toHaveBeenCalled()
    ready(frame.contentWindow!, 'null')
    ready(frame.contentWindow!, 'null')
    expect(port.postMessage).toHaveBeenCalledExactlyOnceWith(html)
    expect(port.close).toHaveBeenCalledTimes(1)
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
