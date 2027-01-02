// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { PercentSlider, SwitchField } from './fields'

it('启停项点文字或开关都能切换，禁用时不响应', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onChange = vi.fn()
  const toggle = () => host.querySelector<HTMLButtonElement>('[role="switch"]')!

  try {
    await act(() => root.render(<SwitchField label="启用" checked={false} onChange={onChange} />))
    expect(toggle().getAttribute('aria-label')).toBe('启用')
    await act(() => host.querySelector('label')!.click())
    await act(() => toggle().click())
    expect(onChange.mock.calls).toEqual([[true], [true]])

    await act(() => root.render(<SwitchField label="启用" checked disabled onChange={onChange} />))
    await act(() => toggle().click())
    expect(onChange).toHaveBeenCalledTimes(2)
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('百分比滑块逐步预览，提交后按新值显示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onPreview = vi.fn()
  const onChange = vi.fn()
  try {
    await act(() => root.render(<PercentSlider label="玻璃透明度" value={35} max={100} step={5} onPreview={onPreview} onChange={onChange} />))
    const thumb = host.querySelector<HTMLElement>('[role="slider"]')!
    expect(thumb.getAttribute('aria-label')).toBe('玻璃透明度')
    expect(thumb.getAttribute('aria-valuetext')).toBe('35%')
    const press = (key: string) => act(() => thumb.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })))
    await press('ArrowRight')
    expect(onPreview.mock.calls).toEqual([[40]])
    expect(onChange.mock.calls).toEqual([[40]])
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
