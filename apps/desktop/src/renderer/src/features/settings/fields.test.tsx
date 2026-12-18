// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { SwitchField } from './fields'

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
