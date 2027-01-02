// @vitest-environment jsdom
import { act, Profiler } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { addEnglishMessages, applyNotification, CodexRpc, getLocale, setLocale, threadTools, toolsKey, type ServerNotification } from '@qn/codex-client'
import { LOCAL_TARGET, type Project, type SshTarget, type TargetStateEvent } from '../../../../shared/backendApi'
import { useSettings } from '../../features/settings/settingsStore'
import { useAgentTerminals } from '../../features/terminal/agentTerminals'
import { currentTerminalScope, terminalScope, useTerminalDock } from '../../features/terminal/dockState'
import { AppUpdateDialog } from '../../features/updates/AppUpdateDialog'
import componentsEn from '../../i18n/components.en'
import { sessionKey } from '../../lib/agents'
import { emptyThreadPrefs, parseThreadPrefs } from '../../lib/threadPrefs'
import { BackendCodexTransport } from '../../lib/codexTransport'
import type { ThreadSummary } from '../../lib/threads'
import { useCodex } from '../../store/codex'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { useThreadPrefs } from '../../store/threadPrefs'
import { useUi } from '../../store/ui'
import { TooltipProvider, tooltipDelay } from '../primitives'
import { ProjectTree } from './ProjectTree'
import { Sidebar } from './Sidebar'
import { TargetConnectError } from './TargetSwitcher'

/** 打开工作区标题栏的「更多工作区操作」菜单。 */
async function openWorkspaceMenu(host: HTMLElement) {
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="更多工作区操作"]')!
  await act(() => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
}

const workspaceMenuItem = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((element) => element.textContent === label)

async function pickWorkspaceAction(host: HTMLElement, label: string) {
  await openWorkspaceMenu(host)
  await act(() => workspaceMenuItem(label)!.click())
}

/** 通过工作区菜单切换显示方式或排序。 */
async function pickFilter(host: HTMLElement, label: string) {
  await openWorkspaceMenu(host)
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((element) => element.textContent === label)!
  await act(() => item.click())
}

