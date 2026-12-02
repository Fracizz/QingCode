// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { ManagedGitWorktree } from '@qn/protocol'
import type { Project } from '../../../../shared/backendApi'
import { serverCall } from './serverCall'
import { WorktreeDialog } from './WorktreeDialog'

vi.mock('./serverCall', () => ({ serverCall: vi.fn(), onServerEvt: () => () => undefined }))

it('创建回包丢失时重用同一请求，并用独立工作区准备新对话', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const project: Project = { id: 'project', targetId: 'ssh', path: '/repo', name: 'Demo', trusted: true, lastOpenedAt: 0 }
  let worktree: ManagedGitWorktree | undefined
  const calls = vi.mocked(serverCall)
  calls.mockResolvedValueOnce({ worktrees: [] }).mockRejectedValueOnce(new Error('回包超时'))
    .mockImplementationOnce(async (_targetId, _method, params) => {
      const { id } = params as { id: string }
      worktree = { id, cwd: '/isolated', root: project.path, branch: `qn/${id}`, projectCwd: '/isolated/nested' }
      return worktree
    })
  const onNewDraft = vi.fn().mockResolvedValue(true)
  const onClose = vi.fn()
  try {
    await act(() => root.render(<WorktreeDialog project={project} onClose={onClose} onNewDraft={onNewDraft} />))
    const submit = document.querySelector<HTMLButtonElement>('form button[type="submit"]')!
    expect(submit.disabled).toBe(false)
    await act(() => submit.click())
    expect(document.body.textContent).toContain('回包超时')
    expect(onNewDraft).not.toHaveBeenCalled()
    await act(() => submit.click())
    expect(calls.mock.calls[1]).toEqual(calls.mock.calls[2])
    expect(onNewDraft).toHaveBeenCalledExactlyOnceWith(worktree, undefined)
    expect(onClose).toHaveBeenCalledOnce()
  } finally {
    await act(() => root.unmount())
    host.remove()
    calls.mockReset()
    vi.unstubAllGlobals()
  }
})
