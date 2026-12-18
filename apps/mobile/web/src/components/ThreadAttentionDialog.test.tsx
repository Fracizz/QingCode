// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useApp } from '../store'
import { closeTerminalLaunch, useTerminalLaunch } from '../terminalLaunch'
import { clearToasts } from '../toast'
import { useWorkspace } from '../workspace'
import { ThreadAttentionDialog } from './ThreadAttentionDialog'
import { WorkspaceHome } from './WorkspaceHome'

vi.mock('../threadAttention', () => ({
  attentionScope: (desktopId: string, targetId: string) => JSON.stringify([desktopId, targetId]),
  useAttention: (select: Parameters<typeof import('../threadAttention').useAttention>[0]) => select({
    '["phone-pair","remote"]': [{ agent: 'codex', threadId: 'cold', at: 1, approvals: 0, questions: 1, failed: false }],
    '["other-desktop","remote"]': [{ agent: 'claude', threadId: 'outside', at: 2, approvals: 0, questions: 1, failed: false }] }),
}))

it('手机待处理角标只计当前电脑，收起列表后仍可打开，打开会话失败可重试', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const dialog = HTMLDialogElement.prototype
  const showModal = Object.getOwnPropertyDescriptor(dialog, 'showModal')
  const close = Object.getOwnPropertyDescriptor(dialog, 'close')
  Object.defineProperty(dialog, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true } })
  Object.defineProperty(dialog, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false } })
  const previous = useApp.getState()
  const workspace = useWorkspace.getState()
  const openThread = vi.fn<typeof previous.openThread>().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    useApp.setState({ activeId: 'phone-pair', selectedTargetId: 'local', openThread, eventsConnected: false,
      targets: [{ id: 'remote', kind: 'ssh', name: '远端', host: 'remote.test', port: 22, username: 'user', auth: { kind: 'agent' } }] })
    useWorkspace.setState({ tab: 'sessions' })
    await act(() => root.render(<WorkspaceHome />))
    const attention = host.querySelector<HTMLButtonElement>('button[aria-label="待处理，1 个对话"]')!
    const search = host.querySelector('input[type="search"]')!
    expect(search.closest('.qn-search')?.nextElementSibling).toBe(attention)
    expect(attention.textContent).toBe('1')
    await act(() => host.querySelector<HTMLButtonElement>('.qn-thread-list-toggle')!.click())
    expect(host.querySelector('input[type="search"]')).toBeNull()
    await act(() => attention.click())
    expect(attention.getAttribute('aria-expanded')).toBe('true')
    const row = host.querySelector<HTMLButtonElement>('.qn-row-trigger')!
    expect(row.textContent).toContain('对话 cold')
    expect(host.textContent).not.toContain('outside')
    await act(() => row.click())
    expect(openThread).toHaveBeenCalledExactlyOnceWith('cold', 'codex', undefined, { targetId: 'remote' })
    expect(host.textContent).toContain('打开对话失败，请稍后重试')
    expect(attention.getAttribute('aria-expanded')).toBe('true')
    await act(() => row.click())
    expect(attention.getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('dialog')).toBeNull()
    await act(() => useApp.setState({ targets: [] }))
    expect(attention.getAttribute('aria-label')).toBe('待处理，0 个对话')
    expect(attention.textContent).toBe('')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(previous, true)
    useWorkspace.setState(workspace, true)
    clearToasts()
    if (showModal) Object.defineProperty(dialog, 'showModal', showModal)
    else Reflect.deleteProperty(dialog, 'showModal')
    if (close) Object.defineProperty(dialog, 'close', close)
    else Reflect.deleteProperty(dialog, 'close')
    vi.unstubAllGlobals()
  }
})

it('待处理的 Claude 会话从所属项目打开终端', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const dialog = HTMLDialogElement.prototype
  const showModal = Object.getOwnPropertyDescriptor(dialog, 'showModal')
  const close = Object.getOwnPropertyDescriptor(dialog, 'close')
  Object.defineProperty(dialog, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true } })
  Object.defineProperty(dialog, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false } })
  const previous = useApp.getState()
  const workspace = useWorkspace.getState()
  const openThread = vi.fn()
  const onClose = vi.fn()
  const project = { id: 'project', targetId: 'remote', path: '/work', name: 'Work', lastOpenedAt: 0 }
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    useApp.setState({
      activeId: 'other-desktop', openThread,
      agentSettings: { defaultAgent: 'codex', agents: {}, agentTerminals: true, terminalEnabled: true },
      targets: [{ id: 'remote', kind: 'ssh', name: '远端', host: 'remote.test', port: 22, username: 'user', auth: { kind: 'agent' } }],
    })
    await act(() => root.render(<ThreadAttentionDialog onClose={onClose} />))
    const row = host.querySelector<HTMLButtonElement>('.qn-row-trigger')!
    await act(() => row.click())
    expect(host.textContent).toContain('请从项目的对话列表中打开这条对话。')
    expect(onClose).not.toHaveBeenCalled()

    await act(() => useWorkspace.setState({
      projects: { 'other-desktop': { items: [project], loading: false, error: false, loaded: true } },
      threads: { 'other-desktop': [{
        id: 'outside', targetId: 'remote', agent: 'claude', projectId: project.id,
        cwd: project.path, title: '现有会话', preview: '', updatedAt: 0,
      }] },
    }))
    await act(() => row.click())
    expect(useTerminalLaunch.getState().request).toMatchObject({
      desktopId: 'other-desktop', project, launch: { kind: 'claude', from: 'outside' },
    })
    expect(onClose).toHaveBeenCalledOnce()
    expect(openThread).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    useApp.setState(previous, true)
    useWorkspace.setState(workspace, true)
    closeTerminalLaunch()
    if (showModal) Object.defineProperty(dialog, 'showModal', showModal)
    else Reflect.deleteProperty(dialog, 'showModal')
    if (close) Object.defineProperty(dialog, 'close', close)
    else Reflect.deleteProperty(dialog, 'close')
    vi.unstubAllGlobals()
  }
})
