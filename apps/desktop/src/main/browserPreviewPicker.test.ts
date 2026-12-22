// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cancelBrowserPicker, pickBrowserElement } from './browserPreviewPicker'

function startRegion() {
  vi.stubGlobal('CSS', { supports: () => true })
  const result = pickBrowserElement('Highlight', 'Esc', 'region')
  const overlay = document.documentElement.lastElementChild!
  // jsdom 不实现指针捕获，按浏览器捕获后的投递方式将事件发给覆盖层。
  Object.defineProperty(overlay, 'setPointerCapture', { value: vi.fn() })
  const send = (type: string, clientX: number, clientY: number, pointerId = 1) => {
    overlay.dispatchEvent(new PointerEvent(type, { clientX, clientY, pointerId, bubbles: true, cancelable: true }))
  }
  return { result, overlay, send }
}

afterEach(() => {
  cancelBrowserPicker()
  vi.unstubAllGlobals()
})

it('反向框选按视口裁切截图，批注坐标包含页面滚动，忽略其他指针', async () => {
  vi.stubGlobal('scrollX', 14)
  vi.stubGlobal('scrollY', 250)
  const { result, overlay, send } = startRegion()
  send('pointerdown', 170, 140)
  send('pointermove', 60, 32)
  send('pointerup', 60, 32, 2)
  send('pointerup', -10, 20)
  expect(await result).toMatchObject({
    bounds: { x: 0, y: 20, width: 170, height: 120 },
    region: { x: 14, y: 270 }, width: 170, height: 120,
  })
  expect(overlay.isConnected).toBe(false)
})

it('轻点、丢失捕获和拖动中改变缩放后均可重新框选', async () => {
  const { result, overlay, send } = startRegion()
  send('pointerdown', 20, 20)
  send('pointerup', 21, 20)
  send('click', 21, 20)
  send('pointerdown', 20, 20)
  send('lostpointercapture', 70, 70)
  send('pointerdown', 24, 30)
  window.dispatchEvent(new Event('resize'))
  send('pointerup', 80, 90)
  expect(overlay.isConnected).toBe(true)
  send('pointerdown', 50, 70)
  send('pointerup', innerWidth + 5, innerHeight + 10)
  expect(await result).toMatchObject({ bounds: { x: 50, y: 70, width: innerWidth - 50, height: innerHeight - 70 } })
})

it('拖动中按 Esc 取消并释放覆盖层', async () => {
  const { result, overlay, send } = startRegion()
  send('pointerdown', 12, 40)
  send('pointermove', 50, 80)
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  expect(await result).toBeNull()
  expect(overlay.isConnected).toBe(false)
})
