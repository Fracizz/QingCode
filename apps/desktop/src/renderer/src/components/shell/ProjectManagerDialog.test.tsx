// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LOCAL_TARGET, type Project, type SshTarget } from '../../../../shared/backendApi'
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

it('按项目名称或路径查询，切换布局和主机时保留查询条件', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const previousScroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  const originalProjects = useProjects.getState()
  const originalTargets = useTargets.getState()
  const remote: SshTarget = { id: 'remote', name: '开发机', kind: 'ssh', host: '192.168.252.107', username: 'dev', port: 22, auth: { kind: 'agent' } }
  const localProject: Project = { id: 'local-project', targetId: LOCAL_TARGET.id, name: 'QingCode', path: '/work/app', lastOpenedAt: 0, trusted: true }
  const remoteProject: Project = { ...localProject, id: 'remote-project', targetId: remote.id, name: 'Remote app', path: '/srv/qingcode', hidden: true }
  useProjects.setState({ byTarget: {
    [LOCAL_TARGET.id]: { projects: [localProject], loading: false, error: null },
    [remote.id]: { projects: [remoteProject], loading: false, error: null },
  }, pinned: [], mixedOrder: [] })
  useTargets.setState({ targets: [LOCAL_TARGET, remote] })
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const names = () => [...document.querySelectorAll('li [data-qn-tip]')].map((element) => element.textContent)
  const inputText = (input: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }

  try {
    await act(() => root.render(<TooltipProvider><ProjectManagerDialog initialLayout="mixed" onClose={() => {}} /></TooltipProvider>))
    const dialog = document.querySelector('[role="dialog"]')!
    const search = dialog.querySelector<HTMLInputElement>('input[aria-label="搜索项目名称或路径"]')!
    const hostFilter = dialog.querySelector<HTMLButtonElement>('[aria-label="按主机筛选项目"]')!
    await act(() => inputText(search, ' QINGCODE '))
    expect(names()).toEqual(expect.arrayContaining(['QingCode', 'Remote app']))
    await act(() => inputText(search, ' /SRV/ '))
    expect(names()).toContain('Remote app')
    expect(names()).not.toContain('QingCode')

    const grouped = [...dialog.querySelectorAll('button')].find((button) => button.textContent === '按主机分组')!
    await act(() => grouped.click())
    expect(search.value).toBe(' /SRV/ ')
    expect(dialog.querySelector('section[aria-label="本机"]')).toBeNull()
    expect(dialog.querySelector('section[aria-label="开发机"]')?.textContent).toContain('Remote app')

    await act(() => hostFilter.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })))
    const options = [...document.querySelectorAll('[role="option"]')]
    const remoteOption = options.find((option) => option.textContent?.includes(remote.host))!
    const label = [...remoteOption.querySelectorAll('span')].find((span) => span.children.length === 2 && span.lastElementChild?.textContent === remote.host)!
    expect([...label.children].map((element) => element.textContent)).toEqual([remote.name, remote.host])
    expect([...label.children].every((element) => element.classList.contains('block'))).toBe(true)
    const localOption = options.find((option) => option.textContent === '本机')!
    await act(() => localOption.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    expect(dialog.textContent).toContain('没有匹配结果')
    await act(() => dialog.querySelector<HTMLButtonElement>('[aria-label="清空搜索"]')!.click())
    expect(names()).toContain('QingCode')
    expect(names()).not.toContain('Remote app')
    expect(document.activeElement).toBe(search)
  } finally {
    await act(() => root.unmount())
    container.remove()
    useProjects.setState(originalProjects)
    useTargets.setState(originalTargets)
    if (previousScroll) Object.defineProperty(Element.prototype, 'scrollIntoView', previousScroll)
    else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    vi.unstubAllGlobals()
  }
})
