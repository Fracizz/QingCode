// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useFiles } from '../../features/files'
import { currentSideChat, useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import { TooltipProvider } from '../primitives'
import { RightPanelControls } from './RightPanelControls'

it('收起右侧面板时显示可用的固定项，打开后隐藏并保留焦点', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalCodex = useCodex.getState()
  const originalDock = useDock.getState()
  const originalFiles = useFiles.getState()
  const savedDock = localStorage.getItem('qn-dock')
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const pinnedButtons = () => [...host.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="固定的面板"] button')]
  const toggle = () => host.querySelector<HTMLButtonElement>('#qn-right-panel-toggle')!
  try {
    useCodex.setState({ currentTargetId: 'local', currentAgent: 'pi', currentThreadId: null, currentCwd: '/project', sideChats: {} })
    useDock.setState({ view: 'chat', tool: null, picker: false, pinned: ['explorer', 'files'] })
    useFiles.setState({ tabs: [], open: false })
    await act(() => root.render(<TooltipProvider><RightPanelControls showWorkspace /></TooltipProvider>))
    // 没有打开的文件时，对应的固定项先不显示。
    expect(pinnedButtons().map((button) => button.getAttribute('aria-label'))).toEqual(['资源管理器（Ctrl Shift E）'])

    const explorer = pinnedButtons()[0]!
    await act(() => { explorer.focus(); explorer.click() })
    expect(useDock.getState().tool).toBe('explorer')
    expect(pinnedButtons()).toHaveLength(0)
    expect(document.activeElement).toBe(toggle())

    await act(() => toggle().click())
    expect(useDock.getState().tool).toBeNull()
    expect(pinnedButtons()).toHaveLength(1)

    await act(() => useCodex.setState({ currentThreadId: 'parent' }))
    expect(pinnedButtons().map((button) => button.getAttribute('aria-label'))).toEqual(['资源管理器（Ctrl Shift E）'])
    await act(() => useCodex.getState().openSideChat())
    expect(currentSideChat(useCodex.getState())?.open).toBe(true)
    expect(pinnedButtons()).toHaveLength(0)

    await act(() => toggle().click())
    expect(currentSideChat(useCodex.getState())?.open).toBe(false)
    expect(pinnedButtons().map((button) => button.getAttribute('aria-label'))).toEqual(['资源管理器（Ctrl Shift E）'])

    const arrow = host.querySelector<HTMLButtonElement>('[aria-label="右侧面板菜单"]')!
    await act(() => arrow.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    const pinMenu = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((item) => item.textContent === '固定到标题栏')!
    await act(() => pinMenu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
    const pinOptions = document.getElementById(pinMenu.getAttribute('aria-controls')!)!
    expect(pinOptions.textContent).toContain('资源管理器')
    expect(pinOptions.textContent).not.toContain('侧边对话')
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
