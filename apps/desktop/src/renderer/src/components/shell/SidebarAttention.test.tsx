// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LOCAL_TARGET } from '../../../../shared/backendApi'
import { useCodex } from '../../store/codex'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { TooltipProvider } from '../primitives'
import { Sidebar } from './Sidebar'
import type { ThreadAttentionDialog } from './ThreadAttentionDialog'

vi.mock('./ThreadAttentionDialog', () => ({
  ThreadAttentionDialog: ({ onOpen }: Parameters<typeof ThreadAttentionDialog>[0]) => <button type="button"
    onClick={() => onOpen('remote', { agent: 'codex', threadId: 'cold', failed: false, at: 1, approvals: 0, questions: 1 })}>
    打开冷缓存会话
  </button>,
}))

it('桌面待处理入口先切到记录所属目标，再打开冷缓存会话', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalCodex = useCodex.getState()
  const originalTargets = useTargets.getState()
  const originalProjects = useProjects.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const contexts: (string | null)[] = []
  const openThread = vi.fn<typeof originalCodex.openThread>(async () => {
    const { currentTargetId: targetId } = useCodex.getState()
    contexts.push(targetId)
    if (targetId) useCodex.setState({ openingThread: { targetId, agent: 'codex', threadId: 'cold' } })
  })
  const noop = () => undefined
  try {
    useTargets.setState({ selectedId: LOCAL_TARGET.id })
    useCodex.setState({ currentTargetId: LOCAL_TARGET.id, threadLists: {}, openThread })
    useProjects.setState({ targetId: LOCAL_TARGET.id, selectedId: null, byTarget: {
      remote: { projects: [{ id: 'last-project', targetId: 'remote', name: '上次的项目', path: '/other', lastOpenedAt: 1, trusted: true }],
        loading: false, error: null },
    }, treeByTarget: new Map([['remote', { projectId: 'last-project', collapsedIds: [] }]]) })
    await act(() => root.render(<TooltipProvider><Sidebar onAdd={noop} onAddProject={noop} onEdit={noop}
      onImport={noop} onMobile={noop} onRemoteConnections={noop} onSettings={noop} onConnect={noop}
      onDisconnect={noop} onForgetSecret={noop} onSelect={(id) => useTargets.setState({ selectedId: id })} /></TooltipProvider>))
    const button = (label: string) => [...host.querySelectorAll('button')].find((item) => item.textContent === label)!
    await act(() => button('待处理').click())
    await act(() => button('打开冷缓存会话').click())
    expect(openThread).toHaveBeenCalledExactlyOnceWith('cold', 'codex')
    expect(contexts).toEqual(['remote'])
    await act(() => useProjects.getState().setActiveTarget('remote'))
    expect(useCodex.getState().openingThread?.threadId).toBe('cold')
    expect(useCodex.getState().currentCwd).toBeNull()
  } finally {
    await act(() => root.unmount())
    useCodex.setState(originalCodex, true)
    useTargets.setState(originalTargets, true)
    useProjects.setState(originalProjects, true)
    host.remove()
    vi.unstubAllGlobals()
  }
})
