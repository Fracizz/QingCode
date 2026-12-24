// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { assert, expect, it, vi } from 'vitest'
import { agentThreadKey, useAgentTerminals } from '../../features/terminal/agentTerminals'
import { useTerminalDock } from '../../features/terminal/dockState'
import { threadKey } from '../../lib/threads'
import { currentSideChat, useCodex } from '../../store/codex'
import { threadListKey } from '../../store/codexState'
import { useProjects } from '../../store/projects'
import { useUi } from '../../store/ui'
import { TooltipProvider } from '../primitives'
import { MainHeader } from './MainHeader'
import type { ThreadActivity } from '@qn/codex-client'

it.each(['codex', 'claude', 'pi'] as const)('%s 普通对话从三点菜单分出终端，已关联时转到原终端', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useCodex.getState()
  const terminals = useAgentTerminals.getState()
  const dock = useTerminalDock.getState()
  const openNew = vi.fn()
  const focus = vi.fn()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const select = async (label: string) => {
    expect(host.querySelector(`button[aria-label="${label}"]`)).toBeNull()
    await act(() => host.querySelector('button[aria-label="对话操作"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent === label)
    assert(item)
    await act(() => item.click())
  }
  try {
    useCodex.setState({ currentTargetId: 'local', currentAgent: agent, currentThreadId: 'parent', currentCwd: '/project' })
    useTerminalDock.setState({ openNew, focus })
    await act(() => root.render(<TooltipProvider><MainHeader /></TooltipProvider>))
    await select('在终端中继续')
    expect(openNew).toHaveBeenCalledExactlyOnceWith({
      targetId: 'local', cwd: '/project', agent: expect.objectContaining({ kind: agent, from: 'parent', fork: true }),
    })
    const link = { termId: 'active', cwd: '/project' }
    await act(() => useAgentTerminals.setState({ links: { local: { [agentThreadKey(agent, 'parent')]: link } } }))
    await select('转到终端')
    expect(focus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targetId: 'local', ...link, expanded: false }))
    expect(openNew).toHaveBeenCalledOnce()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(initial, true)
    useAgentTerminals.setState(terminals, true)
    useTerminalDock.setState(dock, true)
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('%s 点击刷新对话列表后，焦点回到菜单按钮且提示不重开', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useCodex.getState()
  const refreshThreads = vi.fn(async () => {})
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const tooltip = () => document.querySelector('[role="tooltip"]')
  try {
    useCodex.setState({ currentTargetId: 'local', currentCwd: '/project', currentAgent: agent, refreshThreads })
    await act(() => root.render(<TooltipProvider delayDuration={0}><MainHeader /></TooltipProvider>))
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="对话操作"]')!
    const hoverTrigger = () => act(() => {
      trigger.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }))
      return new Promise<void>((resolve) => setTimeout(resolve, 0))
    })

    await hoverTrigger()
    expect(tooltip()?.textContent).toBe('对话操作')
    await act(() => {
      trigger.dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
      trigger.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
      trigger.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body }))
    })
    expect(tooltip()).toBeNull()
    const refresh = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((item) => item.textContent === '刷新对话列表')
    assert(refresh)
    await act(() => refresh.click())
    await act(async () => { await vi.waitFor(() => expect(document.activeElement).toBe(trigger)) })
    expect(refreshThreads).toHaveBeenCalledOnce()
    expect(document.querySelector('[role="menu"]')).toBeNull()
    expect(tooltip()).toBeNull()

    await hoverTrigger()
    expect(tooltip()?.textContent).toBe('对话操作')
    await act(() => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    const menu = document.querySelector('[role="menu"]')
    assert(menu)
    await act(() => menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    await act(async () => { await vi.waitFor(() => expect(document.activeElement).toBe(trigger)) })
    expect(document.querySelector('[role="menu"]')).toBeNull()
    expect(tooltip()).toBeNull()

    await act(() => { trigger.blur(); trigger.focus() })
    expect(tooltip()?.textContent).toBe('对话操作')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(initial, true)
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('%s 主聊顶栏依次显示项目、标题和状态，点标题在侧栏定位', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useCodex.getState()
  const initialProjects = useProjects.getState()
  const initialUi = useUi.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const scope = { targetId: 'local', cwd: '/project' }
  const project = { id: 'project', targetId: scope.targetId, path: scope.cwd, name: '项目 code', trusted: true, lastOpenedAt: 0 }
  const id = 'running-thread'
  const title = '进行一轮快速逐项取值'.repeat(10)
  const locateLabel = '在侧栏定位当前对话'
  try {
    useProjects.setState({ selectedId: project.id, projects: [project] })
    useCodex.setState({
      currentTargetId: scope.targetId, currentCwd: scope.cwd, currentAgent: agent, currentThreadId: id,
      threadLists: { [threadListKey(scope)]: {
        ...scope, loading: false, error: null,
        threads: [{ id, title, agent, cwd: scope.cwd, activity: 'running', preview: '', updatedAt: 0 }],
      } },
    })
    await act(() => root.render(<TooltipProvider><MainHeader /></TooltipProvider>))

    const [projectLabel, titleButton] = Array.from(host.firstElementChild!.children)
    assert(projectLabel && titleButton instanceof HTMLButtonElement)
    expect(projectLabel.textContent).toBe(project.name)
    expect(titleButton.textContent).toBe(title)
    expect(titleButton.getAttribute('data-qn-tip')).toContain(title)
    // 运行中和已完成不占顶栏。
    const badge = () => host.querySelector('[role="status"]')
    const setActivity = (activity: ThreadActivity) => act(() => useCodex.setState(({ threadLists }) => {
      const key = threadListKey(scope)
      const list = threadLists[key]!
      return { threadLists: { ...threadLists, [key]: { ...list, threads: list.threads.map((thread) => ({ ...thread, activity })) } } }
    }))
    expect(badge()).toBeNull()
    for (const [activity, label] of [
      ['pending', '待审批'], ['input', '待回答'], ['failed', '失败'], ['completed', undefined], ['interrupted', '已中断'],
    ] as const) {
      await setActivity(activity)
      expect(badge()?.textContent).toBe(label)
      if (label) expect(titleButton.nextElementSibling).toBe(badge())
    }
    expect(titleButton.getAttribute('aria-label')).toBe(`${locateLabel}：${title}`)
    expect(host.querySelector(`button[aria-label="${locateLabel}"]`)).toBeNull()

    await act(() => titleButton.click())
    expect(useUi.getState().threadListReveal).toEqual({ targetId: scope.targetId, projectId: project.id, threadKey: threadKey(agent, id) })
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(initial, true)
    useProjects.setState(initialProjects, true)
    useUi.setState(initialUi, true)
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('%s 可从会话菜单开启侧聊，主聊顶栏只在侧聊收起时提供展开按钮', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useCodex.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const forkThread = vi.fn(async () => true)
  const sideToggle = () => host.querySelector<HTMLButtonElement>('[aria-label="展开侧边对话"], [aria-label="收起侧边对话"]')
  const openMenu = () => act(() => host.querySelector('button[aria-label="对话操作"]')!
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
  const menuItem = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .find((element) => element.textContent === label)
  try {
    useCodex.setState({ currentTargetId: 'local', currentAgent: agent, currentThreadId: null, forkThread, currentCwd: '/project', sideChats: {} })
    await act(() => root.render(<TooltipProvider><MainHeader /></TooltipProvider>))
    // 新对话没有会话可挂侧聊，菜单里也不给入口。
    await openMenu()
    expect(menuItem('开启侧边对话')).toBeUndefined()
    expect(menuItem('创建分支对话')).toBeUndefined()
    expect(menuItem('在终端中继续')).toBeUndefined()
    await act(() => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))

    await act(() => useCodex.setState({ currentThreadId: 'parent' }))
    expect(sideToggle()).toBeNull()
    await openMenu()
    await act(() => menuItem('创建分支对话')!.click())
    expect(forkThread).toHaveBeenCalledExactlyOnceWith('parent', agent)
    await openMenu()
    await act(() => menuItem('开启侧边对话')!.click())
    expect(currentSideChat(useCodex.getState())).toMatchObject({ open: true })
    expect(sideToggle()).toBeNull()

    // 收起后侧聊仍在，开关保留用于再次展开，菜单不再重复提供开启入口。
    await act(() => useCodex.getState().closeSideChat())
    expect(currentSideChat(useCodex.getState())).toMatchObject({ open: false })
    expect(sideToggle()?.getAttribute('aria-label')).toBe('展开侧边对话')
    expect(sideToggle()?.getAttribute('aria-expanded')).toBe('false')
    await openMenu()
    expect(menuItem('开启侧边对话')).toBeUndefined()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(initial, true)
    vi.unstubAllGlobals()
  }
})
