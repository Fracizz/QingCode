// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { StorageSection } from './StorageSection'

it('保留天数越界不可保存，手动清理必须确认', async () => {
  const data = {
    policy: { logDays: 30, downloadDays: 7, limitMiB: 1024 },
    groups: { logs: { bytes: 1024, removable: 512 }, downloads: { bytes: 0, removable: 0 }, scratch: { bytes: 0, removable: 0 } },
    failed: 0, freed: 0,
  }
  const save = vi.fn(async (policy) => ({ ...data, policy }))
  const clean = vi.fn(async () => ({ ...data, freed: 512 }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('qn', { storage: { inspect: async () => data, save, clean } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const button = (label: string) => [...host.querySelectorAll('button')].find((item) => item.textContent === label)!
  try {
    await act(() => root.render(<StorageSection />))
    expect(host.textContent).toContain('可清理 512 B')
    const input = host.querySelector<HTMLInputElement>('input')!
    const edit = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await edit('181')
    expect(button('保存并应用').disabled).toBe(true)
    await edit('180')
    await act(() => button('保存并应用').click())
    expect(save).toHaveBeenCalledWith({ ...data.policy, logDays: 180 })
    await act(() => button('立即清理').click())
    await act(() => button('取消').click())
    expect(clean).not.toHaveBeenCalled()
    await act(() => button('立即清理').click())
    await act(() => button('确认清理缓存').click())
    expect(clean).toHaveBeenCalledOnce()
    expect(host.textContent).toContain('已释放 512 B')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
