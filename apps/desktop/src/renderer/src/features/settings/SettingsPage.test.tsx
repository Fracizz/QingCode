// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { SettingsPage } from './SettingsPage'
import { useSettingsDialog } from './dialogState'
import { useSettings } from './settingsStore'

it('无匹配时可进入外观，Esc 从跨分类搜索返回外观并保留输入焦点', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previousSettings = useSettings.getState()
  const previousDialog = useSettingsDialog.getState()
  useSettings.setState({ load: async () => {} })
  useSettingsDialog.setState({ open: true, section: 'general' })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<SettingsPage />))
    const input = host.querySelector<HTMLInputElement>('input[aria-label="搜索设置"]')!
    const search = async (value: string) => {
      await act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    await search('xyz123')
    expect(host.textContent).toContain('没有匹配的设置项')
    const appearance = Array.from(host.querySelectorAll('nav button')).find((item) => item.textContent === '外观') as HTMLButtonElement
    await act(() => appearance.click())
    expect(input.value).toBe('')
    expect(appearance.getAttribute('aria-current')).toBe('page')
    expect(host.querySelector('[aria-label="终端字号"]')).toBeTruthy()
    await search('发送快捷键')
    expect(host.querySelector('h2')?.textContent).toBe('通用')
    await act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(host.querySelector('h2')?.textContent).toBe('外观')
    expect(document.activeElement).toBe(input)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useSettings.setState(previousSettings, true)
    useSettingsDialog.setState(previousDialog, true)
    vi.unstubAllGlobals()
  }
})
