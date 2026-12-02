// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { ZoomableImage } from './ZoomableImage'

it('图片超出视口后可按住左键平移，拖动结束后保留原始尺寸，单击仍可切换', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<ZoomableImage src="data:image/png;base64,AAAA" alt="图片" allowOriginalSize />))
    const image = host.querySelector('img')!
    const viewport = host.querySelector<HTMLElement>('[role="region"]')!
    const actualSize = () => [...host.querySelectorAll('button')].find((button) => button.textContent === '原始尺寸')!
    const capture = vi.fn()
    Object.defineProperty(image, 'setPointerCapture', { value: capture })
    Object.defineProperties(viewport, {
      clientWidth: { value: 240 }, clientHeight: { value: 180 },
      scrollWidth: { get: () => actualSize().getAttribute('aria-pressed') === 'true' ? 480 : 240 },
      scrollHeight: { get: () => actualSize().getAttribute('aria-pressed') === 'true' ? 360 : 180 },
    })
    const pointer = (type: string, x: number, y: number) => image.dispatchEvent(new PointerEvent(type, {
      bubbles: true, pointerType: 'mouse', pointerId: 1, button: 0,
      buttons: type === 'lostpointercapture' ? 0 : 1, clientX: x, clientY: y,
    }))

    await act(() => {
      pointer('pointerdown', 100, 100)
      image.click()
    })
    expect(capture).not.toHaveBeenCalled()
    expect(actualSize().getAttribute('aria-pressed')).toBe('true')

    await act(() => {
      pointer('pointerdown', 100, 100)
      pointer('pointermove', 60, 70)
      pointer('lostpointercapture', 60, 70)
      image.click()
    })
    expect(capture).toHaveBeenCalledExactlyOnceWith(1)
    expect([viewport.scrollLeft, viewport.scrollTop]).toEqual([40, 30])
    expect(actualSize().getAttribute('aria-pressed')).toBe('true')

    await act(() => {
      pointer('pointerdown', 100, 100)
      pointer('pointermove', 99, 98)
      pointer('lostpointercapture', 99, 98)
      image.click()
    })
    expect([viewport.scrollLeft, viewport.scrollTop]).toEqual([40, 30])
    expect(actualSize().getAttribute('aria-pressed')).toBe('false')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
