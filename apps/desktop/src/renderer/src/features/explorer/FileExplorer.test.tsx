// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import * as backend from '../../lib/backend'
import { useGit } from '../git/gitStore'
import { useSettings } from '../settings/settingsStore'
import { FileExplorer } from './FileExplorer'
import { useExplorer } from './explorerStore'

it('切换文件与差异字号时同步更新文件树虚拟行、键盘滚动和行内重命名', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const list = vi.spyOn(backend, 'call').mockImplementation(async (_method, params) => {
    if ((params as { method?: string }).method !== 'fs.list') throw { code: 'not_repo', message: '' }
    return {
      entries: Array.from({ length: 30 }, (_, index) => ({
        name: `file-${String(index).padStart(2, '0')}.txt`,
        kind: 'file',
      })),
    } as never
  })
  const { settings } = useSettings.getState()
  const { scopes, watchRevision } = useExplorer.getState()
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(72)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(
      <TooltipProvider><FileExplorer targetId="local" root="/project" /></TooltipProvider>,
    ))
    const tree = host.querySelector<HTMLDivElement>('[role="tree"]')!
    const row = (index: number) => tree.querySelectorAll<HTMLDivElement>('[role="treeitem"]')[index]!
    expect(tree.style.fontSize).toBe('13px')
    expect(row(1).style.top).toBe('24px')
    expect(tree.firstElementChild).toHaveProperty('style.height', '720px')

    await act(() => useSettings.setState({ settings: {
      ...settings, general: { ...settings.general, editorFontSize: 24 },
    } }))
    expect(tree.style.fontSize).toBe('24px')
    expect(row(1).style.top).toBe('38px')
    expect(tree.firstElementChild).toHaveProperty('style.height', '1140px')
    await act(() => tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    expect(tree.scrollTop).toBe(4)
    expect(tree.getAttribute('aria-activedescendant')).toBe(row(1).id)

    await act(() => row(1).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    const rename = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((item) => item.textContent === '重命名')!
    await act(() => rename.click())
    const input = tree.querySelector('input')!
    expect(input.value).toBe('file-01.txt')
    expect(input.style.fontSize).toBe('24px')
    expect(Number.parseFloat(input.style.height)).toBeGreaterThan(Number.parseFloat(input.style.lineHeight))
  } finally {
    await act(() => root.unmount())
    host.remove()
    useSettings.setState({ settings })
    useExplorer.setState({ scopes, watchRevision })
    list.mockRestore()
    height.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('用颜色、字母和圆点标出 Git 改动，提示包含状态说明', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { scopes, watchRevision } = useExplorer.getState()
  const { repos } = useGit.getState()
  const call = vi.spyOn(backend, 'call').mockImplementation(async (_method, params) => {
    switch ((params as { method?: string }).method) {
      case 'fs.list':
        return { entries: [{ name: 'src', kind: 'dir' }, { name: 'edit.sh', kind: 'file' },
          { name: 'new.sh', kind: 'file' }, { name: 'same.sh', kind: 'file' }] } as never
      case 'git.status':
        return { root: '/marked', branch: 'main', head: 'abc', ahead: 0, behind: 0, files: [
          { path: 'edit.sh', index: '.', worktree: 'M', conflict: false },
          { path: 'new.sh', index: '?', worktree: '?', conflict: false },
          { path: 'src/gone.ts', index: '.', worktree: 'D', conflict: false },
        ] } as never
      default:
        return { current: 'main', local: [], remote: [] } as never
    }
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(
      <TooltipProvider><FileExplorer targetId="local" root="/marked" /></TooltipProvider>,
    ))
    const mark = (name: string) => {
      const row = host.querySelector(`[data-tree-path="/marked/${name}"]`)!
      const badge = row.querySelector('[data-git-status]')
      return [badge?.getAttribute('data-git-status'), badge?.textContent, row.getAttribute('data-qn-tip')]
    }
    expect(mark('edit.sh')).toEqual(['M', 'M', '/marked/edit.sh · 修改'])
    expect(mark('new.sh')).toEqual(['?', '?', '/marked/new.sh · 未跟踪'])
    expect(mark('src')).toEqual(['folder', '', '/marked/src · 包含更改'])
    expect(mark('same.sh')).toEqual([undefined, undefined, '/marked/same.sh'])
    const name = [...host.querySelectorAll('[data-tree-path="/marked/edit.sh"] span')].find((item) => item.textContent === 'edit.sh')
    expect(name?.className).toContain('text-qn-git-warn')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useExplorer.setState({ scopes, watchRevision })
    useGit.setState({ repos })
    call.mockRestore()
    vi.unstubAllGlobals()
  }
})
