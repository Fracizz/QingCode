// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useMobilePreferences } from '../mobilePreferences'
import { useApp } from '../store'
import { toggleProjectCollapse, useWorkspace, workspaceProjectKey, type WorkspaceThread } from '../workspace'
import { SessionSwitcher } from './SessionSwitcher'

it('平板左栏和手机抽屉共用项目折叠和预览条数，预览始终保留当前对话', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const prototype = HTMLDialogElement.prototype
  const methods = {
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false },
  }
  const originals = Object.entries(methods).map(([name, method]) => {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, name)
    Object.defineProperty(prototype, name, { value: method, configurable: true })
    return { name, descriptor }
  })
  const initialApp = useApp.getState()
  const initialWorkspace = useWorkspace.getState()
  const initialPreferences = useMobilePreferences.getState()
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const onClose = vi.fn()
  const desktopId = 'test-desktop'
  const connection = { id: desktopId, name: '电脑', desktopName: '电脑', host: 'localhost', port: 38500, token: '', fp: 'test', createdAt: 0 }
  const project = { id: 'demo', name: '示例项目', path: '/demo', targetId: 'local', lastOpenedAt: 0 }
  const projectKey = workspaceProjectKey(project)
  const threads = Array.from({ length: 12 }, (_, index): WorkspaceThread => ({
    id: `thread-${index}`, title: `对话 ${index + 1}`, preview: '', cwd: project.path,
    updatedAt: 20 - index, agent: 'codex', targetId: project.targetId, projectId: project.id,
    activity: index === 9 ? 'running' : 'idle',
  }))
  const rows = () => container.querySelectorAll('.qn-thread-row')
  const selected = () => container.querySelector('.qn-thread-content[aria-current="true"]')
  const more = () => container.querySelector<HTMLButtonElement>('.qn-session-more')!
  const toggle = () => container.querySelector<HTMLButtonElement>('.qn-project-thread-toggle')
  const dot = () => container.querySelector('[role="img"][aria-label="有运行中的对话"]')
  const collapsed = () => useWorkspace.getState().preferences[desktopId]?.collapsedProjects
  const search = (query: string) => {
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, query)
    return act(() => input.dispatchEvent(new Event('input', { bubbles: true })))
  }

  try {
    await act(() => {
      useApp.setState({
        activeId: desktopId, connections: [connection], eventsConnected: true,
        targetStates: { local: { id: 'local', state: 'ready' } },
        selectedTargetId: project.targetId, selectedProjectId: project.id, selectedAgent: 'codex',
        selectedThreadId: threads.at(-1)!.id, projects: [project], threads,
      })
      useWorkspace.setState({ preferences: { [desktopId]: { fp: connection.fp, threads: {}, projectOrders: {} } } })
      useMobilePreferences.setState({ sessionPreviewCount: 6 })
      root.render(<SessionSwitcher sidebar onClose={onClose} />)
    })
    expect(rows()).toHaveLength(6)
    expect(selected()?.textContent).toContain('对话 12')
    expect(toggle()?.getAttribute('aria-label')).toBe('示例项目，12 条对话')
    expect(dot()).not.toBeNull()
    expect(more().textContent).toBe('显示更多（6 条）')

    // 列表行可能重排，左栏菜单应脱离行节点，同时保持左栏的面板宽度。
    await act(() => container.querySelector<HTMLButtonElement>('.qn-thread-row .qn-list-action')!.click())
    const sheet = container.querySelector<HTMLDialogElement>('.qn-session-sidebar > dialog[open]')
    expect(sheet?.dataset.placement).toBe('bottom')
    await act(() => sheet!.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click())
    expect(sheet?.isConnected).toBe(false)

    await act(() => more().click())
    expect(rows()).toHaveLength(12)
    expect(toggle()?.getAttribute('aria-expanded')).toBe('true')
    await act(() => more().click())
    await act(() => useMobilePreferences.setState({ sessionPreviewCount: 2 }))
    expect(rows()).toHaveLength(2)
    expect(selected()?.textContent).toContain('对话 12')
    expect(more().textContent).toBe('显示更多（10 条）')

    await act(() => toggle()!.click())
    expect(rows()).toHaveLength(0)
    expect(dot()).not.toBeNull()
    expect(collapsed()).toEqual([projectKey])
    await search('对话')
    expect(rows()).toHaveLength(12)
    expect(toggle()).toBeNull()
    expect(dot()).not.toBeNull()
    expect(container.querySelector('.qn-session-more')).toBeNull()
    expect(collapsed()).toEqual([projectKey])
    await search('')
    expect(toggle()?.getAttribute('aria-expanded')).toBe('false')

    await act(() => root.render(<SessionSwitcher sidebar={false} onClose={onClose} />))
    expect(container.querySelector('dialog.qn-session-drawer')).not.toBeNull()
    expect(rows()).toHaveLength(0)
    expect(dot()).not.toBeNull()
    await act(() => toggleProjectCollapse(desktopId, project))
    expect(rows()).toHaveLength(2)
    expect(toggle()?.getAttribute('aria-expanded')).toBe('true')
    expect(selected()?.textContent).toContain('对话 12')
  } finally {
    await act(() => root.unmount())
    useApp.setState(initialApp)
    useWorkspace.setState(initialWorkspace)
    useMobilePreferences.setState(initialPreferences)
    container.remove()
    for (const { name, descriptor } of originals) {
      if (descriptor) Object.defineProperty(prototype, name, descriptor)
      else Reflect.deleteProperty(prototype, name)
    }
    vi.unstubAllGlobals()
  }
})

it('首发待核对的对话可从列表切回本机记录', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initialApp = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const connection = { id: 'draft-desktop', name: '电脑', desktopName: '电脑', host: 'localhost', port: 38500, fp: 'test', createdAt: 0 }
  const project = { id: 'demo', name: '示例项目', path: '/demo', targetId: 'local', lastOpenedAt: 0 }
  const original = { id: 'original', desktopId: connection.id, fp: connection.fp, project, agent: 'claude' as const }
  const pending = { createId: 'create', sendId: 'send', error: '发送结果待核对', text: '原对话正文',
    annotations: [], attachments: [], delegate: false, prefs: { model: null, effort: null, serviceTier: null } }
  const openThread = vi.fn(async () => false)
  try {
    await act(() => {
      useApp.setState({ activeId: connection.id, connections: [connection], eventsConnected: false, page: 'chat',
        selectedTargetId: project.targetId, selectedProjectId: project.id, selectedThreadId: null, selectedLocalDraftId: 'fresh',
        projects: [project], threads: [], draftKeys: [], openThread,
        localDrafts: { original: { ...original, pending }, fresh: { ...original, id: 'fresh' } } })
      root.render(<SessionSwitcher sidebar onClose={() => {}} />)
    })
    const row = host.querySelector<HTMLButtonElement>('.qn-thread-content')!
    expect(row.textContent).toContain('发送结果待核对')
    expect(row.textContent).toContain('原对话正文')
    await act(() => row.click())
    expect(useApp.getState()).toMatchObject({ selectedLocalDraftId: 'original', selectedThreadId: null })
    expect(row.getAttribute('aria-current')).toBe('true')
    expect(openThread).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    useApp.setState(initialApp)
    host.remove()
    vi.unstubAllGlobals()
  }
})
