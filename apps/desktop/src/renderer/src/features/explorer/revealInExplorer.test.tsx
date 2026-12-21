// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { WorkspaceDock } from '../../components/shell/WorkspaceDock'
import { TooltipProvider } from '../../components/primitives'
import * as backend from '../../lib/backend'
import { useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import { useTargets } from '../../store/targets'
import { useFiles } from '../files'
import { createTab } from '../files/filesModel'
import { useExplorer } from './explorerStore'
import { canRevealInExplorer } from './revealInExplorer'

it('从文件面板打开资源管理器并选中隐藏目录中的文件，已打开时可再次定位', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Element.prototype.scrollIntoView = vi.fn()
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)
  const call = vi.spyOn(backend, 'call').mockImplementation(async (_method, params) => {
    const { method, params: args } = params as { method?: string; params?: { path: string } }
    if (method !== 'fs.list') throw { code: 'not_repo', message: '' }
    return { entries: args!.path === '/repo'
      ? [{ name: '.codex', kind: 'dir' }, { name: 'a.ts', kind: 'file' }]
      : [{ name: 'SKILL.md', kind: 'file' }] } as never
  })
  const states = useTargets.getState().states
  useCodex.setState({ currentTargetId: 'ssh', currentCwd: '/repo' })
  useTargets.setState({ states: { ...states, ssh: { state: 'ready' } as never } })
  useDock.setState({ view: 'chat', tool: null })
  const tab = { ...createTab({ kind: 'file', targetId: 'ssh', path: '/repo/.codex/SKILL.md' }, 'skill'), content: '# hi', status: 'ready' as const }
  useFiles.setState({ tabs: [tab], activeId: tab.id, open: true })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const selected = () => host.querySelector('[role="treeitem"][aria-selected="true"]')?.getAttribute('data-tree-path')
  const button = () => host.querySelector<HTMLButtonElement>('button[aria-label="在资源管理器中定位"]')

  try {
    await act(() => root.render(<TooltipProvider><WorkspaceDock /></TooltipProvider>))
    await vi.waitFor(() => expect(button()).not.toBeNull())
    await act(async () => button()!.click())
    await vi.waitFor(() => expect(selected()).toBe('/repo/.codex/SKILL.md'))
    expect(useDock.getState().tool).toBe('explorer')
    expect(useExplorer.getState().revealRequest).toBeNull()

    await act(async () => host.querySelector<HTMLElement>('[data-tree-path="/repo/.codex"]')!.click())
    expect(selected()).toBe('/repo/.codex')
    await act(async () => button()!.click())
    await vi.waitFor(() => expect(selected()).toBe('/repo/.codex/SKILL.md'))

    expect(canRevealInExplorer('ssh', '/other/a.ts')).toBe(false)
    expect(canRevealInExplorer('local', '/repo/a.ts')).toBe(false)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useFiles.getState().closeAll()
    height.mockRestore()
    call.mockRestore()
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    vi.unstubAllGlobals()
  }
})