it('工作区可单独关闭主机连接失败提示，切换布局后保持关闭', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalTargets = useTargets.getState()
  const layoutKey = 'qn-sidebar-workspace-layout'
  const originalLayout = localStorage.getItem(layoutKey)
  localStorage.setItem(layoutKey, 'mixed')
  const remote: SshTarget = { id: 'failed-remote', kind: 'ssh', name: '远端一', host: 'example', port: 22, username: 'dev', auth: { kind: 'agent' } }
  const other = { ...remote, id: 'other-remote', name: '远端二' }
  const detail = 'SSH 连接失败：Connection lost before handshake'
  const status = { id: remote.id, state: 'error', detail } as const
  useTargets.setState({
    targets: [LOCAL_TARGET, remote, other], sidebarIds: [remote.id, other.id], loaded: true,
    states: { [remote.id]: status, [other.id]: { ...status, id: other.id } },
    connectErrors: { [remote.id]: detail, [other.id]: detail },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onConnect = vi.fn()
  const noop = () => {}
  const group = (target: SshTarget) => host.querySelector(`section[aria-label="${target.name}"]`)

  try {
    await act(() => root.render(<TooltipProvider><Sidebar onMobile={noop} onRemoteConnections={noop} onSettings={noop}
      onAdd={noop} onAddProject={noop} onEdit={noop} onSelect={noop} onConnect={onConnect} onDisconnect={noop} onForgetSecret={noop} /></TooltipProvider>))
    const close = group(remote)?.querySelector<HTMLButtonElement>('button[aria-label="关闭提示"]')
    expect(close).toBeTruthy()
    await act(() => close?.click())
    expect(group(remote)?.querySelector('[role="alert"]')).toBeNull()
    expect(group(other)?.querySelector('[role="alert"]')?.textContent).toContain(detail)
    expect(useTargets.getState().states[remote.id]).toEqual(status)
    expect(useTargets.getState().connectErrors[remote.id]).toBe(detail)
    expect(onConnect).not.toHaveBeenCalled()

    await pickFilter(host, '按主机分组')
    expect(group(remote)?.querySelector('[role="alert"]')).toBeNull()
    const retry = group(other)?.querySelector<HTMLButtonElement>('button[aria-label="重试"]')
    expect(retry).toBeTruthy()
    await act(() => retry?.click())
    expect(onConnect).toHaveBeenCalledExactlyOnceWith(other.id)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(originalTargets, true)
    if (originalLayout === null) localStorage.removeItem(layoutKey)
    else localStorage.setItem(layoutKey, originalLayout)
    vi.unstubAllGlobals()
  }
})

it('工作区仅在自动重连超过五秒后显示错误，恢复连接后清除', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const originalTargets = useTargets.getState()
  const target: SshTarget = { id: 'remote', kind: 'ssh', name: '远端', host: 'example', port: 22, username: 'dev', auth: { kind: 'agent' } }
  useTargets.setState({ targets: [target] })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const alert = () => host.querySelector('[role="alert"]')
  const publish = (state: TargetStateEvent['state'], reconnectStartedAt?: number, detail = '连接已断开') => act(() => {
    useTargets.setState({
      states: { [target.id]: { id: target.id, state, reconnectStartedAt } },
      connectErrors: state === 'error' ? { [target.id]: detail } : {},
    })
  })
  const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })

  try {
    await act(() => root.render(<TargetConnectError targetId={target.id} withName onRetry={vi.fn()} />))
    const firstDisconnect = Date.now()
    await advance(1000)
    await publish('error', firstDisconnect)
    expect(alert()).toBeNull()
    await advance(2000)
    await publish('ready')
    await advance(2000)
    expect(alert()).toBeNull()

    const nextDisconnect = Date.now()
    await advance(1000)
    await publish('error', nextDisconnect)
    await advance(2000)
    await publish('error', nextDisconnect, 'server 连接已关闭')
    await advance(1999)
    expect(alert()).toBeNull()
    await advance(1)
    const visible = alert()
    expect(visible?.textContent).toBe('远端: server 连接已关闭')
    await publish('error', nextDisconnect)
    expect(alert()).toBe(visible)
    await publish('ready')
    expect(alert()).toBeNull()

    await publish('error')
    expect(alert()?.textContent).toBe('远端: 连接已断开')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(originalTargets, true)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('侧栏底部图标提供可访问名称和应用内提示，并打开对应入口', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onMobile = vi.fn()
  const onRemoteConnections = vi.fn()
  const onSettings = vi.fn()
  const noop = () => {}

  try {
    await act(() => root.render(<TooltipProvider delayDuration={tooltipDelay}><Sidebar onMobile={onMobile} onRemoteConnections={onRemoteConnections} onSettings={onSettings}
      onAdd={noop} onAddProject={noop} onEdit={noop} onSelect={noop} onConnect={noop} onDisconnect={noop} onForgetSecret={noop} /></TooltipProvider>))

    const mobileButton = host.querySelector('button[aria-label="远程访问"]')!
    await act(() => {
      mobileButton.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }))
      vi.advanceTimersByTime(tooltipDelay)
    })
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('远程访问')
    await act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    expect(document.querySelector('[role="tooltip"]')).toBeNull()

    for (const [label, onClick] of [['远程访问', onMobile], ['连接', onRemoteConnections], ['设置', onSettings]] as const) {
      const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
      expect(button.textContent).toBe('')
      expect(button.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
      await act(() => button.focus())
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(label)
      await act(() => button.click())
      expect(onClick).toHaveBeenCalledOnce()
    }
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it.each([
  ['zh', '帮助文档', '设置', '在线帮助文档', '反馈 Bug', '访问 GitHub', '%E5%B8%AE%E5%8A%A9%E6%96%87%E6%A1%A3.md'],
  ['en', 'User guide', 'Settings', 'Online user guide', 'Report a bug', 'Visit GitHub', 'HELP.md'],
] as const)('侧栏帮助菜单打开在线指南、反馈页面和仓库首页（%s）', async (locale, help, settings, guide, issue, github, guidePath) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  const initialLocale = getLocale()
  addEnglishMessages(componentsEn)
  setLocale(locale)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const noop = () => {}

  try {
    await act(() => root.render(<TooltipProvider><Sidebar onMobile={noop} onRemoteConnections={noop} onSettings={noop}
      onAdd={noop} onAddProject={noop} onEdit={noop} onSelect={noop} onConnect={noop} onDisconnect={noop} onForgetSecret={noop} /></TooltipProvider>))
    const trigger = host.querySelector<HTMLButtonElement>(`button[aria-label="${help}"]`)!
    expect(trigger.previousElementSibling?.getAttribute('aria-label')).toBe(settings)
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    await act(() => trigger.focus())
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(help)

    await act(() => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    expect(items().map((item) => item.textContent)).toEqual([guide, issue, github])
    expect(open).not.toHaveBeenCalled()
    await act(() => items()[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(open).toHaveBeenCalledExactlyOnceWith(`https://github.com/Fracizz/QingCode/blob/next/${guidePath}`, '_blank', 'noopener,noreferrer')
    expect(document.querySelector('[role="menu"]')).toBeNull()
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger))

    await act(() => trigger.dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true })))
    await act(() => items()[1]!.click())
    expect(open).toHaveBeenCalledTimes(2)
    expect(open).toHaveBeenLastCalledWith('https://github.com/Fracizz/QingCode/issues/new', '_blank', 'noopener,noreferrer')
    expect(document.querySelector('[role="menu"]')).toBeNull()

    await act(() => trigger.dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true })))
    await act(() => items()[2]!.click())
    expect(open).toHaveBeenCalledTimes(3)
    expect(open).toHaveBeenLastCalledWith('https://github.com/Fracizz/QingCode', '_blank', 'noopener,noreferrer')
    expect(document.querySelector('[role="menu"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    setLocale(initialLocale)
    open.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('点击 Windows 侧栏品牌标识会打开软件更新并重新检查', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const check = vi.fn().mockResolvedValue(null)
  vi.stubGlobal('qn', { platform: 'win32', version: async () => '0.0.5-beta.2', requestPort: vi.fn(), updates: { check } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const noop = () => {}

  try {
    await act(() => root.render(<TooltipProvider>
      <Sidebar onMobile={noop} onRemoteConnections={noop} onSettings={noop}
        onAdd={noop} onAddProject={noop} onEdit={noop} onSelect={noop} onConnect={noop} onDisconnect={noop} onForgetSecret={noop} />
      <AppUpdateDialog ready />
    </TooltipProvider>))
    expect(check).toHaveBeenCalledOnce()
    expect(document.querySelector('[role="dialog"]')).toBeNull()

    const brand = host.querySelector<HTMLButtonElement>('button[aria-label="QingCode v0.0.5-beta.2 · 检查更新"]')!
    expect(brand.textContent).toBe('QingCode')
    expect(brand.querySelector('svg')).not.toBeNull()
    await act(() => brand.focus())
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('v0.0.5-beta.2 · 检查更新')
    await act(() => brand.click())
    expect(check).toHaveBeenCalledTimes(2)
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('当前已是最新版本。')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('工作区新增项目按钮打开模态框入口', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onAddProject = vi.fn()
  const noop = () => {}

  try {
    await act(() => root.render(<TooltipProvider><Sidebar onMobile={noop} onRemoteConnections={noop} onSettings={noop}
      onAdd={noop} onAddProject={onAddProject} onEdit={noop} onSelect={noop} onConnect={noop}
      onDisconnect={noop} onForgetSecret={noop} /></TooltipProvider>))
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="新增项目"]')!
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog')
    await act(() => trigger.click())
    expect(onAddProject).toHaveBeenCalledExactlyOnceWith(trigger)
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('工作区工具栏只保留搜索、排序和新增，其余操作在菜单里', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const layoutKey = 'qn-sidebar-workspace-layout'
  const originalLayout = localStorage.getItem(layoutKey)
  const originalTargets = useTargets.getState()
  const originalProjects = useProjects.getState()
  const target: SshTarget = { id: 'toolbar-remote', kind: 'ssh', name: '空项目主机', host: 'example', port: 22, username: 'dev', auth: { kind: 'agent' } }
  const empty = { projects: [], loading: false, error: null }
  useTargets.setState({ targets: [LOCAL_TARGET, target], sidebarIds: [target.id], loaded: true })
  useProjects.setState({ byTarget: { [LOCAL_TARGET.id]: empty, [target.id]: empty }, load: vi.fn(async () => undefined) })
  localStorage.setItem(layoutKey, 'mixed')
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const noop = () => {}
  const onAddProject = vi.fn()
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!

  try {
    await act(() => root.render(<TooltipProvider><Sidebar onMobile={noop} onRemoteConnections={noop} onSettings={noop}
      onAdd={noop} onAddProject={onAddProject} onEdit={noop} onSelect={noop} onConnect={noop} onDisconnect={noop} onForgetSecret={noop} /></TooltipProvider>))
    const search = button('搜索对话或项目')
    const header = search.parentElement!
    const add = button('新增项目')
    expect(host.querySelector('section[aria-label="空项目主机"]')?.childElementCount).toBe(0)
    expect(host.querySelector('section[aria-label="本机"]')?.childElementCount).toBe(0)
    const labels = () => [...header.querySelectorAll('button')].map((element) => element.getAttribute('aria-label'))
    const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]

    expect(labels()).toEqual(['搜索对话或项目', '按最近更新排序', '更多工作区操作', '新增项目'])
    await act(() => search.click())
    expect(search.getAttribute('aria-expanded')).toBe('true')
    expect(header.lastElementChild).toBe(add)
    await act(() => add.click())
    expect(onAddProject).toHaveBeenCalledExactlyOnceWith(add)

    await openWorkspaceMenu(host)
    expect(menuItems().map((item) => [item.textContent, item.getAttribute('aria-disabled')])).toEqual([
      ['展开全部对话', 'true'], ['项目管理', null],
    ])
    const radios = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
    expect(radios.map((item) => [item.textContent, item.getAttribute('aria-checked')])).toEqual([
      ['按项目显示', 'true'], ['按主机分组', 'false'], ['手动排序', 'true'], ['最近更新', 'false'],
    ])
    await act(() => radios[1]!.click())
    expect(localStorage.getItem(layoutKey)).toBe('grouped')

    await openWorkspaceMenu(host)
    expect(document.querySelector('[role="menuitemradio"][aria-checked="true"]')?.textContent).toBe('按主机分组')
    await act(() => menuItems()[1]!.click())
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe('项目管理')
  } finally {
    await act(() => root.unmount())
    host.remove()
    if (originalLayout === null) localStorage.removeItem(layoutKey)
    else localStorage.setItem(layoutKey, originalLayout)
    useTargets.setState(originalTargets, true)
    useProjects.setState(originalProjects, true)
    vi.unstubAllGlobals()
  }
})

it.each(['mixed', 'grouped'] as const)('工作区批量收起和展开当前布局中的项目对话（%s）', async (layout) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalProjects = useProjects.getState()
  const originalTargets = useTargets.getState()
  const originalCodex = useCodex.getState()
  const remote: SshTarget = { id: 'bulk-remote', kind: 'ssh', name: '远端', host: 'example', port: 22, username: 'dev', auth: { kind: 'agent' } }
  const keys = ['qn-sidebar-workspace-layout', 'qn-sidebar-collapsed-targets', 'qn.projects.tree.local', `qn.projects.tree.${remote.id}`] as const
  const storage = keys.map((key) => [key, localStorage.getItem(key)] as const)
  localStorage.setItem(keys[0], layout)
  localStorage.setItem(keys[1], JSON.stringify([remote.id]))
  const makeProject = (id: string, targetId: string): Project => ({ id, targetId, name: id, path: `/${id}`, lastOpenedAt: 0, trusted: true })
  const local = makeProject('本地项目', LOCAL_TARGET.id)
  const hidden = { ...makeProject('隐藏项目', LOCAL_TARGET.id), hidden: true }
  const other = makeProject('远端项目', remote.id)
  const list = (projects: Project[]) => ({ projects, loading: false, error: null })
  useProjects.setState({ byTarget: { local: list([local, hidden]), [remote.id]: list([other]) },
    targetId: LOCAL_TARGET.id, selectedId: local.id, mixedOrder: [], pinned: [],
    treeByTarget: new Map([[LOCAL_TARGET.id, { projectId: local.id, collapsedIds: [hidden.id] }]]),
    load: vi.fn(async () => undefined) })
  useTargets.setState({ targets: [LOCAL_TARGET, remote], sidebarIds: [remote.id], selectedId: LOCAL_TARGET.id, loaded: true,
    states: { [local.targetId]: { id: local.targetId, state: 'ready' } } })
  useCodex.setState({ refreshThreads: vi.fn(async () => undefined), threadLists: { [JSON.stringify([local.targetId, local.path])]: {
    targetId: local.targetId, cwd: local.path, loading: false, error: null,
    threads: [{ id: 'bulk-session', agent: 'claude', title: '项目对话', preview: '', cwd: local.path, updatedAt: 0, activity: 'running' }],
  } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const noop = () => {}
  const branch = (project: Project) => host.querySelector(`button[aria-expanded][data-qn-tip="${project.name}"]`)
  const branchState = (project: Project) => branch(project)?.getAttribute('aria-expanded')
  const blueDot = () => branch(local)?.parentElement?.querySelector('.bg-qn-accent[aria-label="有运行中的对话"]')

  try {
    await act(() => root.render(<TooltipProvider><Sidebar onMobile={noop} onRemoteConnections={noop} onSettings={noop}
      onAdd={noop} onAddProject={noop} onEdit={noop} onSelect={noop} onConnect={noop} onDisconnect={noop} onForgetSecret={noop} /></TooltipProvider>))

    expect(branchState(local)).toBe('true')
    expect(branchState(other)).toBe(layout === 'mixed' ? 'true' : undefined)
    expect(Boolean(blueDot())).toBe(layout === 'mixed')
    await openWorkspaceMenu(host)
    expect(workspaceMenuItem('展开全部对话')).toBeUndefined()
    const collapse = workspaceMenuItem('收起全部对话')!
    expect(collapse.querySelector('.lucide-chevrons-down-up')).toBeTruthy()
    await act(() => collapse.click())
    expect(document.querySelector('[role="menu"]')).toBeNull()
    expect(branchState(local)).toBe('false')
    expect(branchState(other)).toBe(layout === 'mixed' ? 'false' : undefined)
    expect(blueDot()).toBeTruthy()
    if (layout === 'grouped') {
      const dot = blueDot()!
      expect(dot).toBe(branch(local)?.parentElement?.lastElementChild)
      for (const container of [dot.parentElement, host.querySelector('.qn-target-section [aria-label="已就绪"]')?.parentElement]) {
        expect(container?.classList.contains('pr-(--qn-tree-status-inset)')).toBe(true)
      }
    }
    expect(JSON.parse(localStorage.getItem(keys[2])!)).toEqual({ projectId: local.id, collapsedIds: [hidden.id, local.id] })

    await act(() => useProjects.getState().setExpanded(local, true))
    await pickWorkspaceAction(host, '收起全部对话')
    await openWorkspaceMenu(host)
    const expand = workspaceMenuItem('展开全部对话')!
    expect(expand.querySelector('.lucide-chevrons-up-down')).toBeTruthy()
    await act(() => expand.click())
    expect(branchState(local)).toBe('true')
    expect(branchState(other)).toBe(layout === 'mixed' ? 'true' : undefined)
    expect(Boolean(blueDot())).toBe(layout === 'mixed')
    expect(useProjects.getState().selectedId).toBe(local.id)
    expect(JSON.parse(localStorage.getItem(keys[2])!)).toEqual({ projectId: local.id, collapsedIds: [hidden.id] })
    expect(localStorage.getItem(keys[1])).toBe(JSON.stringify([remote.id]))
    if (layout === 'grouped') {
      const heading = host.querySelector<HTMLButtonElement>(`.qn-target-section button[aria-expanded="false"][data-qn-tip^="${remote.name} ·"]`)!
      const arrow = heading.querySelector('.lucide-chevron-right')!
      expect(heading.firstElementChild?.querySelector('svg')).toBeTruthy()
      expect(heading.lastElementChild?.contains(arrow)).toBe(true)
      await act(() => arrow.dispatchEvent(new MouseEvent('click', { bubbles: true })))
      expect(heading.getAttribute('aria-expanded')).toBe('true')
      expect(branchState(other)).toBe('true')
    }
  } finally {
    await act(() => root.unmount())
    host.remove()
    for (const [key, value] of storage) {
      if (value === null) localStorage.removeItem(key)
      else localStorage.setItem(key, value)
    }
    useProjects.setState(originalProjects, true)
    useTargets.setState(originalTargets, true)
    useCodex.setState(originalCodex, true)
    vi.unstubAllGlobals()
  }
})

it('按主机分组时可拖动整组并用键盘排序，主机顺序单独保存', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalProjects = useProjects.getState()
  const originalTargets = useTargets.getState()
  const layoutKey = 'qn-sidebar-workspace-layout'
  const collapsedKey = 'qn-sidebar-collapsed-targets'
  const orderKey = 'qn-sidebar-target-order'
  const storage = [layoutKey, collapsedKey, orderKey].map((key) => [key, localStorage.getItem(key)] as const)
  const remote: SshTarget = { id: 'host-one', kind: 'ssh', name: '主机一', host: 'example', port: 22, username: 'dev', auth: { kind: 'agent' } }
  const other = { ...remote, id: 'host-two', name: '主机二' }
  const added = { ...remote, id: 'host-three', name: '主机三' }
  const collapsed = [LOCAL_TARGET.id, other.id, added.id]
  localStorage.setItem(layoutKey, 'grouped')
  localStorage.setItem(collapsedKey, JSON.stringify(collapsed))
  useTargets.setState({ targets: [LOCAL_TARGET, remote, other], sidebarIds: [remote.id, other.id], sidebarOrder: [], selectedId: 'local', loaded: true })
  useProjects.setState({ byTarget: {}, load: vi.fn(async () => undefined) })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const noop = () => {}
  const rows = () => [...host.querySelectorAll<HTMLElement>('.qn-host-group')]
  const order = () => rows().map((row) => row.dataset.sortRow)
  const pointer = (element: EventTarget, type: string, clientY: number) => act(() => {
    element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 10, clientY }))
  })

  try {
    await act(() => root.render(<TooltipProvider><Sidebar onMobile={noop} onRemoteConnections={noop} onSettings={noop}
      onAdd={noop} onAddProject={noop} onEdit={noop} onSelect={noop} onConnect={noop} onDisconnect={noop} onForgetSecret={noop} /></TooltipProvider>))
    expect(order()).toEqual(['local', remote.id, other.id])
    const source = rows()[1]!
    const header = source.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    const projectTree = source.querySelector('.qn-project-tree')!
    const list = source.closest<HTMLElement>('.qn-scroll')!
    vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 260, 400))
    rows().forEach((row) => vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => {
      const current = rows()
      const index = current.indexOf(row)
      const extra = list.dataset.sortCompact ? 0 : 80
      const shift = parseFloat(row.style.transform.slice('translateY('.length)) || 0
      const top = 100 + index * 40 + (index > current.indexOf(source) ? extra : 0) - list.scrollTop + shift
      return new DOMRect(0, top, 250, 40 + (row === source ? extra : 0))
    }))
    await pointer(header, 'pointerdown', 156)
    await pointer(window, 'pointermove', 196)
    expect(list.dataset.sortCompact).toBe('true')
    expect(source.style.transform).toBe('translateY(40px)')
    expect(rows()[2]?.style.transform).toBe('translateY(-40px)')
    await pointer(window, 'pointercancel', 196)
    expect(order()).toEqual(['local', remote.id, other.id])
    expect(list.dataset.sortCompact).toBeUndefined()

    await pointer(header, 'pointerdown', 156)
    await pointer(window, 'pointermove', 196)
    await pointer(window, 'pointerup', 196)
    const click = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
    await act(() => header.dispatchEvent(click))
    expect(click.defaultPrevented).toBe(true)
    expect(order()).toEqual(['local', other.id, remote.id])
    expect(source.querySelector('.qn-project-tree')).toBe(projectTree)
    expect(header.getAttribute('aria-expanded')).toBe('true')
    expect(localStorage.getItem(collapsedKey)).toBe(JSON.stringify(collapsed))
    expect(localStorage.getItem(orderKey)).toBe(JSON.stringify(order()))

    const localHeader = rows()[0]!.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    await act(() => localHeader.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true })))
    expect(order()).toEqual([other.id, 'local', remote.id])
    await act(() => useTargets.setState({ targets: [LOCAL_TARGET, remote, other, added], sidebarIds: [remote.id, other.id, added.id] }))
    expect(order()).toEqual([other.id, 'local', remote.id, added.id])
    await pickFilter(host, '按项目显示')
    expect(rows()).toHaveLength(0)
    await pickFilter(host, '按主机分组')
    expect(order()).toEqual([other.id, 'local', remote.id, added.id])
  } finally {
    await act(() => root.unmount())
    host.remove()
    for (const [key, value] of storage) {
      if (value === null) localStorage.removeItem(key)
      else localStorage.setItem(key, value)
    }
    useProjects.setState(originalProjects, true)
    useTargets.setState(originalTargets, true)
    vi.unstubAllGlobals()
  }
})

