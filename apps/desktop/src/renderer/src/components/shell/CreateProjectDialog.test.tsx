// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOCAL_TARGET, type Project } from '../../../../shared/backendApi'
import { useProjects } from '../../store/projects'
import { CreateProjectDialog } from './CreateProjectDialog'
import type { TargetActions } from './TargetSwitcher'

vi.mock('../../lib/backend', () => ({ call: vi.fn(async () => []), on: vi.fn(() => () => undefined), onBackendRestart: vi.fn(() => () => undefined) }))

let host: HTMLDivElement
let root: Root
const originalProjects = useProjects.getState()

const project = (id: string, path: string, extra: Partial<Project> = {}): Project => ({
  id, targetId: LOCAL_TARGET.id, name: id, path, lastOpenedAt: 0, trusted: true, ...extra,
})

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  useProjects.setState({
    byTarget: {
      [LOCAL_TARGET.id]: {
        loading: false,
        error: null,
        projects: [
          project('next', 'D:\\code\\qingcode-next'),
          project('orca', 'D:\\code\\orca'),
          project('tools', 'E:\\tools'),
          project('old', 'D:\\code', { group: true }),
          project('hidden', 'D:\\code\\hidden', { hidden: true }),
        ],
      },
    },
  })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  useProjects.setState(originalProjects, true)
  vi.unstubAllGlobals()
})

const actions = { onSelect: vi.fn(), onConnect: vi.fn(), onDisconnect: vi.fn(), onAdd: vi.fn(), onEdit: vi.fn(), onForgetSecret: vi.fn() } as unknown as TargetActions

function render(initialMembers?: string[]) {
  const onCreateGroup = vi.fn()
  act(() => root.render(
    <CreateProjectDialog
      target={LOCAL_TARGET}
      path=""
      initialMode="group"
      initialMembers={initialMembers}
      saving={false}
      error={null}
      actions={actions}
      folderButtonRef={{ current: null }}
      onChangeHost={() => undefined}
      onBrowse={() => undefined}
      onCreate={() => undefined}
      onCreateGroup={onCreateGroup}
      onClose={() => undefined}
      onCloseAutoFocus={() => undefined}
    />,
  ))
  return onCreateGroup
}

const button = (label: string) => [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === label) as HTMLButtonElement
const checkbox = (name: string) => [...document.querySelectorAll('label')].find((item) => item.textContent?.startsWith(name))!
  .querySelector<HTMLButtonElement>('button[role="checkbox"]')!

describe('用已有项目创建项目组', () => {
  it('只列出可见的普通项目，选够两个后以公共上级目录创建', () => {
    const onCreateGroup = render(['D:\\code\\qingcode-next'])
    const labels = [...document.querySelectorAll('label')].map((item) => item.textContent)
    expect(labels.some((text) => text?.startsWith('old'))).toBe(false)
    expect(labels.some((text) => text?.startsWith('hidden'))).toBe(false)
    expect(checkbox('next').getAttribute('aria-checked')).toBe('true')
    expect(button('创建项目组').disabled).toBe(true)
    expect(document.body.textContent).toContain('至少选择两个项目。')
    expect(document.querySelector('[role="status"]')?.textContent).toBe('已选 1 项')

    act(() => checkbox('orca').closest('label')!.click())
    expect(document.querySelector('[role="status"]')?.textContent).toBe('已选 2 项')
    const directoryLabel = [...document.querySelectorAll('p')].find((item) => item.textContent === '项目组文件夹')
    expect(directoryLabel?.nextElementSibling?.textContent).toBe('D:\\code')
    expect(button('创建项目组').disabled).toBe(false)
    act(() => button('创建项目组').click())
    expect(onCreateGroup).toHaveBeenCalledWith(LOCAL_TARGET.id, 'D:\\code', ['D:\\code\\qingcode-next', 'D:\\code\\orca'], undefined)
  })

  it('跨盘符的项目不能组成项目组', () => {
    render(['D:\\code\\orca'])
    act(() => checkbox('tools').click())
    expect(document.body.textContent).toContain('没有公共的上级目录')
    expect(button('创建项目组').disabled).toBe(true)
  })

  it('项目列表读取中不显示项目不足的提示', () => {
    useProjects.setState({
      byTarget: { [LOCAL_TARGET.id]: { loading: true, error: null, projects: [] } },
    })
    render()
    expect(document.querySelector('[role="status"]')?.textContent).toBe('正在加载项目…')

    act(() => useProjects.setState({
      byTarget: { [LOCAL_TARGET.id]: { loading: false, error: null, projects: [] } },
    }))
    expect(document.body.textContent).toContain('这台主机上至少要有两个已添加的项目，才能创建项目组。')
  })
})
