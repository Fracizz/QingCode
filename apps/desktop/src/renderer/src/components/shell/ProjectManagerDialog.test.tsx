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

it('批量管理只处理筛选后可见的勾选项目，支持 Shift 连选、二次确认和失败重试', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const originalProjects = useProjects.getState()
  const originalTargets = useTargets.getState()
  const projects = ['Alpha', 'Beta', 'Gamma', 'Delta'].map((name): Project => (
    { id: name, targetId: LOCAL_TARGET.id, name, path: `/${name}`, lastOpenedAt: 0, trusted: true, ...(name === 'Delta' ? { hidden: true } : {}) }
  ))
  const setHiddenMany = vi.fn(async () => new Map<string, string>())
  const removeMany = vi.fn(async (ids: readonly string[]) => new Map(ids.includes('Beta') ? [['Beta', '主机未连接']] : []))
  useProjects.setState({
    byTarget: { [LOCAL_TARGET.id]: { projects, loading: false, error: null } }, pinned: [], mixedOrder: [], setHiddenMany, removeMany,
  })
  useTargets.setState({ targets: [LOCAL_TARGET] })
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const button = (text: string) => [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === text)!
  const box = (name: string) => [...document.querySelectorAll('li')].find((item) => item.textContent?.includes(name))!
    .querySelector<HTMLButtonElement>('[role="checkbox"]')!
  const checked = () => [...document.querySelectorAll('li')].filter((item) => item.querySelector('[aria-checked="true"]'))
    .map((item) => item.querySelector('[data-qn-tip]')?.textContent)
  const click = (element: Element, shiftKey = false) =>
    act(async () => { element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey })) })
  const search = async (value: string) => act(() => {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="搜索项目名称或路径"]')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })

  try {
    await act(() => root.render(<TooltipProvider><ProjectManagerDialog initialLayout="grouped" onClose={() => {}} /></TooltipProvider>))
    expect(document.querySelector('li [role="checkbox"]')).toBeNull()
    await click(button('批量管理'))
    expect(document.querySelector('[aria-label^="拖动排序"]')).toBeNull()
    expect(document.querySelector('li')?.draggable).toBe(false)
    expect(button('隐藏').disabled && button('取消隐藏').disabled && button('删除').disabled).toBe(true)

    await click(box('Alpha'))
    await click(box('Gamma'), true)
    expect(checked()).toEqual(['Alpha', 'Beta', 'Gamma'])
    expect(button('取消隐藏').disabled).toBe(true)

    // 搜索后不可见的勾选项目不参与操作。
    await search('alpha')
    await click(button('隐藏'))
    expect(setHiddenMany).toHaveBeenCalledExactlyOnceWith([projects[0]], true)
    expect(document.querySelector('[role="status"]')?.textContent).toBe('已隐藏 1 个项目。')
    await search('')
    expect(checked()).toEqual(['Beta', 'Gamma'])

    // 确认期间改动勾选需要重新确认。
    await click(button('删除'))
    expect(removeMany).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(button('取消'))
    await click(box('Delta'))
    expect(button('确认删除 3 个项目')).toBeUndefined()
    await click(button('删除'))
    await click(button('确认删除 3 个项目'))
    expect(removeMany).toHaveBeenCalledExactlyOnceWith(['Beta', 'Gamma', 'Delta'])
    expect(checked()).toEqual(['Beta'])
    expect([...document.querySelectorAll('li')].find((item) => item.textContent?.includes('Beta'))?.textContent).toContain('主机未连接')
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('1 个项目处理失败')

    await click(button('退出批量管理'))
    expect(document.querySelector('li [role="checkbox"]')).toBeNull()
    await click(button('批量管理'))
    expect(checked()).toEqual([])
  } finally {
    await act(() => root.unmount())
    container.remove()
    useProjects.setState(originalProjects)
    useTargets.setState(originalTargets)
    vi.unstubAllGlobals()
  }
})