it('侧栏和项目管理共用跨主机顺序，两种布局分别保存', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
  const originalProjects = useProjects.getState()
  const originalTargets = useTargets.getState()
  const keys = ['qn-sidebar-workspace-layout', 'qn-sidebar-collapsed-targets', 'qn.projects.mixedOrder', 'qn.projects.order.local', 'qn.projects.tree.local']
  const storage = keys.map((key) => [key, localStorage.getItem(key)] as const)
  localStorage.setItem(keys[0]!, 'mixed')
  localStorage.setItem(keys[1]!, '[]')
  const remote: SshTarget = { id: 'remote', kind: 'ssh', name: '远端', host: 'example', port: 22, username: 'dev', auth: { kind: 'agent' } }
  const makeProject = (id: string, targetId: string): Project => ({ id, targetId, name: id, path: `/${id}`, lastOpenedAt: 0, trusted: true })
  const local = ['L1', 'L2'].map((id) => makeProject(id, LOCAL_TARGET.id))
  const other = ['R1', 'R2'].map((id) => makeProject(id, remote.id))
  const list = (projects: Project[]) => ({ projects, loading: false, error: null })
  useProjects.setState({ byTarget: { local: list(local), [remote.id]: list(other) }, pinned: [], mixedOrder: [], orderByTarget: new Map(),
    treeByTarget: new Map([[LOCAL_TARGET.id, { projectId: null, collapsedIds: ['L2'] }], [remote.id, { projectId: null, collapsedIds: ['R1', 'R2'] }]]),
    load: vi.fn(async () => undefined) })
  useTargets.setState({ targets: [LOCAL_TARGET, remote], sidebarIds: [remote.id], selectedId: LOCAL_TARGET.id, loaded: true })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const noop = () => {}
  const project = (id: string) => host.querySelector<HTMLElement>(`.qn-project-tree [data-qn-tip="${id}"]`)!.closest('button')!
  const visible = () => [...host.querySelectorAll('.qn-project-tree [data-qn-tip]')]
    .map((element) => element.getAttribute('data-qn-tip')).filter((title) => /^(L|R)[12]$/.test(title ?? ''))
  const projectControls = () => [...project('R1').parentElement!.querySelectorAll(
    '[data-qn-tip^="远端 ·"], button[aria-controls], button[aria-label="在此项目新建对话"], button[aria-label="更多操作"]',
  )].map((element) => element === project('R1') ? 'R1' : element.getAttribute('aria-label') ?? element.textContent)
  const press = (element: Element, key: string) => act(() => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key, altKey: true, bubbles: true, cancelable: true }))
  })

  try {
    await act(() => root.render(<TooltipProvider><Sidebar onMobile={noop} onRemoteConnections={noop} onSettings={noop}
      onAdd={noop} onAddProject={noop} onEdit={noop} onSelect={noop} onConnect={noop} onDisconnect={noop} onForgetSecret={noop} /></TooltipProvider>))
    expect(visible()).toEqual(['L1', 'L2', 'R1', 'R2'])
    expect(projectControls()).toEqual(['R1', '远端', '在此项目新建对话', '更多操作'])

    const scrollList = host.querySelector<HTMLDivElement>('.qn-scroll')!
    const firstRow = project('L1').closest<HTMLElement>('[data-sort-row]')!
    const tree = firstRow.parentElement!
    vi.spyOn(scrollList, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 260, 200))
    visible().forEach((title, i) => {
      const row = project(title!).closest<HTMLElement>('[data-sort-row]')!
      vi.spyOn(row, 'getBoundingClientRect')
        .mockImplementation(() => {
          const conversations = !tree.dataset.sortCompact && project('L1').getAttribute('aria-expanded') === 'true' ? 100 : 0
          const padding = parseFloat(tree.style.paddingTop) || 0
          const shift = parseFloat(row.style.transform.slice('translateY('.length)) || 0
          const top = 110 + i * 40 + padding + (i > 0 ? conversations : 0) - scrollList.scrollTop + shift
          return new DOMRect(0, top, 250, 32 + (i === 0 ? conversations : 0))
        })
    })
    const pointer = (element: EventTarget, type: string, clientY: number) => act(() => {
      element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 10, clientY }))
    })
    const nextFrame = () => act(() => { vi.advanceTimersToNextFrame() })

    const source = project('L2').closest<HTMLElement>('[data-sort-row]')!
    const firstTop = firstRow.getBoundingClientRect().top
    const startTop = source.getBoundingClientRect().top
    await pointer(project('L2'), 'pointerdown', startTop + 15)
    await pointer(window, 'pointermove', startTop + 20)
    expect(tree.dataset.sortCompact).toBe('true')
    expect(firstRow.getBoundingClientRect().top).toBe(firstTop)
    expect(source.getBoundingClientRect().top).toBe(startTop + 5)
    expect(tree.style.minHeight).toBe('')
    expect(firstRow.style.transform).toBe('')
    expect(project('R1').closest<HTMLElement>('[data-sort-row]')!.style.transform).toBe('')
    await pointer(window, 'pointerup', startTop + 20)
    expect(visible()).toEqual(['L1', 'L2', 'R1', 'R2'])
    expect(project('L1').getAttribute('aria-expanded')).toBe('true')
    expect(tree.dataset.sortCompact).toBeUndefined()
    expect(tree.style.paddingTop).toBe('')
    expect(source.getBoundingClientRect().top).toBe(startTop)
    await act(() => useProjects.getState().setExpanded(local[0]!, false))

    await pointer(project('R2'), 'pointerdown', 245)
    await pointer(window, 'pointermove', 290)
    await nextFrame()
    const firstScroll = scrollList.scrollTop
    expect(firstScroll).toBeGreaterThan(0)
    await nextFrame()
    expect(scrollList.scrollTop).toBeGreaterThan(firstScroll)
    await pointer(window, 'pointermove', 200)
    const stopped = scrollList.scrollTop
    await nextFrame()
    expect(scrollList.scrollTop).toBe(stopped)
    await pointer(window, 'pointermove', 110)
    await nextFrame()
    expect(scrollList.scrollTop).toBeLessThan(stopped)
    await pointer(window, 'pointerup', 112)
    expect(visible()).toEqual(['R2', 'L1', 'L2', 'R1'])

    await pickWorkspaceAction(host, '项目管理')
    const dialog = document.querySelector('[role="dialog"]')!
    const layout = (label: string) => [...dialog.querySelectorAll('button')].find((button) => button.textContent === label)!
    expect(layout('按项目显示').getAttribute('aria-pressed')).toBe('true')
    expect(dialog.querySelector('li')?.textContent).toContain('远端')
    await press(dialog.querySelector('[aria-label="拖动排序 L1"]')!, 'ArrowUp')
    expect(visible()).toEqual(['L1', 'R2', 'L2', 'R1'])
    expect(JSON.parse(localStorage.getItem('qn.projects.mixedOrder')!)).toEqual(['L1', 'R2', 'L2', 'R1'])

    await act(() => layout('按主机分组').click())
    await press(dialog.querySelector('[aria-label="拖动排序 L2"]')!, 'ArrowUp')
    expect(visible()).toEqual(['L1', 'R2', 'L2', 'R1'])
    expect(JSON.parse(localStorage.getItem('qn.projects.order.local')!)).toEqual(['L2', 'L1'])

    await act(() => dialog.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click())
    await pickFilter(host, '按主机分组')
    expect(visible()).toEqual(['L2', 'L1', 'R1', 'R2'])
    expect(projectControls()).toEqual(['R1', '在此项目新建对话', '更多操作'])
    await pickFilter(host, '按项目显示')
    expect(visible()).toEqual(['L1', 'R2', 'L2', 'R1'])
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.useRealTimers()
    for (const [key, value] of storage) {
      if (value === null) localStorage.removeItem(key)
      else localStorage.setItem(key, value)
    }
    useProjects.setState(originalProjects, true)
    useTargets.setState(originalTargets, true)
    vi.unstubAllGlobals()
  }
})

