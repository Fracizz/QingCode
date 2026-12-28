// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { setGateway } from '../client'
import { clearToasts, useToasts } from '../toast'
import { ZoomableImage } from './ZoomableImage'

it('Android 只保存当前图片的原始字节，选择位置时防止重复提交，取消后可再试', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const request = vi.fn((_json: string) => '{"queued":true}')
  vi.stubGlobal('QnNative', { request })
  vi.stubGlobal('__qnNativeCallback', undefined)
  setGateway(null)
  const host = document.createElement('div')
  const root = createRoot(host)
  const base64 = '/9j/AAE='
  try {
    await act(() => root.render(<ZoomableImage src={'data:image/jpeg;base64,' + base64}
      alt="截图" downloadName="D:\截图\报告.png" error="失败" />))
    const save = () => host.querySelector<HTMLButtonElement>('[aria-label="下载图片"]')
    expect(save()).toBeNull()
    const image = host.querySelector('img')!
    await act(() => image.dispatchEvent(new Event('load')))
    const rotate = host.querySelector<HTMLButtonElement>('[aria-label="顺时针旋转 90°"]')!
    for (const angle of [90, 180, 270, 0, 90]) {
      await act(() => rotate.click())
      expect(image.style.transform).toContain(`rotate(${angle}deg)`)
    }
    for (const result of [false, true]) {
      await act(() => save()!.click())
      expect(save()!.disabled).toBe(true)
      const { id, method, params } = JSON.parse(request.mock.lastCall![0])
      expect(method).toBe('image.save')
      expect(params).toEqual({ name: '报告.jpg', mime: 'image/jpeg', base64 })
      await act(() => window.__qnNativeCallback?.(JSON.stringify({ id, ok: true, result })))
      expect(save()!.disabled).toBe(false)
      expect(useToasts.getState().items.map((item) => item.message)).toEqual(result ? ['已保存图片'] : [])
    }
    clearToasts()
    await act(() => save()!.click())
    const { id } = JSON.parse(request.mock.lastCall![0])
    await act(() => window.__qnNativeCallback?.(JSON.stringify({ id, ok: false, code: 'download', error: '下载失败' })))
    expect(save()!.disabled).toBe(false)
    expect(useToasts.getState().items[0]?.tone).toBe('error')
    await act(() => image.dispatchEvent(new Event('error')))
    expect(save()).toBeNull()
  } finally {
    await act(() => root.unmount())
    clearToasts()
    setGateway(null)
    vi.unstubAllGlobals()
  }
})
