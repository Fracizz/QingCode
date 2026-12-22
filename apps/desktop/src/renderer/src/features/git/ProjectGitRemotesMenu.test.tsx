// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Project } from '../../../../shared/backendApi'
import { Menu, MenuContent } from '../../components/primitives'
import { ProjectGitRemotesMenu } from './ProjectGitRemotesMenu'

const { serverCall, copyText } = vi.hoisted(() => ({ serverCall: vi.fn(), copyText: vi.fn() }))
vi.mock('../workspace/serverCall', () => ({ serverCall, onServerEvt: vi.fn() }))
vi.mock('../../lib/clipboard', () => ({ copyText }))

const project: Project = { id: 'p', targetId: 'remote', name: '主项目', path: '/work/app', lastOpenedAt: 0, trusted: true }
let root: ReturnType<typeof createRoot>
let host: HTMLDivElement

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  copyText.mockResolvedValue(true)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

/** remotes 未列出的目录按非仓库处理，repos 是各目录的扫描结果。 */
function mockTarget(remotes: Record<string, [string, string][]>, repos: Record<string, string[]> = {}) {
  serverCall.mockImplementation(async (_target: string, method: string, params: { cwd: string; path: string }) => {
    if (method === 'fs.findRepos') {
      return { path: params.path, isRepo: false, truncated: false,
        repos: (repos[params.path] ?? []).map((path) => ({ path, name: path.split('/').pop(), depth: 1 })) }
    }
    const found = remotes[params.cwd]
    if (!found) throw Object.assign(new Error('not a repo'), { code: 'not_repo' })
    return { remotes: found.map(([name, url]) => ({ name, url })) }
  })
}

async function open(value: Project = project, members: Project[] = []) {
  await act(() => root.render(<Menu open><MenuContent>
    <ProjectGitRemotesMenu project={value} members={members} disabled={false} />
  </MenuContent></Menu>))
  await act(async () => {
    document.querySelector<HTMLElement>('[role="menuitem"]')!.click()
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
}
const submenu = () => [...document.querySelectorAll<HTMLElement>('[role="menu"]')].at(-1)!
const items = () => [...submenu().querySelectorAll<HTMLElement>('[role="menuitem"]')]
const groups = () => [...submenu().querySelectorAll('[role="group"]')].map((group) => group.getAttribute('aria-label'))

it('一个仓库配置多个远端时逐项列出，点击复制所选地址', async () => {
  mockTarget({ '/work/app': [['origin', 'https://a.invalid/app.git'], ['origin', 'https://b.invalid/app.git'], ['gitee', 'git@c.invalid:app.git']] })
  await open()
  expect(items().map((item) => item.textContent)).toEqual([
    'originhttps://a.invalid/app.git', 'originhttps://b.invalid/app.git', 'giteegit@c.invalid:app.git',
  ])
  expect(submenu().textContent).not.toContain('主项目')
  await act(() => items()[2]!.click())
  expect(copyText).toHaveBeenCalledExactlyOnceWith('git@c.invalid:app.git')
})

it('按仓库分组列出成员、附加目录和内部仓库，相同目录只读一次', async () => {
  mockTarget({
    '/work/app/web': [['origin', 'https://a.invalid/web.git']],
    '/work/app/libs/api': [['origin', 'https://a.invalid/api.git']],
    '/srv/shared': [],
  }, { '/work/app': ['/work/app/web', '/work/app/libs/api'] })
  await open({ ...project, group: true, extraDirs: ['/srv/shared'] },
    [{ ...project, id: 'web', name: '前端', path: '/work/app/web', groupId: 'p' }])
  expect(groups()).toEqual(['前端', 'shared', 'libs/api'])
  expect(items()).toHaveLength(2)
  expect(submenu().textContent).toContain('未配置远端地址')
  expect(serverCall.mock.calls.filter(([, method, params]) => method === 'git.remotes' && params.cwd === '/work/app/web')).toHaveLength(1)
})

it('没有仓库时说明原因，读取失败时显示错误', async () => {
  mockTarget({})
  await open()
  expect(submenu().textContent).toBe('此项目中没有 Git 仓库')
  await act(() => root.render(null))
  serverCall.mockRejectedValue(Object.assign(new Error('x'), { code: 'git_missing' }))
  await open()
  expect(submenu().textContent).toContain('未找到 git')
})
