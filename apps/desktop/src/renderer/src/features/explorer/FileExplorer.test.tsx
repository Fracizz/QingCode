// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import * as backend from '../../lib/backend'
import { useSettings } from '../settings/settingsStore'
import { FileExplorer } from './FileExplorer'
import { useExplorer } from './explorerStore'

it('切换文件与差异字号时同步更新文件树虚拟行、键盘滚动和行内重命名', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const list = vi.spyOn(backend, 'call').mockResolvedValue({
    entries: Array.from({ length: 30 }, (_, index) => ({
      name: `file-${String(index).padStart(2, '0')}.txt`,
      kind: 'file',
    })),
  })
  const { settings } = useSettings.getState()
  const { scopes, watchRevision } = useExplorer.getState()
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(72)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(
      <TooltipProvider><FileExplorer targetId="local" root="/project" /></TooltipProvider>,
    ))
    const tree = host.querySelector<HTMLDivElement>('[role="tree"]')!
    const row = (index: number) => tree.querySelectorAll<HTMLDivElement>('[role="treeitem"]')[index]!
    expect(tree.style.fontSize).toBe('13px')
    expect(row(1).style.top).toBe('24px')
    expect(tree.firstElementChild).toHaveProperty('style.height', '720px')

    await act(() => useSettings.setState({ settings: {
      ...settings, general: { ...settings.general, editorFontSize: 24 },
    } }))
    expect(tree.style.fontSize).toBe('24px')
    expect(row(1).style.top).toBe('38px')
    expect(tree.firstElementChild).toHaveProperty('style.height', '1140px')
    await act(() => tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    expect(tree.scrollTop).toBe(4)
    expect(tree.getAttribute('aria-activedescendant')).toBe(row(1).id)

    await act(() => row(1).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    const rename = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((item) => item.textContent === '重命名')!
    await act(() => rename.click())
    const input = tree.querySelector('input')!
    expect(input.value).toBe('file-01.txt')
    expect(input.style.fontSize).toBe('24px')
    expect(Number.parseFloat(input.style.height)).toBeGreaterThan(Number.parseFloat(input.style.lineHeight))
  } finally {
    await act(() => root.unmount())
    host.remove()
    useSettings.setState({ settings })
    useExplorer.setState({ scopes, watchRevision })
    list.mockRestore()
    height.mockRestore()
    vi.unstubAllGlobals()
  }
})
