// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useFiles } from '../../features/files'
import { useDock } from '../../store/dock'
import { useUi } from '../../store/ui'
import { TooltipProvider } from '../primitives'
import { WorkspaceDock } from './WorkspaceDock'

vi.mock('../../features/files/FilePane', () => ({ FilePane: () => null }))

it('工具分隔条的上限随窗口、侧栏及文件查看面板变化', async () => {
  const originalDock = useDock.getState()
  const originalUi = useUi.getState()
  const originalFiles = useFiles.getState()
  const savedDock = localStorage.getItem('qn-dock')
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('innerWidth', 1500)
  useDock.setState({ tool: 'run', toolWidth: 280, filesWidth: 560 })
  useUi.setState({ sidebarWidth: 300, sidebarCollapsed: false })
  useFiles.setState({ open: false })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(<TooltipProvider><WorkspaceDock /></TooltipProvider>))
    const handle = host.querySelector('[role="separator"]')!
    const panel = handle.parentElement!
    expect(handle.getAttribute('aria-valuemax')).toBe('800')
    await act(() => handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })))
    expect(panel.style.width).toBe('800px')

    await act(() => {
      window.innerWidth = 900
      window.dispatchEvent(new Event('resize'))
    })
    expect(panel.style.width).toBe('400px')
    await act(() => useUi.setState({ sidebarCollapsed: true }))
    expect(panel.style.width).toBe('600px')
    await act(() => useFiles.setState({ open: true }))
    expect(panel.style.width).toBe('226px')
    expect(useDock.getState().toolWidth).toBe(800)

    await act(() => {
      useFiles.setState({ open: false })
      window.innerWidth = 1500
      window.dispatchEvent(new Event('resize'))
    })
    expect(panel.style.width).toBe('800px')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useUi.setState(originalUi, true)
    useDock.setState(originalDock, true)
    useFiles.setState(originalFiles, true)
    if (savedDock === null) localStorage.removeItem('qn-dock')
    else localStorage.setItem('qn-dock', savedDock)
    vi.unstubAllGlobals()
  }
})