it('工作区时钟按提示点切换排序操作，后台更新期间项目保持原位', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const originalProjects = useProjects.getState()
  const originalTargets = useTargets.getState()
  const originalCodex = useCodex.getState()
  const originalPrefs = useThreadPrefs.getState()
  const originalRecency = useUi.getState().recentProjectRecency
  const storage = Object.fromEntries(['qn-thread-prefs', 'qn.projects.mixedOrder', 'qn-sidebar-project-sort'].map((key) => [key, localStorage.getItem(key)]))
  localStorage.removeItem('qn-sidebar-project-sort')
  const [first, second, third] = ['活动项目', '普通项目一', '普通项目二'].map((name, index): Project => ({
    id: `sort-test-${index}`, targetId: 'local', name, path: `/sort/${index}`, lastOpenedAt: index * 20, trusted: true,
  })) as [Project, Project, Project]
  const cwd = first.path
  const threads: ThreadSummary[] = ['空闲一', '运行一', '运行二', '空闲二'].map((title, index) => ({
    id: String(index), agent: 'codex', title, preview: '', cwd, updatedAt: 10 - index,
    activity: index === 1 || index === 2 ? 'running' : 'idle',
  }))
  useTargets.setState({ targets: [LOCAL_TARGET], states: { local: { id: 'local', state: 'ready' } }, loaded: true, selectedId: 'local' })
  useProjects.setState({ byTarget: { local: { projects: [first, second, third], loading: false, error: null } },
    orderByTarget: new Map(), mixedOrder: [], treeByTarget: new Map(), pinned: [], load: vi.fn(async () => undefined) })
  useThreadPrefs.setState({ byTarget: {} })
  useUi.setState({ recentProjectRecency: null })
  useCodex.setState({ sessions: {}, threadLists: { [JSON.stringify(['local', cwd])]: { targetId: 'local', cwd, threads, loading: false, error: null } },
    refreshThreads: vi.fn(async () => undefined) })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const noop = () => {}

  try {
    await act(() => root.render(<TooltipProvider delayDuration={tooltipDelay}><Sidebar onMobile={noop} onRemoteConnections={noop} onSettings={noop}
      onAdd={noop} onAddProject={noop} onEdit={noop} onSelect={noop} onConnect={noop} onDisconnect={noop} onForgetSecret={noop} /></TooltipProvider>))
    const recent = host.querySelector<HTMLButtonElement>('button[aria-label="按最近更新排序"]')!
    const action = () => recent.getAttribute('aria-label')
    const tip = () => document.querySelector('[role="tooltip"]')?.textContent
    const pendingDot = () => recent.querySelector('span[aria-hidden="true"]')
    const project = (name: string) => host.querySelector(`[data-qn-tip="${name}"]`)!.closest('button')!
    const projectOrder = () => [...host.querySelectorAll('.qn-project-tree > [data-sort-row]')].map((row) => row.getAttribute('data-sort-row'))
    const updateActivity = (updatedAt: number) => act(() => useCodex.setState({ threadLists: {
      [JSON.stringify(['local', cwd])]: { targetId: 'local', cwd, loading: false, error: null,
        threads: threads.map((thread, index) => index === 0 ? { ...thread, updatedAt } : thread) },
    } }))
    expect(recent.dataset.active).toBe('false')
    expect(projectOrder()).toEqual([first.id, second.id, third.id])
    await act(() => {
      recent.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }))
      vi.advanceTimersByTime(tooltipDelay)
    })
    expect(tip()).toBe('按最近更新排序')
    await act(() => recent.click())
    expect(recent.dataset.active).toBe('true')
    expect(localStorage.getItem('qn-sidebar-project-sort')).toBe('recent')
    expect(projectOrder()).toEqual([third.id, second.id, first.id])
    expect(project(third.name).hasAttribute('aria-keyshortcuts')).toBe(true)
    expect(recent.parentElement?.parentElement?.childElementCount).toBe(1)
    await act(() => recent.focus())
    expect(tip()).toBe('切回手动排序')

    await updateActivity(15)
    expect(pendingDot()).toBeNull()
    expect(action()).toBe('切回手动排序')
    await updateActivity(100)
    expect(projectOrder()).toEqual([third.id, second.id, first.id])
    expect(pendingDot()).not.toBeNull()
    expect(action()).toBe('按最新活动重新排序')
    expect(tip()).toBe('按最新活动重新排序')
    await act(() => recent.click())
    expect(projectOrder()).toEqual([first.id, third.id, second.id])
    expect(pendingDot()).toBeNull()
    expect(recent.dataset.active).toBe('true')
    expect(action()).toBe('切回手动排序')
    expect(document.activeElement).toBe(recent)

    await act(() => useCodex.setState((state) => ({ threadLists: {
      ...state.threadLists,
      [JSON.stringify(['local', second.path])]: { targetId: 'local', cwd: second.path, loading: false, error: null,
        threads: [{ ...threads[0]!, id: 'second-project-thread', cwd: second.path, updatedAt: 120 }] },
    } })))
    expect(pendingDot()).not.toBeNull()
    await pickFilter(host, '手动排序')
    expect(pendingDot()).toBeNull()
    expect(recent.dataset.active).toBe('false')
    expect(projectOrder()).toEqual([first.id, second.id, third.id])
    expect(project(third.name).hasAttribute('aria-keyshortcuts')).toBe(true)
    await act(() => { project(third.name).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true })) })
    expect(useProjects.getState().mixedOrder).toEqual([first.id, third.id, second.id])
    expect(useProjects.getState().byTarget.local?.projects.map(({ id }) => id)).toEqual([first.id, second.id, third.id])
    await pickFilter(host, '最近更新')
    expect(recent.dataset.active).toBe('true')
    expect(projectOrder()).toEqual([second.id, first.id, third.id])
    expect(pendingDot()).toBeNull()
    await act(() => recent.click())
    expect(recent.dataset.active).toBe('false')
    expect(localStorage.getItem('qn-sidebar-project-sort')).toBe('manual')
    expect(projectOrder()).toEqual([first.id, third.id, second.id])

    const rows = () => [...host.querySelectorAll<HTMLButtonElement>(`[data-sort-row="${first.id}"] button[aria-busy]`)]
    const titles = () => rows().map((row) => row.textContent)
    expect(titles()).toEqual(['空闲一', '运行一', '运行二', '空闲二'])
    const zones = rows().map((row) => row.closest<HTMLElement>('[data-sort-row]')!)
    const source = zones[2]!
    const list = source.parentElement!
    vi.spyOn(source.closest('.qn-scroll')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 250, 400))
    zones.forEach((zone, i) => vi.spyOn(zone, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100 + 34 * i, 250, 32)))
    const pointer = (element: EventTarget, type: string, clientY: number) => act(() => {
      element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 10, clientY }))
    })
    await pointer(source.querySelector('[aria-label="归档"]')!, 'pointerdown', 184)
    await pointer(window, 'pointermove', 143)
    expect(list.dataset.sorting).toBeUndefined()
    await pointer(window, 'pointerup', 143)

    await pointer(rows()[2]!, 'pointerdown', 184)
    await pointer(window, 'pointermove', 143)
    expect(source.style.transform).toBe('translateY(-41px)')
    expect(zones[1]!.style.transform).toBe('translateY(34px)')
    await pointer(window, 'pointercancel', 143)
    expect(source.style.transform).toBe('')
    expect(titles()).toEqual(['空闲一', '运行一', '运行二', '空闲二'])
    await pointer(rows()[2]!, 'pointerdown', 184)
    await pointer(window, 'pointermove', 143)
    await pointer(window, 'pointerup', 143)
    const click = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
    await act(() => rows()[1]!.dispatchEvent(click))
    expect(click.defaultPrevented).toBe(true)
    expect(titles()).toEqual(['空闲一', '运行二', '运行一', '空闲二'])
    expect(parseThreadPrefs(localStorage.getItem('qn-thread-prefs')).local?.orderByProject?.[first.id])
      .toEqual(['codex:0', 'codex:2', 'codex:1', 'codex:3'])
    await act(() => rows()[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true })))
    expect(titles()).toEqual(['运行二', '空闲一', '运行一', '空闲二'])

    // 指针越过首行、落在项目标题上时，仍按预览排到第一；拖出侧栏则取消。
    const drag = async (index: number, from: number, to: number) => {
      const zone = rows()[index]!.closest<HTMLElement>('[data-sort-row]')!
      rows().forEach((row, i) => vi.spyOn(row.closest<HTMLElement>('[data-sort-row]')!, 'getBoundingClientRect')
        .mockReturnValue(new DOMRect(0, 100 + 34 * i, 250, 32)))
      await pointer(rows()[index]!, 'pointerdown', from)
      await pointer(window, 'pointermove', to)
      expect(zone.style.transform).toBe(`translateY(${to - from}px)`)
      await pointer(window, 'pointerup', to)
    }
    await drag(1, 150, 80)
    expect(titles()).toEqual(['空闲一', '运行二', '运行一', '空闲二'])
    await drag(1, 150, -20)
    expect(titles()).toEqual(['空闲一', '运行二', '运行一', '空闲二'])
    await drag(0, 116, 260)
    expect(titles()).toEqual(['运行二', '运行一', '空闲二', '空闲一'])
    // 普通对话拖到置顶对话上方时，停在普通分组的第一位。
    await act(() => useThreadPrefs.getState().setPinned('local', 'codex:2', true))
    await drag(3, 218, 110)
    expect(titles()).toEqual(['运行二', '空闲一', '运行一', '空闲二'])
    await act(() => useThreadPrefs.getState().setPinned('local', 'codex:2', false))

    // 最近更新排序下移动项目：沿用当前显示顺序写成手动顺序，并切回手动排序。
    await act(() => recent.click())
    expect(projectOrder()).toEqual([second.id, first.id, third.id])
    await act(() => { project(first.name).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true })) })
    expect(recent.dataset.active).toBe('false')
    expect(localStorage.getItem('qn-sidebar-project-sort')).toBe('manual')
    expect(useProjects.getState().mixedOrder).toEqual([first.id, second.id, third.id])
    expect(projectOrder()).toEqual([first.id, second.id, third.id])
  } finally {
    await act(() => root.unmount())
    host.remove()
    for (const [key, value] of Object.entries(storage)) {
      if (value === null) localStorage.removeItem(key)
      else localStorage.setItem(key, value)
    }
    useThreadPrefs.setState(originalPrefs, true)
    useProjects.setState(originalProjects, true)
    useTargets.setState(originalTargets, true)
    useCodex.setState(originalCodex, true)
    useUi.setState({ recentProjectRecency: originalRecency })
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it.each(['grouped', 'mixed'] as const)('工作区搜索打开结果并定位到项目或较旧的对话（%s）', async (layout) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalProjects = useProjects.getState()
  const originalTargets = useTargets.getState()
  const originalCodex = useCodex.getState()
  const originalUi = useUi.getState()
  const originalSettings = useSettings.getState().settings
  const collapsedKey = 'qn-sidebar-collapsed-targets'
  const layoutKey = 'qn-sidebar-workspace-layout'
  const originalCollapsed = localStorage.getItem(collapsedKey)
  const originalLayout = localStorage.getItem(layoutKey)
  const remote: SshTarget = { id: 'search-remote', kind: 'ssh', name: '远端', host: 'example', port: 22, username: 'dev', auth: { kind: 'agent' } }
  const project: Project = { id: 'alpha', targetId: remote.id, name: 'Alpha', path: '/D:/Work/Alpha', lastOpenedAt: 0, trusted: true }
  // Claude 只在终端运行；这里用 pi 验证对话内打开，显式设为对话模式。
  useSettings.setState({ settings: { ...originalSettings, agents: { ...originalSettings.agents,
    [remote.id]: { pi: { enabled: true, conversationMode: 'chat' } } } } })
  const projectTreeKey = `qn.projects.tree.${remote.id}`
  const originalProjectTree = localStorage.getItem(projectTreeKey)
  const hidden = { ...project, id: 'hidden', name: '隐藏项目', path: '/hidden', hidden: true }
  const older: ThreadSummary = { id: 'old', agent: 'pi', title: '历史对话 Beta', preview: 'Alpha summary', cwd: 'd:\\work\\alpha', updatedAt: 1 }
  const hiddenThread = { ...older, id: 'hidden-thread', title: '隐藏对话', cwd: hidden.path }
  const recent = Array.from({ length: 25 }, (_, index) => ({ ...older, id: `new-${index}`, title: `近期对话 ${index}`, preview: '', updatedAt: 2 + index }))
  const open = vi.fn<typeof originalCodex.openThread>(async (threadId, agent = older.agent) => {
    useCodex.setState({ openingThread: { targetId: remote.id, threadId, agent } })
  })
  const select = vi.fn(async (picked: Project) => {
    useProjects.setState({ targetId: picked.targetId, selectedId: picked.id })
    useProjects.getState().setExpanded(picked, true)
    useCodex.setState({ currentTargetId: picked.targetId, currentCwd: picked.path, currentThreadId: null })
  })
  const load = vi.fn(async () => undefined)
  const targetListKey = JSON.stringify([remote.id, null])
  const projectListKey = JSON.stringify([remote.id, project.path])
  let finishLoading!: () => void
  const waiting = new Promise<void>((resolve) => { finishLoading = resolve })
  const refreshThreads = vi.fn<typeof originalCodex.refreshThreads>(async (scope) => {
    if (scope?.targetId !== remote.id || scope.cwd !== null) return
    await waiting
    useCodex.setState({ threadLists: { [targetListKey]: { targetId: remote.id, cwd: null,
      threads: [older, hiddenThread, ...recent], loading: false, error: null } } })
  })
  localStorage.setItem(collapsedKey, JSON.stringify([remote.id]))
  localStorage.setItem(layoutKey, layout)
  useUi.setState({ sidebarCollapsed: false, threadListReveal: null })
  useTargets.setState({ targets: [LOCAL_TARGET, remote], sidebarIds: [remote.id], selectedId: LOCAL_TARGET.id, loaded: true,
    states: { [remote.id]: { id: remote.id, state: 'ready' } } })
  useProjects.setState({ byTarget: {
    [LOCAL_TARGET.id]: { projects: [], loading: false, error: null },
    [remote.id]: { projects: [project, hidden], loading: false, error: null },
  }, treeByTarget: new Map([[remote.id, { projectId: null, collapsedIds: [project.id] }]]), select, load })
  useCodex.setState({ currentTargetId: LOCAL_TARGET.id, currentCwd: null, currentThreadId: null, openingThread: null,
    threadLists: {}, refreshThreads, openThread: open })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const noop = () => {}
  const onSelect = vi.fn((id: string) => useTargets.setState({ selectedId: id }))
  const scrolled: HTMLElement[] = []
  const scrollOptions: ScrollIntoViewOptions[] = []
  const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value(this: HTMLElement, options: ScrollIntoViewOptions) {
      scrolled.push(this)
      scrollOptions.push(options)
    },
  })

  try {
    await act(() => root.render(<TooltipProvider><Sidebar onMobile={noop} onRemoteConnections={noop} onSettings={noop}
      onAdd={noop} onAddProject={noop} onEdit={noop} onSelect={onSelect} onConnect={noop} onDisconnect={noop} onForgetSecret={noop} /></TooltipProvider>))
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="搜索对话或项目"]')!
    const groupState = () => host.querySelector('[aria-label="远端"] button[aria-expanded]')?.getAttribute('aria-expanded')
    if (layout === 'grouped') {
      expect(groupState()).toBe('false')
    } else {
      expect(refreshThreads).toHaveBeenCalledExactlyOnceWith({ targetId: remote.id, cwd: project.path }, { navigation: true, quiet: true })
      refreshThreads.mockClear()
    }
    await act(() => button.click())
    const input = host.querySelector<HTMLInputElement>('input[aria-label="搜索项目"]')!
    expect(document.activeElement).toBe(input)
    const scope = host.querySelector('[aria-label="搜索范围"]')!
    const [projectsScope, sessionsScope] = [...scope.querySelectorAll('button')]
    expect(projectsScope?.getAttribute('aria-pressed')).toBe('true')
    const query = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new InputEvent('input', { bubbles: true }))
    })
    const results = () => Array.from(host.querySelectorAll('button[data-search-result]'), (row) => row.textContent)
    await query('Alpha')
    expect(results()).toEqual(['Alpha/D:/Work/Alpha · 远端'])
    await query(' BETA ')
    expect(results()).toEqual([])
    expect(refreshThreads).not.toHaveBeenCalled()
    await act(() => sessionsScope!.click())
    expect(sessionsScope?.textContent).toBe('对话')
    expect(sessionsScope?.getAttribute('aria-pressed')).toBe('true')
    expect(input.getAttribute('aria-label')).toBe('搜索对话标题')
    expect(input.value).toBe(' BETA ')
    expect(host.textContent).toContain('正在搜索…')
    expect(refreshThreads).toHaveBeenCalledExactlyOnceWith({ targetId: remote.id, cwd: null })
    await act(async () => { finishLoading() })
    expect(results()).toEqual([`${older.title}Alpha · 远端`])
    expect(host.querySelector('[data-search-result]')?.lastElementChild?.getAttribute('data-qn-tip')).toBe('Pi')
    // 会话只匹配显示标题，ID、摘要和所属项目名不参与匹配。
    await query(older.id)
    expect(results()).toEqual([])
    await query('Alpha')
    expect(results()).toEqual([])
    await act(() => projectsScope!.click())
    expect(results()).toEqual(['Alpha/D:/Work/Alpha · 远端'])
    await act(() => sessionsScope!.click())
    expect(results()).toEqual([])
    expect(refreshThreads).toHaveBeenCalledOnce()
    await query('隐藏')
    expect(results()).toEqual([])
    expect(host.textContent).toContain('没有匹配结果')
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="清空搜索"]')!.click())
    expect(document.activeElement).toBe(input)
    if (layout === 'grouped') expect(groupState()).toBe('false')

    await query('历史对话')
    await act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(remote.id)
    expect(select).toHaveBeenCalledExactlyOnceWith(project)
    expect(open).toHaveBeenCalledExactlyOnceWith(older.id, older.agent)
    expect(button.getAttribute('aria-expanded')).toBe('false')
    if (layout === 'grouped') expect(groupState()).toBe('true')
    expect(scrolled).toEqual([])
    expect(useUi.getState().threadListReveal?.threadKey).toBe('pi:old')

    await act(() => useCodex.setState({ currentAgent: older.agent, currentThreadId: older.id, openingThread: null }))
    expect(scrolled).toEqual([])
    await act(() => useCodex.setState(({ threadLists }) => ({ threadLists: { ...threadLists, [projectListKey]: {
      targetId: remote.id, cwd: project.path, threads: [...recent, older], loading: false, error: null,
    } } })))
    const threadRow = host.querySelector('button[aria-current="true"]')
    expect(threadRow?.textContent).toBe(older.title)
    expect(document.activeElement).toBe(threadRow)
    expect(scrolled).toEqual([threadRow])
    expect(useUi.getState().threadListReveal).toBeNull()

    await act(() => button.click())
    const projectQuery = host.querySelector<HTMLInputElement>('input[aria-label="搜索项目"]')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(projectQuery, 'Alpha')
      projectQuery.dispatchEvent(new InputEvent('input', { bubbles: true }))
    })
    await act(() => host.querySelector<HTMLButtonElement>('button[data-search-result]')!.click())
    const projectRow = host.querySelector<HTMLButtonElement>('button[data-qn-tip="Alpha"]')!
    expect(document.activeElement).toBe(projectRow)
    expect(projectRow.hasAttribute('data-project-revealed')).toBe(true)
    expect(scrolled).toEqual([threadRow, projectRow])
    expect(scrollOptions.at(-1)?.block).toBe('center')
    expect(projectRow.getAttribute('aria-current')).toBe('location')
    expect(open).toHaveBeenCalledOnce()
    expect(useCodex.getState().currentThreadId).toBe(older.id)

    // 搜索框为空时仍展示项目树，点击项目也应退出搜索并定位。
    await act(() => button.click())
    expect(projectRow.hasAttribute('data-project-revealed')).toBe(false)
    expect(host.querySelector<HTMLInputElement>('input[aria-label="搜索项目"]')?.value).toBe('')
    expect(host.querySelector('button[data-search-result]')).toBeNull()
    await act(() => projectRow.click())
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(projectRow.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(projectRow)
    expect(scrolled).toEqual([threadRow, projectRow, projectRow])
    expect(select).toHaveBeenCalledOnce()
    expect(useCodex.getState().currentThreadId).toBe(older.id)

    // 定位后项目顺序仍可能更新，焦点所在的项目也要跟着滚动。
    const other = { ...project, id: 'other-search-project', name: 'Other', path: '/other' }
    await act(() => useProjects.setState(({ byTarget }) => ({
      byTarget: { ...byTarget, [remote.id]: { ...byTarget[remote.id]!, projects: [other, project, hidden] } },
      mixedOrder: [other.id, project.id],
    })))
    expect(scrolled).toEqual([threadRow, projectRow, projectRow, projectRow])
    expect(scrollOptions.at(-1)?.block).toBe('center')

    const nextThread = host.querySelector<HTMLButtonElement>('[data-sort-row="pi:new-0"] button')!
    await act(() => {
      nextThread.focus()
      nextThread.click()
    })
    expect(open).toHaveBeenLastCalledWith(recent[0]!.id, older.agent)
    expect(projectRow.hasAttribute('data-project-revealed')).toBe(false)
    expect(projectRow.parentElement?.classList.contains('bg-qn-nav-selected')).toBe(false)

    await act(() => useCodex.setState({ currentThreadId: recent[0]!.id, openingThread: null }))
    expect(nextThread.getAttribute('aria-current')).toBe('true')
    expect(nextThread.closest('[data-sort-row]')?.querySelector('.bg-qn-nav-selected')).toBeTruthy()
    expect(projectRow.parentElement?.classList.contains('bg-qn-nav-selected')).toBe(false)

    // 同名项目跨主机时定位点击的那行，而不是保留在当前项目上。
    const localAlpha = { ...project, id: 'alpha-local', targetId: LOCAL_TARGET.id, path: '/local/Alpha' }
    await act(() => useProjects.setState(({ byTarget }) => ({
      byTarget: { ...byTarget, [LOCAL_TARGET.id]: { ...byTarget[LOCAL_TARGET.id]!, projects: [localAlpha] } },
    })))
    await act(() => button.click())
    const nextQuery = host.querySelector<HTMLInputElement>('input[aria-label="搜索项目"]')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nextQuery, 'Alpha')
      nextQuery.dispatchEvent(new InputEvent('input', { bubbles: true }))
    })
    const localResult = [...host.querySelectorAll<HTMLButtonElement>('button[data-search-result]')]
      .find((row) => row.textContent?.includes(localAlpha.path))!
    expect(results()).toHaveLength(2)
    await act(() => localResult.click())
    const localRow = host.querySelector<HTMLButtonElement>('[data-sort-row="alpha-local"] button[aria-current="location"]')!
    expect(localRow).not.toBeNull()
    expect(projectRow.hasAttribute('aria-current')).toBe(false)
    expect(document.activeElement).toBe(localRow)
    expect(scrolled.at(-1)).toBe(localRow)
    expect(scrollOptions.at(-1)?.block).toBe('center')
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(select).toHaveBeenLastCalledWith(localAlpha)
    expect(useCodex.getState().currentCwd).toBe(localAlpha.path)
  } finally {
    await act(() => root.unmount())
    host.remove()
    if (originalCollapsed === null) localStorage.removeItem(collapsedKey)
    else localStorage.setItem(collapsedKey, originalCollapsed)
    if (originalLayout === null) localStorage.removeItem(layoutKey)
    else localStorage.setItem(layoutKey, originalLayout)
    if (originalProjectTree === null) localStorage.removeItem(projectTreeKey)
    else localStorage.setItem(projectTreeKey, originalProjectTree)
    if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScroll)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    useUi.setState(originalUi, true)
    useSettings.setState({ settings: originalSettings })
    useProjects.setState(originalProjects, true)
    useTargets.setState(originalTargets, true)
    useCodex.setState(originalCodex, true)
    vi.unstubAllGlobals()
  }
})

