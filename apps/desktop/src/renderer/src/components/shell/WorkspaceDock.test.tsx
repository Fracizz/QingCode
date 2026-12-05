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

it('工具和文件查看共享四分之三的宽度上限，窗口放宽时恢复偏好', async () => {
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
    const handle = host.querySelector('[aria-label="调整工具栏宽度"]')!
    const panel = handle.parentElement!
    expect(handle.getAttribute('aria-valuemax')).toBe('900')
    await act(() => handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })))
    expect(panel.style.width).toBe('900px')

    await act(() => {
      window.innerWidth = 900
      window.dispatchEvent(new Event('resize'))
    })
    expect(panel.style.width).toBe('450px')
    await act(() => useUi.setState({ sidebarCollapsed: true }))
    expect(panel.style.width).toBe('675px')
    await act(() => useFiles.setState({ open: true }))
    expect(panel.style.width).toBe('200px')
    expect(host.querySelector<HTMLElement>('.qn-vt-dock-files')?.style.width).toBe('475px')
    expect(useDock.getState()).toMatchObject({ toolWidth: 900, filesWidth: 560 })

    await act(() => {
      useFiles.setState({ open: false })
      window.innerWidth = 1500
      window.dispatchEvent(new Event('resize'))
    })
    expect(panel.style.width).toBe('900px')

    await act(() => {
      useDock.setState({ tool: null })
      useFiles.setState({ open: true })
      window.innerWidth = 2400
      window.dispatchEvent(new Event('resize'))
    })
    const filesHandle = host.querySelector('[aria-label="调整文件面板宽度"]')!
    const filesPanel = filesHandle.parentElement!
    expect(filesPanel.style.width).toBe('560px')
    await act(() => filesHandle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })))
    expect(filesPanel.style.width).toBe('570px')
    await act(() => filesHandle.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })))
    expect(filesHandle.getAttribute('aria-valuemax')).toBe('1800')
    expect(filesPanel.style.width).toBe('1800px')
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
