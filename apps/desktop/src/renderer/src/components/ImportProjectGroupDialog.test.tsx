// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FsRepoScan } from '@qn/protocol'
import type { Project } from '../../../shared/backendApi'
import { ImportProjectGroupDialog, relativeRepoPath, type ProjectImportChoice } from './ImportProjectGroupDialog'

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
})

const scan: FsRepoScan = {
  path: '/work',
  isRepo: false,
  truncated: false,
  repos: [
    { path: '/work/api', name: 'api', depth: 1 },
    { path: '/work/web', name: 'web', depth: 1 },
  ],
}

function render(regroup = false, projects: Project[] = [], input = scan) {
  const onChoose = vi.fn<(choice: ProjectImportChoice) => void>()
  act(() => root.render(<ImportProjectGroupDialog scan={input} projects={projects} regroup={regroup} onChoose={onChoose} onClose={() => undefined} />))
  return onChoose
}

const button = (name: string) =>
  [...document.querySelectorAll('button')].find((item) => item.textContent === name) as HTMLButtonElement

describe('导入项目组对话框', () => {
  it('默认作为项目组导入全部仓库，取消勾选后只带所选仓库', () => {
    const onChoose = render()
    act(() => button('暂不信任').click())
    expect(onChoose).toHaveBeenLastCalledWith({ mode: 'group', trusted: false, memberPaths: ['/work/api', '/work/web'] })

    act(() => (document.querySelector('[role="checkbox"]') as HTMLButtonElement).click())
    act(() => button('信任').click())
    expect(onChoose).toHaveBeenLastCalledWith({ mode: 'group', trusted: true, memberPaths: ['/work/web'] })
  })

  it('全部取消勾选时不能确认，只添加此目录时不需要仓库', () => {
    const onChoose = render()
    for (const box of document.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')) act(() => box.click())
    expect(button('信任').disabled).toBe(true)
    act(() => button('只添加此目录').click())
    expect(document.querySelector('[role="checkbox"]')).toBeNull()
    act(() => button('信任').click())
    expect(onChoose).toHaveBeenLastCalledWith({ mode: 'folder', trusted: true, memberPaths: [] })
  })

  it('分别添加时带上所选仓库；已有项目组只显示仓库列表', () => {
    const onChoose = render()
    act(() => button('分别添加').click())
    act(() => button('信任').click())
    expect(onChoose).toHaveBeenLastCalledWith({ mode: 'separate', trusted: true, memberPaths: ['/work/api', '/work/web'] })

    act(() => root.render(<></>))
    render(true)
    expect(button('作为项目组')).toBeUndefined()
    expect(document.body.textContent).toContain('更新项目组')
  })

  const project = (id: string, path: string, extra: Partial<Project> = {}): Project =>
    ({ id, targetId: 'host', name: id, path, lastOpenedAt: 1, trusted: true, ...extra })

  it('已添加的项目默认不勾选，直接确认只分别添加新仓库，不建项目组', () => {
    const onChoose = render(false, [project('api', '/work/api')])
    expect(document.body.textContent).toContain('已添加')
    act(() => button('信任').click())
    expect(onChoose).toHaveBeenLastCalledWith({ mode: 'separate', trusted: true, memberPaths: ['/work/web'] })
  })

  it('全部仓库都已添加时不能直接确认，勾选后才移入项目组', () => {
    const onChoose = render(false, [project('api', '/work/api'), project('web', '/work/web')])
    expect(button('信任').disabled).toBe(true)
    act(() => button('作为项目组').click())
    expect(button('信任').disabled).toBe(true)
    act(() => (document.querySelector('[role="checkbox"]') as HTMLButtonElement).click())
    act(() => button('信任').click())
    expect(onChoose).toHaveBeenLastCalledWith({ mode: 'group', trusted: true, memberPaths: ['/work/api'] })
  })

  it('更新项目组时保留组内成员，不默认带入组外项目', () => {
    const onChoose = render(true, [
      project('group', '/work', { group: true }), project('api', '/work/api', { groupId: 'group' }), project('web', '/work/web'),
    ])
    act(() => button('信任').click())
    expect(onChoose).toHaveBeenLastCalledWith({ mode: 'group', trusted: true, memberPaths: ['/work/api'] })
  })

  it('Windows 路径写法不同也能认出已添加的项目，并沿用原路径', () => {
    const onChoose = render(false, [project('api', '/D:/code/api')], {
      path: 'D:\\code', isRepo: false, truncated: false,
      repos: [{ path: 'D:\\code\\api', name: 'api', depth: 1 }, { path: 'D:\\code\\web', name: 'web', depth: 1 }],
    })
    act(() => button('作为项目组').click())
    act(() => (document.querySelector('[role="checkbox"]') as HTMLButtonElement).click())
    act(() => button('信任').click())
    expect(onChoose).toHaveBeenLastCalledWith({ mode: 'group', trusted: true, memberPaths: ['/D:/code/api', 'D:\\code\\web'] })
  })

  it('显示父目录内的相对路径', () => {
    expect(relativeRepoPath('/work/', '/work/services/billing')).toBe('services/billing')
    expect(relativeRepoPath('D:\\work', 'D:\\work\\api')).toBe('api')
    expect(relativeRepoPath('/work', '/other')).toBe('/other')
  })
})
