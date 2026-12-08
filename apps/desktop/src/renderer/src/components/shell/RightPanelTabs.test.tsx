// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useFiles } from '../../features/files'
import { currentTerminalScope, useTerminalDock } from '../../features/terminal/dockState'
import { currentSideChat, useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import { TooltipProvider } from '../primitives'
import { RightPanelTabs } from './RightPanelTabs'

it('标签条列出全部面板，点一下切换，再点收起', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalCodex = useCodex.getState()
  const originalDock = useDock.getState()
  const originalFiles = useFiles.getState()
  const savedDock = localStorage.getItem('qn-dock')
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const tab = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="toolbar"] button')]
    .find((button) => button.getAttribute('aria-label')?.startsWith(label))!
  try {
    useCodex.setState({ currentTargetId: 'local', currentAgent: 'pi', currentThreadId: 'parent', currentCwd: '/project', sideChats: {} })
    useDock.setState({ view: 'chat', tool: 'explorer', picker: false })
    useFiles.setState({ tabs: [], open: false })
    await act(() => root.render(<TooltipProvider><RightPanelTabs title="资源管理器" /></TooltipProvider>))

    const labels = [...host.querySelectorAll('[role="toolbar"] button')].map((button) => button.getAttribute('aria-label'))
    expect(labels).toEqual(['资源管理器（Ctrl Shift E）', '搜索（Ctrl Shift F）', '源代码管理（Ctrl Shift G）',
      '运行（Ctrl Shift R）', '定时任务（Ctrl Shift Y）', '侧边对话'])
    expect(tab('资源管理器').getAttribute('aria-pressed')).toBe('true')

    await act(() => tab('源代码管理').click())
    expect(useDock.getState().tool).toBe('git')
    expect(tab('源代码管理').getAttribute('aria-pressed')).toBe('true')

    await act(() => tab('侧边对话').click())
    expect(currentSideChat(useCodex.getState())?.open).toBe(true)
    expect(tab('侧边对话').getAttribute('aria-pressed')).toBe('true')

    await act(() => tab('源代码管理').click())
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

it('终端最大化时打开工具面板不还原终端，打开侧聊才还原', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalCodex = useCodex.getState()
  const originalDock = useDock.getState()
  const originalFiles = useFiles.getState()
  const originalTerminal = useTerminalDock.getState()
  const savedDock = localStorage.getItem('qn-dock')
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const tab = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="toolbar"] button')]
    .find((button) => button.getAttribute('aria-label')?.startsWith(label))!
  let scope = ''
  const expanded = () => useTerminalDock.getState().preferences[scope]?.expanded === true
  try {
    useCodex.setState({ currentTargetId: 'local', currentAgent: 'claude', currentThreadId: 'parent', currentCwd: '/project', sideChats: {} })
    useDock.setState({ view: 'chat', tool: null, picker: false })
    useFiles.setState({ tabs: [], open: false })
    scope = currentTerminalScope(useCodex.getState())
    useTerminalDock.setState({ openScopes: new Set([scope]), preferences: { [scope]: { expanded: true } } })
    await act(() => root.render(<TooltipProvider><RightPanelTabs title="资源管理器" /></TooltipProvider>))

    await act(() => tab('源代码管理').click())
    expect(useDock.getState().tool).toBe('git')
    expect(expanded()).toBe(true)

    await act(() => tab('侧边对话').click())
    expect(expanded()).toBe(false)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(originalCodex, true)
    useDock.setState(originalDock, true)
    useFiles.setState(originalFiles, true)
    useTerminalDock.setState(originalTerminal, true)
    if (savedDock === null) localStorage.removeItem('qn-dock')
    else localStorage.setItem('qn-dock', savedDock)
    vi.unstubAllGlobals()
  }
})
