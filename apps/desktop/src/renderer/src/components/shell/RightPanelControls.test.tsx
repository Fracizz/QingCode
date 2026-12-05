// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useFiles } from '../../features/files'
import { currentSideChat, useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import { TooltipProvider } from '../primitives'
import { RightPanelControls } from './RightPanelControls'

it('标题栏固定的面板一键打开，未满足条件的面板不显示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalCodex = useCodex.getState()
  const originalDock = useDock.getState()
  const originalFiles = useFiles.getState()
  const savedDock = localStorage.getItem('qn-dock')
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const pinnedButtons = () => [...host.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="固定的面板"] button')]
  try {
    useCodex.setState({ currentTargetId: 'local', currentAgent: 'pi', currentThreadId: null, currentCwd: '/project', sideChats: {} })
    useDock.setState({ view: 'chat', tool: null, picker: false, pinned: ['explorer', 'files', 'sideChat'] })
    useFiles.setState({ tabs: [], open: false })
    await act(() => root.render(<TooltipProvider><RightPanelControls showWorkspace /></TooltipProvider>))
    // 没有打开的文件和会话时，对应的固定项先不显示。
    expect(pinnedButtons().map((button) => button.getAttribute('aria-label'))).toEqual(['资源管理器（Ctrl Shift E）'])

    await act(() => pinnedButtons()[0]!.click())
    expect(useDock.getState().tool).toBe('explorer')
    expect(pinnedButtons()[0]!.getAttribute('aria-pressed')).toBe('true')

    await act(() => useCodex.setState({ currentThreadId: 'parent' }))
    const side = pinnedButtons().find((button) => button.getAttribute('aria-label') === '侧边对话')!
    await act(() => side.click())
    expect(currentSideChat(useCodex.getState())?.open).toBe(true)

    await act(() => pinnedButtons()[0]!.click())
    expect(useDock.getState().tool).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(originalCodex, true)
    useDock.setState(originalDock, true)
    useFiles.setState(originalFiles, true)
    if (savedDock === null) localStorage.removeItem('qn-dock')
    else localStorage.setItem('qn-dock', savedDock)
    vi.unstubAllGlobals()
  }
})
