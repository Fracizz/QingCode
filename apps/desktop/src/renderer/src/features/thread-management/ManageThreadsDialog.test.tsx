// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { Project } from '../../../../shared/backendApi'
import type { ThreadSummary } from '../../lib/threads'
import { useCodex } from '../../store/codex'
import { useTargets } from '../../store/targets'
import { ManageThreadsDialog } from './ManageThreadsDialog'

it('在项目的批量管理里恢复已归档对话，保留失败项供重试', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { listArchivedThreads, refreshThreads, restoreProjectThreads } = useCodex.getState()
  const { states } = useTargets.getState()
  const project: Project = { id: 'work', targetId: 'remote', name: '远程工程', path: '/work', lastOpenedAt: 0, trusted: true }
  const first: ThreadSummary = { id: 'shared', title: 'Codex 对话', agent: 'codex', cwd: project.path, updatedAt: 0, preview: '' }
  const second: ThreadSummary = { ...first, title: 'Claude 对话', agent: 'claude', activity: 'running' }
  const third: ThreadSummary = { ...first, title: 'Pi 对话', agent: 'pi' }
  const list = vi.fn<typeof listArchivedThreads>().mockResolvedValue({ threads: [first, second, third], error: null })
  const restore = vi.fn<typeof restoreProjectThreads>()
    .mockResolvedValueOnce(new Map([['claude:shared', '暂时无法恢复']]))
    .mockResolvedValueOnce(new Map())
  useCodex.setState({ listArchivedThreads: list, refreshThreads: vi.fn(async () => undefined), restoreProjectThreads: restore })
  useTargets.setState({ states: { ...states, remote: { id: 'remote', state: 'ready' } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const dialog = () => document.querySelector('[role="dialog"]')!
  const button = (label: string) => [...dialog().querySelectorAll('button')].find((item) => item.textContent?.trim() === label)!
  const checkbox = (label: string) => [...dialog().querySelectorAll<HTMLButtonElement>('[role="checkbox"]')]
    .find((item) => item.closest('label')?.textContent?.includes(label))!
  try {
    await act(() => root.render(<ManageThreadsDialog project={project} targetName="远端" onClose={vi.fn()} restoreFocus={vi.fn()} />))
    expect(list).not.toHaveBeenCalled()
    await act(() => button('已归档对话').click())
    expect(list).toHaveBeenCalledWith(project.targetId, { cwd: project.path, signal: expect.any(AbortSignal) })
    expect(checkbox('Codex 对话').closest('label')?.querySelector('[data-qn-tip="Codex"] svg')).not.toBeNull()
    expect(checkbox('Claude 对话').closest('label')?.querySelector('[data-qn-tip="Claude"] svg')).not.toBeNull()
    expect(checkbox('Pi 对话').closest('label')?.querySelector('[data-qn-tip="Pi"] img')).not.toBeNull()
    expect(button('批量恢复').disabled).toBe(true)
    await act(() => checkbox('全选已归档对话').click())
    expect(checkbox('Claude 对话').getAttribute('aria-checked')).toBe('true')
    await act(() => button('批量恢复').click())
    expect(restore).toHaveBeenNthCalledWith(1, project.targetId, project.path, [first, second, third])
    expect(checkbox('Codex 对话')).toBeUndefined()
    expect(checkbox('Claude 对话').getAttribute('aria-checked')).toBe('true')
    expect(dialog().textContent).toContain('暂时无法恢复')
    expect(dialog().textContent).toContain('已恢复 2 个对话。')
    await act(() => button('批量恢复').click())
    expect(restore).toHaveBeenNthCalledWith(2, project.targetId, project.path, [second])
    expect(dialog().textContent).toContain('已恢复 3 个对话。')
    expect(dialog().textContent).toContain('暂无已归档对话。')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState({ listArchivedThreads, refreshThreads, restoreProjectThreads })
    useTargets.setState({ states })
    vi.unstubAllGlobals()
  }
})
