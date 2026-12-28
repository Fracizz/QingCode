// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useApp } from '../store'
import { closeTerminalLaunch, useTerminalLaunch } from '../terminalLaunch'
import { clearToasts, useToasts } from '../toast'
import { useWorkspace } from '../workspace'
import { AttentionCard, ThreadAttentionDialog } from './ThreadAttentionDialog'
import { WorkspaceHome } from './WorkspaceHome'

vi.mock('../threadAttention', () => ({
  attentionScope: (desktopId: string, targetId: string) => JSON.stringify([desktopId, targetId]),
  useAttention: (select: Parameters<typeof import('../threadAttention').useAttention>[0]) => select({
    '["phone-pair","remote"]': [{ agent: 'codex', threadId: 'cold', at: 1, approvals: 0, questions: 1, failed: false }],
    '["other-desktop","remote"]': [{ agent: 'claude', threadId: 'outside', at: 2, approvals: 0, questions: 1, failed: false }],
    '["stopped","remote"]': [{ agent: 'codex', threadId: 'stopped', at: 3, approvals: 0, questions: 0, failed: true, interrupted: true }],
    '["both","remote"]': [{ agent: 'pi', threadId: 'mixed', at: 4, approvals: 1, questions: 1, failed: false }],
    '["busy","remote"]': [
      { agent: 'codex', threadId: 'failed', at: 9, approvals: 0, questions: 0, failed: true },
      { agent: 'codex', threadId: 'approve', at: 3, approvals: 1, questions: 0, failed: false },
    ] }),
}))

it('待处理卡片只显示当前电脑的对话，收起列表后仍可打开，打开失败可重试', async () => {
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
    const card = () => host.querySelector('.qn-attention')
    const main = () => card()!.querySelector<HTMLButtonElement>('.qn-attention-main')!
    expect(main().textContent).toContain('对话 cold')
    expect(main().textContent).toContain('待回答')
    expect(card()!.querySelector('.qn-attention-more')).toBeNull()
    expect(host.textContent).not.toContain('outside')
    await act(() => useApp.setState({ activeId: 'stopped' }))
    expect(main().textContent).toContain('已中断')
    await act(() => useApp.setState({ activeId: 'both' }))
    expect(main().textContent).toContain('待审批')
    await act(() => useApp.setState({ activeId: 'phone-pair' }))
    await act(() => host.querySelector<HTMLButtonElement>('.qn-thread-list-toggle')!.click())
    expect(host.querySelector('input[type="search"]')).toBeNull()
    await act(async () => main().click())
    expect(openThread).toHaveBeenCalledExactlyOnceWith('cold', 'codex', undefined, { targetId: 'remote' })
    expect(useToasts.getState().items.map(({ message }) => message)).toContain('打开对话失败，请稍后重试')
    await act(async () => main().click())
    expect(openThread).toHaveBeenCalledTimes(2)
    await act(() => useApp.setState({ targets: [] }))
    expect(card()).toBeNull()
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

it('多条待处理时先显示等待答复的对话，其余从完整列表打开', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const dialog = HTMLDialogElement.prototype
  const showModal = Object.getOwnPropertyDescriptor(dialog, 'showModal')
  const close = Object.getOwnPropertyDescriptor(dialog, 'close')
  Object.defineProperty(dialog, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true } })
  Object.defineProperty(dialog, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false } })
  const previous = useApp.getState()
  const openThread = vi.fn<typeof previous.openThread>().mockResolvedValue(true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    useApp.setState({ activeId: 'busy', openThread,
      targets: [{ id: 'remote', kind: 'ssh', name: '远端', host: 'remote.test', port: 22, username: 'user', auth: { kind: 'agent' } }] })
    await act(() => root.render(<AttentionCard />))
    const main = host.querySelector('.qn-attention-main')!
    expect(main.textContent).toContain('对话 approve')
    expect(main.textContent).toContain('待审批')
    expect(host.querySelector('.qn-attention')?.getAttribute('data-tone')).toBe('warn')
    const more = host.querySelector<HTMLButtonElement>('.qn-attention-more')!
    expect(more.textContent).toBe('全部待处理（2 个）')
    await act(() => more.click())
    const rows = host.querySelectorAll<HTMLButtonElement>('dialog .qn-row-trigger')
    expect([...rows].map((row) => row.querySelector('.qn-badge')?.textContent)).toEqual(['失败', '待审批'])
    await act(async () => rows[0]!.click())
    expect(openThread).toHaveBeenCalledExactlyOnceWith('failed', 'codex', undefined, { targetId: 'remote' })
    expect(host.querySelector('dialog')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(previous, true)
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
