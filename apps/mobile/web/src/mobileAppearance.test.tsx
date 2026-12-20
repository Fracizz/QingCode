// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { setGateway } from './client'
import { useMobileAppearance, useMobilePreferences } from './mobilePreferences'

afterEach(() => {
  document.documentElement.removeAttribute('style')
  setGateway(null)
  vi.unstubAllGlobals()
})

it('切换页面时把当前底色交给 Android 系统导航区，读不到有效色值时不传', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useMobilePreferences.getState()
  const bars = vi.fn()
  vi.stubGlobal('QnNative', {
    request(json: string) {
      const { id, method, params } = JSON.parse(json)
      if (method === 'appearance.systemBars') bars(params)
      queueMicrotask(() => window.__qnNativeCallback?.(JSON.stringify({ id, ok: true, result: true })))
      return '{"queued":true}'
    },
  })
  setGateway(null)
  useMobilePreferences.setState({ theme: 'light', followSystemDark: false })
  const style = document.documentElement.style
  style.setProperty('--color-qn-bg', '#fff')
  style.setProperty('--color-qn-grouped', '#e1e8e5')
  const root = createRoot(document.createElement('div'))
  function Harness({ grouped }: { grouped: boolean }) {
    useMobileAppearance(grouped)
    return null
  }

  try {
    await act(async () => root.render(<Harness grouped />))
    expect(bars).toHaveBeenLastCalledWith({ light: true, background: '#e1e8e5' })
    await act(async () => root.render(<Harness grouped={false} />))
    expect(bars).toHaveBeenLastCalledWith({ light: true, background: '#ffffff' })
    style.setProperty('--color-qn-grouped', 'rgb(1 2 3)')
    await act(async () => root.render(<Harness grouped />))
    expect(bars).toHaveBeenLastCalledWith({ light: true })
  } finally {
    await act(async () => root.unmount())
    useMobilePreferences.setState(initial)
  }
})