it('点击项目图标、名称或行尾箭头切换列表时保留当前会话，主机操作收在子菜单', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalProjects = useProjects.getState()
  const originalTargets = useTargets.getState()
  const originalCodex = useCodex.getState()
  const target: SshTarget = {
    id: 'project-menu-test', kind: 'ssh', name: '远端', host: 'example', port: 22, username: 'user', auth: { kind: 'agent' },
  }
  const project: Project = { id: 'qingcode', targetId: target.id, name: 'QingCode', path: '/qingcode', lastOpenedAt: 0, trusted: true }
  const other: Project = { ...project, id: 'other', name: '其他项目', path: '/other' }
  const select = vi.fn(async () => undefined)
  useProjects.setState({
    byTarget: { [target.id]: { projects: [project, other], loading: false, error: null } },
    treeByTarget: new Map([[target.id, { projectId: project.id, collapsedIds: [] }]]),
    targetId: target.id, selectedId: project.id, load: vi.fn(async () => undefined), select,
  })
  useTargets.setState({ selectedId: target.id })
  useCodex.setState({
    currentTargetId: target.id, currentCwd: project.path, currentThreadId: 'current',
    threadLists: { [JSON.stringify([target.id, project.path])]: {
      targetId: target.id, cwd: project.path, threads: [], loading: false, error: null,
    } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const list = (name: string) => host.querySelector(`[aria-label="${name}对话列表"]`)
  const onSelectTarget = vi.fn()
  const onConnect = vi.fn()
  const actions = { onAdd: vi.fn(), onEdit: vi.fn(), onSelect: vi.fn(), onConnect, onDisconnect: vi.fn(), onForgetSecret: vi.fn() }

  try {
    await act(() => root.render(<TooltipProvider><ProjectTree target={target} onSelectTarget={onSelectTarget} hostActions={actions} /></TooltipProvider>))
    const header = host.querySelector<HTMLElement>('[data-qn-tip="QingCode"]')!.closest('button')!
    const trigger = header.parentElement!.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!
    const menuItems = () => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    const clickItem = async (label: string) => {
      const action = menuItems().find((entry) => entry.textContent?.trim() === label)
      expect(action).toBeTruthy()
      await act(() => action!.click())
    }

    expect(list(project.name)).toBeTruthy()
    const icon = header.querySelector('svg text')!
    expect(icon.textContent).toBe('QC')
    expect(header.parentElement?.querySelectorAll('button[aria-controls][aria-expanded]')).toHaveLength(1)
    expect(header.firstElementChild?.contains(icon)).toBe(true)
    expect(header.lastElementChild?.querySelector('.lucide-chevron-down')).toBeTruthy()
    await act(() => header.click())
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(header.querySelector('.lucide-chevron-right')).toBeTruthy()
    expect(list(project.name)).toBeNull()
    expect(list(other.name)).toBeTruthy()
    expect(useCodex.getState().currentThreadId).toBe('current')

    await act(() => header.click())
    expect(header.getAttribute('aria-expanded')).toBe('true')
    expect(list(project.name)).toBeTruthy()
    expect(select).not.toHaveBeenCalled()
    await act(() => icon.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(list(project.name)).toBeNull()
    expect(useCodex.getState().currentThreadId).toBe('current')
    const projectName = [...header.children].find((element) => element.textContent === project.name)!
    await act(() => projectName.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(list(project.name)).toBeTruthy()
    const arrow = header.querySelector('.lucide-chevron-down')!
    await act(() => arrow.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(list(project.name)).toBeNull()
    expect(useCodex.getState().currentThreadId).toBe('current')
    expect(select).not.toHaveBeenCalled()

    await act(() => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    expect(menuItems().map((item) => item.textContent)).toEqual([
      '置顶P', '重命名E', '复制路径C', '复制 Git 地址', '其他主机上的同一仓库', '批量管理', '独立工作区', '目录与项目组', '主机 · 远端', '隐藏项目', '移除项目',
    ])
    await clickItem('目录与项目组')
    expect(menuItems().map((item) => item.textContent)).toEqual(expect.arrayContaining(['附加目录…', '创建项目组…']))
    await clickItem('主机 · 远端')
    // 子菜单里按 P 不触发上一级的置顶快捷键。
    await act(() => menuItems().find((item) => item.textContent === '连接')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true, cancelable: true })))
    expect(useProjects.getState().pinned).not.toContain(project.id)
    await clickItem('连接')
    expect(onConnect).toHaveBeenCalledWith(target.id)
    const otherHeader = host.querySelector<HTMLElement>('[data-qn-tip="其他项目"]')!.closest('button')!
    await act(() => otherHeader.click())
    expect(onSelectTarget).toHaveBeenCalledWith(target.id)
    expect(select).toHaveBeenCalledWith(other)
    expect(list(other.name)).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    localStorage.removeItem(`qn.projects.tree.${target.id}`)
    useProjects.setState(originalProjects, true)
    useTargets.setState(originalTargets, true)
    useCodex.setState(originalCodex, true)
    vi.unstubAllGlobals()
  }
})

it('上下文停在独立工作区时，点击选中项目里的会话先切回本项目再打开', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalProjects = useProjects.getState()
  const originalTargets = useTargets.getState()
  const originalCodex = useCodex.getState()
  const originalSettings = useSettings.getState().settings
  const target: SshTarget = {
    id: 'worker-context-test', kind: 'ssh', name: '远端', host: 'example', port: 22, username: 'user', auth: { kind: 'agent' },
  }
  const project: Project = { id: 'qingcode', targetId: target.id, name: 'QingCode', path: '/qingcode', lastOpenedAt: 0, trusted: true }
  const origin: ThreadSummary = { id: 'origin', agent: 'codex', title: '项目内的对话', preview: '', cwd: project.path, updatedAt: 1 }
  useSettings.setState({ settings: { ...originalSettings, agents: { ...originalSettings.agents,
    [target.id]: { codex: { enabled: true, conversationMode: 'chat' } } } } })
  const calls: string[] = []
  const select = vi.fn(async (picked: Project) => {
    calls.push('select')
    useCodex.setState({ currentTargetId: picked.targetId, currentCwd: picked.path, currentThreadId: null })
  })
  const open = vi.fn<typeof originalCodex.openThread>(async () => { calls.push('open') })
  useProjects.setState({
    byTarget: { [target.id]: { projects: [project], loading: false, error: null } },
    treeByTarget: new Map([[target.id, { projectId: project.id, collapsedIds: [] }]]),
    targetId: target.id, selectedId: project.id, load: vi.fn(async () => undefined), select,
  })
  useTargets.setState({ selectedId: target.id })
  // 打开过独立工作区里的会话：项目仍是选中状态，但会话上下文停在该工作区。
  useCodex.setState({
    currentTargetId: target.id, currentCwd: '/qingcode/.worktrees/task-1', currentThreadId: 'worker', openingThread: null,
    openThread: open, refreshThreads: vi.fn(async () => undefined),
    threadLists: { [JSON.stringify([target.id, project.path])]: {
      targetId: target.id, cwd: project.path, threads: [origin], loading: false, error: null,
    } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(<TooltipProvider><ProjectTree target={target} onSelectTarget={vi.fn()} /></TooltipProvider>))
    const row = [...host.querySelectorAll<HTMLButtonElement>('[data-sort-row] button')].find((button) => button.textContent?.includes(origin.title))!
    expect(row).toBeTruthy()
    await act(() => row.click())
    expect(select).toHaveBeenCalledExactlyOnceWith(project)
    expect(open).toHaveBeenCalledExactlyOnceWith(origin.id, origin.agent)
    expect(calls).toEqual(['select', 'open'])
    expect(useCodex.getState().currentCwd).toBe(project.path)
  } finally {
    await act(() => root.unmount())
    host.remove()
    localStorage.removeItem(`qn.projects.tree.${target.id}`)
    useProjects.setState(originalProjects, true)
    useTargets.setState(originalTargets, true)
    useCodex.setState(originalCodex, true)
    useSettings.setState({ settings: originalSettings })
    vi.unstubAllGlobals()
  }
})

it('项目默认展开并预览 10 条，增减条数时保留当前对话，显示更多只临时生效', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalProjects = useProjects.getState()
  const originalTargets = useTargets.getState()
  const originalCodex = useCodex.getState()
  const originalTerminals = useAgentTerminals.getState()
  const originalSettings = useSettings.getState().settings
  const originalPrefs = useThreadPrefs.getState()
  const targetId = LOCAL_TARGET.id
  const project: Project = { id: 'preview', targetId, name: '预览项目', path: '/preview', lastOpenedAt: 0, trusted: true }
  const cwd = project.path
  const threads: ThreadSummary[] = Array.from({ length: 22 }, (_, index) => ({
    id: String(index), title: `对话 ${index}`, preview: '', agent: 'codex', cwd, updatedAt: 21 - index,
    activity: index >= 20 ? 'running' : 'idle',
  }))
  useProjects.setState({
    byTarget: { [targetId]: { projects: [project], loading: false, error: null } },
    treeByTarget: new Map(), targetId, selectedId: project.id, load: vi.fn(async () => undefined),
  })
  useTargets.setState({ selectedId: targetId, states: { [targetId]: { id: targetId, state: 'ready' } } })
  useThreadPrefs.setState({ byTarget: { [targetId]: { ...emptyThreadPrefs(), hidden: { 'codex:21': true } } } })
  useCodex.setState({
    currentTargetId: targetId, currentCwd: cwd, currentAgent: 'codex', currentThreadId: '20',
    threadLists: { [JSON.stringify([targetId, cwd])]: { targetId, cwd, threads, loading: false, error: null } },
    refreshThreads: vi.fn(async () => undefined),
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const rows = () => host.querySelectorAll('[role="group"][aria-label="预览项目对话列表"] button[aria-busy]')
  const more = () => host.querySelector<HTMLButtonElement>('[role="group"][aria-label="预览项目对话列表"] button[aria-expanded]')!
  const disclosure = () => host.querySelector<HTMLButtonElement>('button[aria-controls][aria-expanded]')!
  const sessionDot = () => disclosure().parentElement?.querySelector('[role="img"][aria-label="有运行中的对话"]')
  const setCount = (sessionPreviewCount: number) => useSettings.setState({
    settings: { ...originalSettings, general: { ...originalSettings.general, sessionPreviewCount } },
  })
  const renderTree = () => root.render(<TooltipProvider><ProjectTree target={LOCAL_TARGET} onSelectTarget={vi.fn()} /></TooltipProvider>)

  try {
    await act(renderTree)
    expect(disclosure().getAttribute('aria-expanded')).toBe('true')
    expect(rows()).toHaveLength(10)
    expect(rows()[9]?.textContent).toBe('对话 20')
    expect(more().textContent).toBe('显示更多（11 条）')

    // 即使预览范围外还有 8 个终端，会话和当前项合计也只能显示 5 条。
    const links = Object.fromEntries(threads.slice(5, 13).map(({ id }) => [`codex:${id}`, { termId: `term-${id}`, cwd }]))
    await act(() => {
      setCount(5)
      useAgentTerminals.setState({ links: { [targetId]: links } })
    })
    expect(rows()).toHaveLength(5)
    expect(rows()[4]?.getAttribute('aria-current')).toBe('true')
    expect(more().textContent).toBe('显示更多（16 条）')
    await act(() => more().click())
    expect(rows()).toHaveLength(15)
    expect(more().textContent).toBe('显示更多（6 条）')
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="收起 · 预览项目"]')!.click())
    expect(rows()).toHaveLength(5)
    await act(() => useAgentTerminals.setState(originalTerminals, true))

    await act(() => setCount(20))
    expect(rows()).toHaveLength(20)
    expect(more().textContent).toBe('显示更多（1 条）')
    await act(() => setCount(1))
    expect(rows()).toHaveLength(1)
    expect(rows()[0]?.getAttribute('aria-current')).toBe('true')
    await act(() => more().click())
    expect(rows()).toHaveLength(11)
    expect(rows()[10]?.getAttribute('aria-current')).toBe('true')
    expect(more().textContent).toBe('显示更多（10 条）')
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="收起 · 预览项目"]')!.click())
    expect(rows()).toHaveLength(1)
    await act(() => more().click())
    await act(() => more().click())
    expect(rows()).toHaveLength(21)
    expect(more().textContent).toBe('收起')
    await act(() => more().click())
    expect(rows()).toHaveLength(1)
    await act(() => more().click())
    await act(() => disclosure().click())
    expect(rows()).toHaveLength(0)
    expect(sessionDot()?.classList.contains('bg-qn-accent')).toBe(true)
    await act(() => disclosure().click())
    expect(rows()).toHaveLength(1)
    expect(sessionDot()).toBeNull()

    await act(() => disclosure().click())
    await act(() => root.render(null))
    const refreshThreads = vi.fn(async () => {
      useCodex.setState({ threadLists: { [JSON.stringify([targetId, cwd])]: { targetId, cwd, threads, loading: false, error: null } } })
    })
    useCodex.setState({ threadLists: {}, refreshThreads })
    await act(renderTree)
    expect(refreshThreads).toHaveBeenCalledExactlyOnceWith({ targetId, cwd }, { navigation: true, quiet: true })
    expect(rows()).toHaveLength(0)
    expect(sessionDot()?.classList.contains('bg-qn-accent')).toBe(true)

    await act(() => useCodex.setState({ threadLists: {
      [JSON.stringify([targetId, cwd])]: { targetId, cwd, threads: [threads[21]!,
        { ...threads[0]!, activity: 'completed' }, { ...threads[1]!, activity: 'pending' }, { ...threads[2]!, activity: 'input' },
      ], loading: false, error: null },
    } }))
    expect(sessionDot()).toBeNull()

    await act(() => disclosure().click())
    expect(refreshThreads).toHaveBeenCalledTimes(2)
    expect(rows()).toHaveLength(1)
  } finally {
    await act(() => root.unmount())
    host.remove()
    localStorage.removeItem(`qn.projects.tree.${targetId}`)
    useAgentTerminals.setState(originalTerminals, true)
    useSettings.setState({ settings: originalSettings })
    useThreadPrefs.setState(originalPrefs, true)
    useProjects.setState(originalProjects, true)
    useTargets.setState(originalTargets, true)
    useCodex.setState(originalCodex, true)
    vi.unstubAllGlobals()
  }
})

it('稍后处理默认不显示，已移入的对话留在原位置，开启后才出现分组和菜单项', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalProjects = useProjects.getState()
  const originalTargets = useTargets.getState()
  const originalCodex = useCodex.getState()
  const originalSettings = useSettings.getState().settings
  const targetId = LOCAL_TARGET.id
  const scope = toolsKey(null, targetId)
  const project: Project = { id: 'later', targetId, name: '稍后项目', path: '/later', lastOpenedAt: 0, trusted: true }
  const threads: ThreadSummary[] = ['甲', '乙'].map((title, index) => ({
    id: title, title, preview: '', agent: 'codex', cwd: project.path, updatedAt: 2 - index, activity: 'idle',
  }))
  useProjects.setState({
    byTarget: { [targetId]: { projects: [project], loading: false, error: null } },
    treeByTarget: new Map(), targetId, selectedId: project.id, load: vi.fn(async () => undefined),
  })
  useTargets.setState({ selectedId: targetId, states: { [targetId]: { id: targetId, state: 'ready' } } })
  useCodex.setState({
    currentTargetId: targetId, currentCwd: project.path, currentAgent: 'codex', currentThreadId: null,
    threadLists: { [JSON.stringify([targetId, project.path])]: { targetId, cwd: project.path, threads, loading: false, error: null } },
    refreshThreads: vi.fn(async () => undefined),
  })
  threadTools.update(scope, {
    instance: 'later-setting', revision: 1, search: true, landed: true, later: [{ agent: 'codex', threadId: '乙', at: Date.now() + 60_000 }],
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const rows = () => [...host.querySelectorAll('[role="group"][aria-label="稍后项目对话列表"] button[aria-busy]')].map(({ textContent }) => textContent)
  const openMenu = () => act(() => host.querySelector('[role="group"][aria-label="稍后项目对话列表"] button[aria-busy]')!
    .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
  const items = () => [...document.querySelectorAll('[role="menuitem"]')].map(({ textContent }) => textContent)
  try {
    await act(() => root.render(<TooltipProvider><ProjectTree target={LOCAL_TARGET} onSelectTarget={vi.fn()} /></TooltipProvider>))
    expect(rows()).toEqual(['甲', '乙'])
    expect(host.textContent).not.toContain('稍后 · 1')
    await openMenu()
    expect(items().length).toBeGreaterThan(0)
    expect(items()).not.toContain('稍后处理')
    await act(() => useSettings.setState({ settings: { ...originalSettings, general: { ...originalSettings.general, showLater: true } } }))
    expect(items()).toContain('稍后处理')
    expect(rows()).toEqual(['甲'])
    expect(host.textContent).toContain('稍后 · 1')
  } finally {
    await act(() => root.unmount())
    host.remove()
    threadTools.update(scope, undefined)
    useProjects.setState(originalProjects, true)
    useTargets.setState(originalTargets, true)
    useCodex.setState(originalCodex, true)
    useSettings.setState({ settings: originalSettings })
    vi.unstubAllGlobals()
  }
})

it('最大化 Agent 终端时高亮可见会话，收起时恢复普通对话', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalProjects = useProjects.getState()
  const originalTargets = useTargets.getState()
  const originalCodex = useCodex.getState()
  const originalPrefs = useThreadPrefs.getState()
  const originalSettings = useSettings.getState().settings
  const originalUi = useUi.getState()
  const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  const originalDock = useTerminalDock.getState()
  const originalTerminals = useAgentTerminals.getState()
  const targetId = LOCAL_TARGET.id
  const project: Project = { id: 'term-highlight', targetId, name: '终端项目', path: '/term', lastOpenedAt: 0, trusted: true }
  const cwd = project.path
  const threads: ThreadSummary[] = [
    { id: 'a', title: '普通对话', preview: '', agent: 'codex', cwd, updatedAt: 2 },
    { id: 'b', title: '终端对话', preview: '', agent: 'claude', cwd, updatedAt: 1 },
  ]
  const scope = terminalScope(targetId, cwd)
  useProjects.setState({
    byTarget: { [targetId]: { projects: [project], loading: false, error: null } },
    treeByTarget: new Map(), targetId, selectedId: project.id, load: vi.fn(async () => undefined),
  })
  useTargets.setState({ selectedId: targetId, states: { [targetId]: { id: targetId, state: 'ready' } } })
  useThreadPrefs.setState({ byTarget: { [targetId]: emptyThreadPrefs() } })
  useCodex.setState({
    currentTargetId: targetId, currentCwd: cwd, currentAgent: 'codex', currentThreadId: null, openingThread: null,
    threadLists: { [JSON.stringify([targetId, cwd])]: { targetId, cwd, threads, loading: false, error: null } },
    refreshThreads: vi.fn(async () => undefined),
  })
  useAgentTerminals.setState({ links: { [targetId]: { 'claude:b': { termId: 't1', cwd } } } })
  useTerminalDock.setState({ openScopes: new Set([scope]), preferences: { [scope]: { expanded: false, activeId: 't1' } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const row = (key: string) => host.querySelector<HTMLButtonElement>(`[data-sort-row="${key}"] button[aria-busy]`)!
  const projectHighlighted = () => host.querySelector('button[aria-current="location"]')!.parentElement!.classList.contains('bg-qn-nav-selected')

  try {
    await act(() => root.render(<TooltipProvider><ProjectTree target={LOCAL_TARGET} onSelectTarget={vi.fn()} /></TooltipProvider>))
    // 终端只是底部面板时，主区仍是草稿页，项目行保持高亮。
    expect(projectHighlighted()).toBe(true)
    expect(row('claude:b').getAttribute('aria-current')).toBeNull()

    await act(() => useTerminalDock.getState().remember(scope, { expanded: true }))
    expect(projectHighlighted()).toBe(false)
    expect(row('claude:b').getAttribute('aria-current')).toBe('true')
    expect(row('codex:a').getAttribute('aria-current')).toBeNull()

    // 切到项目公共 Shell 时没有对应会话，回到高亮项目行。
    await act(() => useTerminalDock.getState().remember(scope, { activeId: 't2' }))
    expect(projectHighlighted()).toBe(true)
    expect(row('claude:b').getAttribute('aria-current')).toBeNull()

    // 从侧栏接回的终端组不需要打开后台聊天。切到组内 Shell 后仍属于原对话。
    const group = JSON.stringify([targetId, cwd, 'claude', 'b'])
    await act(() => {
      useCodex.setState({ draftTerminalScope: group })
      useTerminalDock.setState({ openScopes: new Set([group]), preferences: { [group]: { expanded: true, activeId: 'shell' } } })
    })
    expect(row('claude:b').getAttribute('aria-current')).toBe('true')
    expect(projectHighlighted()).toBe(false)
    await act(() => useTerminalDock.getState().remember(group, { expanded: false }))
    expect(row('claude:b').getAttribute('aria-current')).toBe('true')
    await act(() => useTerminalDock.setState({ openScopes: new Set() }))
    expect(row('claude:b').getAttribute('aria-current')).toBeNull()
    expect(projectHighlighted()).toBe(true)
    await act(() => useCodex.setState({ draftTerminalScope: undefined }))

    // 打开聊天后以当前聊天为准。
    await act(() => useTerminalDock.getState().remember(scope, { activeId: 't1' }))
    await act(() => useCodex.setState({ currentThreadId: 'a' }))
    expect(row('codex:a').getAttribute('aria-current')).toBe('true')
    expect(row('claude:b').getAttribute('aria-current')).toBeNull()

    // 终端在同一作用域内盖住已打开的对话，侧栏只标记当前可见的会话。
    const conversationScope = currentTerminalScope(useCodex.getState())
    await act(() => useTerminalDock.setState({ openScopes: new Set([conversationScope]),
      preferences: { [conversationScope]: { expanded: true, activeId: 't1' } } }))
    expect(row('codex:a').getAttribute('aria-current')).toBeNull()
    expect(row('claude:b').getAttribute('aria-current')).toBe('true')
    await act(() => useTerminalDock.setState({ openScopes: new Set() }))
    expect(row('codex:a').getAttribute('aria-current')).toBe('true')
    expect(row('claude:b').getAttribute('aria-current')).toBeNull()

    // Same-title placeholders display the same label while keeping selection tied to the active terminal.
    await act(() => {
      useTerminalDock.setState({ openScopes: new Set([conversationScope]) })
      useTerminalDock.getState().remember(conversationScope, { activeId: 't2' })
      useAgentTerminals.setState({ entries: { [targetId]: [
        { termId: 't3', kind: 'pi', cwd, windows: false, startedAt: 3 },
        { termId: 't2', kind: 'claude', cwd, windows: false, startedAt: 2 },
      ] } })
    })
    expect(host.querySelector('[data-term-row="t2"] button')?.textContent).toBe('新对话')
    expect(host.querySelector('[data-term-row="t3"] button')?.textContent).toBe('新对话')
    expect(host.querySelectorAll('button[aria-current="true"]')).toHaveLength(1)
    expect(row('codex:a').getAttribute('aria-current')).toBeNull()
    await act(() => {
      useTerminalDock.getState().remember(conversationScope, { activeId: 't1' })
      useTerminalDock.setState({ openScopes: new Set() })
    })

    // 已关联会话与尚未写入历史的终端都占用预览名额。
    await act(() => {
      useSettings.setState({ settings: { ...originalSettings, general: { ...originalSettings.general, sessionPreviewCount: 1 } } })
    })
    expect(row('codex:a').getAttribute('aria-current')).toBe('true')
    expect(row('claude:b')).toBeNull()
    expect(host.querySelectorAll('[data-term-row]')).toHaveLength(0)
    await act(() => useTerminalDock.setState({ openScopes: new Set([conversationScope]) }))
    expect(row('claude:b').getAttribute('aria-current')).toBe('true')
    expect(row('codex:a')).toBeNull()
    await act(() => useTerminalDock.getState().remember(conversationScope, { activeId: 't2' }))
    const visibleRows = () => host.querySelectorAll('[role="group"][aria-label="终端项目对话列表"] > :is([data-term-row], [data-sort-row])')
    const pending = () => host.querySelector('[data-term-row="t2"] button')
    expect(pending()?.getAttribute('aria-current')).toBe('true')
    expect(visibleRows()).toHaveLength(1)
    expect(host.querySelector('button[aria-label="显示更多（3 条） · 终端项目"]')).toBeTruthy()

    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
    const locate = (termId: string) => useUi.getState().revealThreadList({ targetId, projectId: project.id, threadKey: null, termId })
    await act(() => locate('t2'))
    expect(document.activeElement).toBe(pending())
    expect(visibleRows()).toHaveLength(1)
    await act(() => locate('t1'))
    expect(document.activeElement).toBe(row('claude:b'))
    expect(pending()?.getAttribute('aria-current')).toBe('true')
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="收起 · 终端项目"]')!.click())
    expect(visibleRows()).toHaveLength(1)
  } finally {
    await act(() => root.unmount())
    host.remove()
    localStorage.removeItem(`qn.projects.tree.${targetId}`)
    if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScroll)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    useUi.setState(originalUi, true)
    useSettings.setState({ settings: originalSettings })
    useTerminalDock.setState(originalDock, true)
    useAgentTerminals.setState(originalTerminals, true)
    useThreadPrefs.setState(originalPrefs, true)
    useProjects.setState(originalProjects, true)
    useTargets.setState(originalTargets, true)
    useCodex.setState(originalCodex, true)
    vi.unstubAllGlobals()
  }
})

it('会话可拖到终端新对话占位行上方，占位行认领会话后保留位置', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalProjects = useProjects.getState()
  const originalTargets = useTargets.getState()
  const originalCodex = useCodex.getState()
  const originalPrefs = useThreadPrefs.getState()
  const originalTerminals = useAgentTerminals.getState()
  const targetId = LOCAL_TARGET.id
  const project: Project = { id: 'term-sort', targetId, name: '排序项目', path: '/sort', lastOpenedAt: 0, trusted: true }
  const cwd = project.path
  const listKey = JSON.stringify([targetId, cwd])
  const threads: ThreadSummary[] = ['a', 'b'].map((id, i) => ({ id, title: id, preview: '', agent: 'codex', cwd, updatedAt: 9 - i }))
  const setThreads = (next: ThreadSummary[]) => useCodex.setState({
    threadLists: { [listKey]: { targetId, cwd, threads: next, loading: false, error: null } },
  })
  useProjects.setState({
    byTarget: { [targetId]: { projects: [project], loading: false, error: null } },
    treeByTarget: new Map(), targetId, selectedId: project.id, load: vi.fn(async () => undefined),
  })
  useTargets.setState({ selectedId: targetId, states: { [targetId]: { id: targetId, state: 'ready' } } })
  useThreadPrefs.setState({ byTarget: { [targetId]: emptyThreadPrefs() } })
  useCodex.setState({ currentTargetId: targetId, currentCwd: cwd, currentAgent: 'codex', currentThreadId: null, openingThread: null,
    refreshThreads: vi.fn(async () => undefined) })
  setThreads(threads)
  const entry = { termId: 't1', kind: 'codex' as const, cwd, windows: false, startedAt: 1_000_000 }
  useAgentTerminals.setState({ entries: { [targetId]: [entry] }, bindings: {}, links: {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const zones = () => [...host.querySelectorAll<HTMLElement>('[role="group"][aria-label="排序项目对话列表"] > [data-sort-row]')]
  const order = () => zones().map((zone) => zone.dataset.sortRow)
  const pointer = (element: EventTarget, type: string, clientY: number) => act(() => {
    element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 10, clientY }))
  })
  const drag = async (index: number, from: number, to: number) => {
    zones().forEach((zone, i) => vi.spyOn(zone, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100 + 34 * i, 250, 32)))
    await pointer(zones()[index]!.querySelector('button')!, 'pointerdown', from)
    await pointer(window, 'pointermove', to)
    await pointer(window, 'pointerup', to)
  }

  try {
    await act(() => root.render(<TooltipProvider><div className="qn-scroll"><ProjectTree target={LOCAL_TARGET} onSelectTarget={vi.fn()} /></div></TooltipProvider>))
    vi.spyOn(host.querySelector('.qn-scroll')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 250, 400))
    expect(order()).toEqual(['term:t1', 'codex:a', 'codex:b'])
    await drag(1, 150, 110)
    expect(order()).toEqual(['codex:a', 'term:t1', 'codex:b'])
    // 占位行自身也能拖动，键盘同样可用。
    await drag(1, 150, 190)
    expect(order()).toEqual(['codex:a', 'codex:b', 'term:t1'])
    await act(() => zones()[2]!.querySelector('button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true })))
    expect(order()).toEqual(['codex:a', 'term:t1', 'codex:b'])

    await act(() => {
      setThreads([{ id: 'new', title: '新会话', preview: '', agent: 'codex', cwd, createdAt: 1_000_000, updatedAt: 1_000_000 }, ...threads])
      useAgentTerminals.getState().relink(targetId)
    })
    expect(host.querySelector('[data-term-row]')).toBeNull()
    expect(order()).toEqual(['codex:a', 'codex:new', 'codex:b'])
    expect(useThreadPrefs.getState().byTarget[targetId]?.orderByProject?.[project.id]).toEqual(['codex:a', 'codex:new', 'codex:b'])
  } finally {
    await act(() => root.unmount())
    host.remove()
    localStorage.removeItem(`qn.projects.tree.${targetId}`)
    useAgentTerminals.setState(originalTerminals, true)
    useThreadPrefs.setState(originalPrefs, true)
    useProjects.setState(originalProjects, true)
    useTargets.setState(originalTargets, true)
    useCodex.setState(originalCodex, true)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it('批量管理支持 Shift 范围选择和全选，跳过活动项并保留归档失败项供重试', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalProjects = useProjects.getState()
  const originalTargets = useTargets.getState()
  const originalCodex = useCodex.getState()
  const targetId = LOCAL_TARGET.id
  const project: Project = { id: 'manage-test', targetId, name: '批量操作测试', path: '/manage-test', lastOpenedAt: 0, trusted: true }
  const cwd = project.path
  const key = JSON.stringify([targetId, cwd])
  const first: ThreadSummary = { id: 'idle', title: '空闲对话', agent: 'codex', cwd, updatedAt: 0, preview: '' }
  const blocked: ThreadSummary = { ...first, id: 'blocked', title: '可以重试的对话', agent: 'claude' }
  const middle: ThreadSummary = { ...first, id: 'middle', title: '中间对话', agent: 'pi' }
  const active: ThreadSummary = { ...first, id: 'running', title: '活动对话', activity: 'running' }
  const list = { targetId, cwd, threads: [first, active, middle, blocked], loading: false, error: null }
  const archiveProjectThreads = vi.fn()
    .mockImplementationOnce(async () => {
      useCodex.setState({ threadLists: { [key]: { ...list, threads: [blocked, active] } } })
      return new Map([['claude:blocked', '对话暂时不可归档']])
    })
    .mockImplementationOnce(async () => {
      useCodex.setState({ threadLists: { [key]: { ...list, threads: [active] } } })
      return new Map()
    })
  useProjects.setState({
    byTarget: { [targetId]: { projects: [project], loading: false, error: null } },
    treeByTarget: new Map([[targetId, { projectId: null, collapsedIds: [project.id] }]]),
    load: vi.fn(async () => undefined),
  })
  useTargets.setState({ states: { [targetId]: { id: targetId, state: 'ready' } } })
  useCodex.setState({ threadLists: { [key]: list }, refreshThreads: vi.fn(async () => undefined), archiveProjectThreads })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(<TooltipProvider><ProjectTree target={LOCAL_TARGET} onSelectTarget={vi.fn()} /></TooltipProvider>))
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!
    await act(() => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    const menuItem = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((item) => item.textContent === '批量管理')!
    await act(() => menuItem.click())

    const dialog = document.querySelector('[role="dialog"]')!
    const checkbox = (label: string) => Array.from(dialog.querySelectorAll<HTMLButtonElement>('[role="checkbox"]'))
      .find((button) => button.closest('label')?.textContent?.includes(label))!
    const archive = Array.from(dialog.querySelectorAll('button')).find((button) => button.textContent?.trim() === '批量归档')!
    expect(dialog.querySelector('h2')?.textContent).toBe('批量管理')
    expect(checkbox('活动对话').disabled).toBe(true)
    expect(archive.disabled).toBe(true)
    await act(() => checkbox('可以重试的对话').click())
    const shiftClick = (element: Element) => element.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }),
    )
    await act(() => { shiftClick(checkbox('空闲对话').nextElementSibling!.firstElementChild!) })
    expect(checkbox('空闲对话').getAttribute('aria-checked')).toBe('true')
    expect(checkbox('中间对话').getAttribute('aria-checked')).toBe('true')
    expect(checkbox('活动对话').getAttribute('aria-checked')).toBe('false')
    await act(() => checkbox('空闲对话').click())
    await act(() => { shiftClick(checkbox('可以重试的对话')) })
    expect(checkbox('空闲对话').getAttribute('aria-checked')).toBe('true')
    expect(checkbox('可以重试的对话').getAttribute('aria-checked')).toBe('true')
    await act(() => checkbox('全选可归档对话').click())
    await act(() => checkbox('全选可归档对话').click())
    expect(checkbox('空闲对话').getAttribute('aria-checked')).toBe('true')
    expect(checkbox('活动对话').getAttribute('aria-checked')).toBe('false')
    await act(() => archive.click())
    expect(archiveProjectThreads).toHaveBeenNthCalledWith(1, targetId, cwd, [first, middle, blocked])
    expect(dialog.textContent).toContain('已归档 2 个对话')
    expect(dialog.textContent).toContain('对话暂时不可归档')
    expect(checkbox('可以重试的对话').getAttribute('aria-checked')).toBe('true')
    await act(() => archive.click())
    expect(archiveProjectThreads).toHaveBeenNthCalledWith(2, targetId, cwd, [blocked])
    expect(dialog.textContent).toContain('已归档 3 个对话')
    expect(dialog.querySelector('[role="alert"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useProjects.setState(originalProjects, true)
    useTargets.setState(originalTargets, true)
    useCodex.setState(originalCodex, true)
    vi.unstubAllGlobals()
  }
})

it('同主机的其他项目切换对话和清除未读时，不重绘本项目的会话列表', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalProjects = useProjects.getState()
  const originalCodex = useCodex.getState()
  const originalPrefs = useThreadPrefs.getState()
  const targetId = LOCAL_TARGET.id
  const project: Project = { id: 'other', targetId, name: '其他项目', path: '/other', lastOpenedAt: 0, trusted: true }
  const thread: ThreadSummary = { id: 'other-chat', title: '其他对话', preview: '', agent: 'codex', cwd: project.path, updatedAt: 0 }
  const prefs = emptyThreadPrefs()
  useThreadPrefs.setState({ byTarget: { [targetId]: { ...prefs, unread: { 'codex:active-chat': true } } } })
  useProjects.setState({
    targetId, selectedId: 'active', byTarget: { [targetId]: { projects: [project], loading: false, error: null } },
    treeByTarget: new Map(), load: vi.fn(async () => undefined),
  })
  useCodex.setState({
    currentTargetId: targetId, currentCwd: '/active', currentThreadId: 'active-chat',
    refreshThreads: vi.fn(async () => undefined),
    threadLists: { [JSON.stringify([targetId, project.path])]: {
      targetId, cwd: project.path, threads: [thread], loading: false, error: null,
    } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const render = vi.fn()
  try {
    await act(() => root.render(<TooltipProvider><Profiler id="tree" onRender={render}>
      <ProjectTree target={LOCAL_TARGET} onSelectTarget={vi.fn()} />
    </Profiler></TooltipProvider>))
    expect(host.textContent).toContain(thread.title)
    render.mockClear()
    await act(() => useCodex.setState({ currentThreadId: 'next-chat' }))
    await act(() => useThreadPrefs.setState({ byTarget: { [targetId]: prefs } }))
    expect(render).not.toHaveBeenCalled()
    await act(() => useThreadPrefs.setState({ byTarget: { [targetId]: { ...prefs, unread: { 'codex:other-chat': true } } } }))
    expect(host.querySelector('[aria-label="有新结果"]')).toBeTruthy()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useProjects.setState(originalProjects, true)
    useCodex.setState(originalCodex, true)
    useThreadPrefs.setState(originalPrefs, true)
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('对话状态变化更新状态点并保持工作区顺序（%s）', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const layoutKey = 'qn-sidebar-workspace-layout'
  const collapsedKey = 'qn-sidebar-collapsed-targets'
  const originalLayout = localStorage.getItem(layoutKey)
  const originalCollapsed = localStorage.getItem(collapsedKey)
  localStorage.setItem(layoutKey, 'mixed')
  localStorage.removeItem(collapsedKey)
  const originalTargets = useTargets.getState()
  const originalProjects = useProjects.getState()
  const originalCodex = useCodex.getState()
  const remote: SshTarget = {
    id: 'remote', kind: 'ssh', name: '远端', host: 'example', port: 22, username: 'user', auth: { kind: 'agent' },
  }
  const quiet: Project = { id: 'quiet', targetId: remote.id, name: '空闲项目', path: '/quiet', lastOpenedAt: 0, trusted: true }
  const busy: Project = { id: 'busy', targetId: remote.id, name: '活动项目', path: '/busy', lastOpenedAt: 0, trusted: true }
  const local: Project = { id: 'on-device', targetId: LOCAL_TARGET.id, name: '本地工程', path: '/local', lastOpenedAt: 0, trusted: true }
  const projectList = { projects: [quiet, busy], loading: false, error: null }
  const activeThreadId = '10'
  const threads: ThreadSummary[] = Array.from({ length: 11 }, (_, index) => ({
    id: String(index), title: `对话 ${index}`, preview: '', agent, cwd: busy.path, updatedAt: 11 - index,
    activity: String(index) === activeThreadId ? 'pending' : 'idle',
  }))
  const key = JSON.stringify([remote.id, busy.path])
  const list = { targetId: remote.id, cwd: busy.path, threads, loading: false, error: null }
  useTargets.setState({
    targets: [LOCAL_TARGET, remote], sidebarIds: [remote.id], selectedId: LOCAL_TARGET.id, loaded: true,
    states: { [remote.id]: { id: remote.id, state: 'ready' } },
  })
  useProjects.setState({
    byTarget: { [remote.id]: projectList, [LOCAL_TARGET.id]: { projects: [local], loading: false, error: null } },
    treeByTarget: new Map([[remote.id, { projectId: null, collapsedIds: [quiet.id] }]]),
    load: vi.fn(async () => undefined),
  })
  const agentKey = sessionKey(remote.id, agent)
  const transport = new BackendCodexTransport(remote.id, agent)
  const rpc = new CodexRpc(transport)
  useCodex.setState({
    threadLists: { [key]: list }, refreshThreads: vi.fn(async () => undefined),
    sessions: { [agentKey]: {
      key: agentKey, targetId: remote.id, agent, transport, rpc,
      state: { threads: { [activeThreadId]: {
        id: activeThreadId, activity: 'pending', status: 'running', activeTurnId: 'turn', pendingApprovals: [],
        items: [{ id: 'reply', kind: 'agent', text: '', streaming: true }],
      } } },
      threadsAwaitingResume: new Set(), opened: false, openedConfig: null,
      opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
    } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const noop = () => {}
  const render = vi.fn()
  const notify = (note: ServerNotification) => act(() => useCodex.setState((state) => {
    const session = state.sessions[agentKey]!
    const next = applyNotification(session.state, note)
    return { sessions: { ...state.sessions, [agentKey]: { ...session, state: next } } }
  }))
  const append = () => notify({
    method: 'item/agentMessage/delta', params: { threadId: activeThreadId, turnId: 'turn', itemId: 'reply', delta: '正文增量' },
  })
  const setLiveStatus = (type: 'active' | 'idle', activeFlags: ('waitingOnApproval' | 'waitingOnUserInput')[] = []) =>
    notify({ method: 'thread/status/changed',
      params: { threadId: activeThreadId, status: type === 'active' ? { type, activeFlags } : { type } },
    })
  const updateBackground = (tasks: unknown[]) => notify({
    method: 'qingcode/backgroundTasks/updated', params: { threadId: activeThreadId, tasks },
  } as unknown as ServerNotification)

  try {
    await act(() => root.render(
      <TooltipProvider>
        <Profiler id="sidebar" onRender={render}>
          <Sidebar onMobile={noop} onRemoteConnections={noop} onSettings={noop}
            onAdd={noop} onAddProject={noop} onEdit={noop} onSelect={noop} onConnect={noop} onDisconnect={noop} onForgetSecret={noop} />
        </Profiler>
      </TooltipProvider>,
    ))
    const targets = () => Array.from(host.querySelectorAll('section[aria-label]'), (section) => section.getAttribute('aria-label'))
    const projects = () => Array.from(host.querySelectorAll('.qn-project-tree button[aria-expanded][data-qn-tip$="项目"]'), (project) => project.getAttribute('data-qn-tip'))
    const firstThread = () => host.querySelector('[aria-label="活动项目对话列表"] button')?.textContent
    const projectBadge = (name: string) => host.querySelector(`button[data-qn-tip="${name}"]`)?.parentElement?.querySelector('[data-qn-tip^="远端 · "]')
    const busyDot = () => projectBadge(busy.name)?.querySelector('[role="img"]')
    expect(targets()).toEqual(['本机', '远端'])
    expect(host.querySelector('.qn-target-section button[aria-expanded]')).toBeNull()
    expect(projects()).toEqual(['空闲项目', '活动项目'])
    expect(firstThread()).toBe('对话 0')
    expect(host.textContent).not.toContain(`对话 ${activeThreadId}`)
    expect(busyDot()?.classList.contains('bg-qn-ok')).toBe(true)
    render.mockClear()
    await append()
    expect(render).not.toHaveBeenCalled()

    const showMore = host.querySelector<HTMLButtonElement>('button[aria-label="显示更多（1 条）"]')
      ?? [...host.querySelectorAll('button')].find((button) => button.textContent?.trim() === '显示更多（1 条）')
    expect(showMore).toBeDefined()
    await act(() => showMore?.click())
    expect(host.textContent).toContain(`对话 ${activeThreadId}`)
    expect(useProjects.getState().byTarget[remote.id]).toBe(projectList)
    render.mockClear()
    await append()
    expect(useCodex.getState().sessions[agentKey]?.state.threads[activeThreadId]?.items[0]).toMatchObject({ text: '正文增量正文增量' })
    expect(render).not.toHaveBeenCalled()

    await setLiveStatus('active')
    const statusRow = (label: string) => host.querySelector(`[aria-label="活动项目对话列表"] [role="img"][aria-label="${label}"]`)
    const runningRow = () => statusRow('运行中')
    expect(runningRow()).toBeTruthy()
    expect(busyDot()?.classList.contains('bg-qn-accent')).toBe(true)
    expect(busyDot()?.getAttribute('aria-label')).toBe('有运行中的对话')
    expect(projectBadge(busy.name)?.textContent).toBe(remote.name)
    expect(projectBadge(quiet.name)?.querySelector('.bg-qn-ok')).toBeTruthy()
    await act(() => useTargets.setState({ states: { [remote.id]: { id: remote.id, state: 'error' } } }))
    expect(busyDot()?.classList.contains('bg-qn-danger')).toBe(true)
    await act(() => useTargets.setState({ states: { [remote.id]: { id: remote.id, state: 'ready' } } }))
    expect(busyDot()?.classList.contains('bg-qn-accent')).toBe(true)
    await setLiveStatus('active', ['waitingOnUserInput'])
    expect(busyDot()?.classList.contains('bg-qn-ok')).toBe(true)
    await setLiveStatus('active')
    expect(firstThread()).toBe('对话 0')
    if (agent === 'claude') {
      const command = { id: 'build', type: 'local_bash', description: '构建' }
      await updateBackground([command, { id: 'check', type: 'local_agent', description: '检查' }])
      expect(runningRow()).toBeTruthy()
      await setLiveStatus('idle')
      // 本轮已结束，只等后台任务时不转圈，项目仍算有工作在进行。
      expect(runningRow()).toBeNull()
      expect(statusRow('等待中')).toBeTruthy()
      expect(statusRow('等待中')?.querySelector('svg[class*="spin_2s"]')).toBeNull()
      expect(busyDot()?.classList.contains('bg-qn-accent')).toBe(true)
      expect(firstThread()).toBe('对话 0')
      // 只剩命令时不算等待，恢复本轮结果，项目圆点也不再点亮。
      await updateBackground([command])
      expect(runningRow()).toBeNull()
      expect(statusRow('等待中')).toBeNull()
      expect(busyDot()?.classList.contains('bg-qn-ok')).toBe(true)
      await setLiveStatus('active')
    }

    expect(targets()).toEqual(['本机', '远端'])
    expect(projects()).toEqual(['空闲项目', '活动项目'])
    expect(firstThread()).toBe('对话 0')

    await pickFilter(host, '按主机分组')
    await act(() => useProjects.getState().setExpanded(busy, false))
    const runningDot = () => host.querySelector('[aria-label="有运行中的对话"]')
    expect(runningDot()).toBeTruthy()
    await setLiveStatus('active', ['waitingOnApproval'])
    expect(runningDot()).toBeNull()
    await setLiveStatus('active')
    expect(runningDot()).toBeTruthy()
    await setLiveStatus('idle')
    expect(runningDot()).toBeNull()
    await act(() => useProjects.getState().setExpanded(busy, true))
    await pickFilter(host, '按项目显示')
    expect(busyDot()?.classList.contains('bg-qn-ok')).toBe(true)

    await act(() => useCodex.setState({
      sessions: {},
      threadLists: { [key]: { ...list, threads: threads.map((thread) => ({ ...thread, activity: 'completed' })) } },
    }))
    expect(targets()).toEqual(['本机', '远端'])
    expect(firstThread()).toBe('对话 0')

    const projectRow = () => host.querySelector('.qn-project-tree [data-qn-tip="空闲项目"]')!.parentElement!
    expect(projectRow().querySelector('[data-qn-tip="远端 · 已就绪"]')?.textContent).toBe('远端')
    expect(host.querySelector('.qn-project-tree [data-qn-tip="本机 · 未连接"]')?.textContent).toBe('本机')
    await pickFilter(host, '按主机分组')
    const remoteHeader = () => host.querySelector<HTMLButtonElement>('section[aria-label="远端"] .qn-target-section button[aria-expanded]')
    expect(remoteHeader()?.getAttribute('aria-expanded')).toBe('true')
    expect(projectRow().querySelector('[data-qn-tip^="远端 · "]')).toBeNull()
    expect(localStorage.getItem(layoutKey)).toBe('grouped')
    await act(() => remoteHeader()!.click())
    expect(projects()).toEqual([])
    await pickFilter(host, '按项目显示')
    expect(remoteHeader()).toBeNull()
    expect(projects()).toEqual(['空闲项目', '活动项目'])
    expect(projectRow().querySelector('[data-qn-tip="远端 · 已就绪"]')?.textContent).toBe('远端')
    expect(localStorage.getItem(layoutKey)).toBe('mixed')
    await pickFilter(host, '按主机分组')
    expect(remoteHeader()?.getAttribute('aria-expanded')).toBe('false')
  } finally {
    await act(() => root.unmount())
    host.remove()
    if (originalLayout === null) localStorage.removeItem(layoutKey)
    else localStorage.setItem(layoutKey, originalLayout)
    if (originalCollapsed === null) localStorage.removeItem(collapsedKey)
    else localStorage.setItem(collapsedKey, originalCollapsed)
    rpc.dispose()
    transport.dispose()
    useTargets.setState(originalTargets, true)
    useProjects.setState(originalProjects, true)
    useCodex.setState(originalCodex, true)
    vi.unstubAllGlobals()
  }
})
