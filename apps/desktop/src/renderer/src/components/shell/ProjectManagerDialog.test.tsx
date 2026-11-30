// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LOCAL_TARGET, type Project } from '../../../../shared/backendApi'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { TooltipProvider } from '../primitives'
import { ProjectManagerDialog } from './ProjectManagerDialog'

it('项目拖柄没有原生悬停提示，仍可用键盘调整顺序', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalProjects = useProjects.getState()
  const originalTargets = useTargets.getState()
  const first: Project = { id: 'first', targetId: LOCAL_TARGET.id, name: 'First', path: '/first', lastOpenedAt: 0, trusted: true }
  const second: Project = { ...first, id: 'second', name: 'Second', path: '/second' }
  const move = vi.fn()
  useProjects.setState({ byTarget: { [LOCAL_TARGET.id]: { projects: [first, second], loading: false, error: null } }, pinned: [], move })
  useTargets.setState({ targets: [LOCAL_TARGET] })
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)

  try {
    await act(() => root.render(<TooltipProvider><ProjectManagerDialog initialLayout="grouped" onClose={() => {}} /></TooltipProvider>))
    const handle = document.querySelector<HTMLElement>('[role="button"][aria-label="拖动排序 Second"]')!
    expect(handle.hasAttribute('title')).toBe(false)
    expect(handle.getAttribute('aria-keyshortcuts')).toBe('Alt+ArrowUp Alt+ArrowDown')
    await act(() => {
      handle.focus()
      handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true }))
    })
    expect(move).toHaveBeenCalledExactlyOnceWith('second', 'first', 'before')
  } finally {
    await act(() => root.unmount())
    container.remove()
    useProjects.setState(originalProjects)
    useTargets.setState(originalTargets)
    vi.unstubAllGlobals()
  }
})
