// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { currentSideChat, useCodex } from '../../store/codex'
import { TooltipProvider } from '../primitives'
import { MainHeader } from './MainHeader'

it.each(['codex', 'claude', 'pi'] as const)('%s 没有侧聊时顶栏不放侧聊开关，从会话菜单开启后才显示', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useCodex.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const sideToggle = () => host.querySelector<HTMLButtonElement>('[aria-label="展开侧边对话"], [aria-label="收起侧边对话"]')
  const openMenu = () => act(() => host.querySelector('button[aria-label="对话操作"]')!
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
  const menuItem = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .find((element) => element.textContent === label)
  try {
    useCodex.setState({ currentTargetId: 'local', currentAgent: agent, currentThreadId: null, currentCwd: '/project', sideChats: {} })
    await act(() => root.render(<TooltipProvider><MainHeader /></TooltipProvider>))
    // 新对话没有会话可挂侧聊，菜单里也不给入口。
    await openMenu()
    expect(menuItem('开启侧边对话')).toBeUndefined()
    await act(() => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))

    await act(() => useCodex.setState({ currentThreadId: 'parent' }))
    expect(sideToggle()).toBeNull()
    await openMenu()
    await act(() => menuItem('开启侧边对话')!.click())
    expect(currentSideChat(useCodex.getState())).toMatchObject({ open: true })
    expect(sideToggle()?.getAttribute('aria-label')).toBe('收起侧边对话')
    expect(sideToggle()?.getAttribute('aria-expanded')).toBe('true')

    // 收起后侧聊仍在，开关保留用于再次展开，菜单不再重复提供开启入口。
    await act(() => sideToggle()!.click())
    expect(currentSideChat(useCodex.getState())).toMatchObject({ open: false })
    expect(sideToggle()?.getAttribute('aria-label')).toBe('展开侧边对话')
    await openMenu()
    expect(menuItem('开启侧边对话')).toBeUndefined()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(initial, true)
    vi.unstubAllGlobals()
  }
})
