// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ProjectSourceCandidate } from '../../../shared/backendApi'
import { useProjects } from '../store/projects'
import { useProjectSources } from '../store/projectSources'
import { ImportProjectSourcesDialog } from './ImportProjectSourcesDialog'

vi.mock('../lib/backend', () => ({ call: vi.fn(async () => []), on: vi.fn(() => () => undefined), onBackendRestart: vi.fn(() => () => undefined) }))

const originalProjects = useProjects.getState()
const originalSources = useProjectSources.getState()
const addLocal = vi.fn()
const onImported = vi.fn()
let host: HTMLDivElement
let root: Root

const candidate = (name: string, extra: Partial<ProjectSourceCandidate> = {}): ProjectSourceCandidate => ({
  path: `/work/${name}`, name, sources: ['codex'], lastUsedAt: 0, isRepo: false, added: false, ...extra,
})

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  addLocal.mockReset()
  onImported.mockReset()
  useProjects.setState({ addLocal })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useProjects.setState(originalProjects, true)
  useProjectSources.setState(originalSources, true)
  vi.unstubAllGlobals()
})

function render(projects: ProjectSourceCandidate[], missing = 0, remote = 0) {
  useProjectSources.setState({ dialogOpen: true, scan: { projects, missing, remote } })
  act(() => root.render(<ImportProjectSourcesDialog onImported={onImported} />))
}

const button = (label: string) => [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === label) as HTMLButtonElement
const checkbox = (name: string) => [...document.querySelectorAll('label')].find((item) => item.textContent?.startsWith(name))!
  .querySelector<HTMLButtonElement>('[role="checkbox"]')!

it('默认勾选 Git 仓库，已添加的项目不可再选，导入后关闭并打开首个项目', async () => {
  render([candidate('repo', { isRepo: true, sources: ['codex', 'cursor'] }), candidate('notes'), candidate('old', { isRepo: true, added: true })], 2, 1)
  expect(checkbox('repo').getAttribute('aria-checked')).toBe('true')
  expect(checkbox('notes').getAttribute('aria-checked')).toBe('false')
  expect(checkbox('old').disabled).toBe(true)
  expect(document.body.textContent).toContain('未列出已不存在的目录：2 个。')
  expect(document.body.textContent).toContain('未列出远程或网络目录：1 个。')

  act(() => checkbox('notes').click())
  const project = { id: 'p' }
  addLocal.mockResolvedValue(project)
  await act(async () => button('导入，暂不信任').click())
  expect(addLocal).toHaveBeenCalledWith([
    { path: '/work/repo', name: 'repo', lastUsedAt: 0 }, { path: '/work/notes', name: 'notes', lastUsedAt: 0 },
  ], false)
  expect(onImported).toHaveBeenCalledWith(project)
  expect(useProjectSources.getState().dialogOpen).toBe(false)
})

it('没有仓库时全部勾选，可全不选；导入失败时保留对话框并显示原因', async () => {
  render([candidate('a'), candidate('b')])
  act(() => button('全不选').click())
  expect(button('导入并信任').disabled).toBe(true)
  act(() => button('全选').click())
  addLocal.mockResolvedValue(null)
  await act(async () => button('导入并信任').click())
  expect(document.body.textContent).toContain('添加项目失败')
  expect(onImported).not.toHaveBeenCalled()
  expect(useProjectSources.getState().dialogOpen).toBe(true)
})

it('没有可导入的项目时只显示说明', () => {
  render([])
  expect(document.body.textContent).toContain('没有找到 Codex 或 Cursor 用过的本机项目。')
  expect(button('导入并信任')).toBeUndefined()
})
