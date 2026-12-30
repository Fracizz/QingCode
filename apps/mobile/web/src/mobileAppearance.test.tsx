// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { setGateway } from './client'
import { useMobileAppearance, useMobilePreferences } from './mobilePreferences'

afterEach(() => {
  document.documentElement.removeAttribute('style')
  delete document.documentElement.dataset.theme
  setGateway(null)
  vi.unstubAllGlobals()
})

it('原生回包前保持首帧主题，系统变色不覆盖手选的启动主题', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useMobilePreferences.getState()
  const save = vi.fn()
  let themeRequestId: number | undefined
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  vi.stubGlobal('QnNative', {
    systemLight: () => true,
    setLaunchTheme: save,
    request(json: string) {
      const { id, method } = JSON.parse(json)
      if (method === 'appearance.systemTheme') themeRequestId = id
      else queueMicrotask(() => window.__qnNativeCallback?.(JSON.stringify({ id, ok: true, result: true })))
      return '{"queued":true}'
    },
  })
  setGateway(null)
  useMobilePreferences.setState({ theme: 'light', followSystemDark: true })
  const root = createRoot(document.createElement('div'))
  function Harness() {
    useMobileAppearance()
    return null
  }
  try {
    await act(() => root.render(<Harness />))
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(save).toHaveBeenCalledWith('light', true)
    await act(() => window.__qnSystemTheme?.(false))
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(save).toHaveBeenCalledTimes(1)
    await act(() => useMobilePreferences.setState({ followSystemDark: false }))
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(save).toHaveBeenLastCalledWith('light', false)
  } finally {
    await act(() => root.unmount())
    window.__qnNativeCallback?.(JSON.stringify({ id: themeRequestId, ok: true, result: true }))
    useMobilePreferences.setState(initial)
  }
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
