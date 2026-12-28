// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { GitDiffStat, GitFileStatus } from '@qn/protocol'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { GitPanel } from './GitPanel'
import { useGit } from './gitStore'

const { serverCall, openDiff } = vi.hoisted(() => ({ serverCall: vi.fn(), openDiff: vi.fn() }))
vi.mock('../workspace/serverCall', () => ({ onServerEvt: vi.fn(), serverCall }))
vi.mock('../workspace/openers', () => ({ openDiff }))
vi.mock('./CopyGitRemoteButton', () => ({ CopyGitRemoteButton: () => null }))

it('暂存重命名后继续修改，只从未暂存组放弃新路径的修改', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const files = [
    { path: 'new.ts', origPath: 'old.ts', index: 'R', worktree: 'M', conflict: false },
    { path: 'added.ts', index: 'A', worktree: '.', conflict: false },
  ]
  serverCall.mockImplementation(async (_target, method) => {
    if (method === 'git.status') return { root: '/repo', files, supportsDiscardUnstaged: true }
    if (method === 'git.log') return { commits: [] }
    if (method === 'git.branches') return { current: 'main', local: [], remote: [] }
    if (method === 'git.discard') return {}
    throw new Error(method)
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider><GitPanel targetId="local" cwd="/repo" /></TooltipProvider>))
    // 刚打开面板还没填写时不显示校验错误，原因只在提交按钮的悬停提示里。
    expect(host.textContent).not.toContain('请输入提交信息')
    expect(host.querySelector('[data-qn-tip="请输入提交信息"] button')?.hasAttribute('disabled')).toBe(true)
    const buttons = host.querySelectorAll<HTMLButtonElement>('button[aria-label="放弃更改"]')
    expect(buttons).toHaveLength(1)
    expect(buttons[0]!.closest('section')?.textContent).toContain('未暂存')
    const diffs = host.querySelectorAll<HTMLButtonElement>('button[data-qn-tip="old.ts → new.ts\\a 查看差异"]')
    expect(diffs).toHaveLength(2)
    await act(() => diffs[0]!.click())
    await act(() => diffs[1]!.click())
    expect(openDiff).toHaveBeenNthCalledWith(1, expect.objectContaining({ path: '/repo/new.ts', mode: 'staged' }))
    expect(openDiff).toHaveBeenNthCalledWith(2, expect.objectContaining({ path: '/repo/new.ts', mode: 'unstaged' }))
    await act(() => buttons[0]!.click())
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('new.ts')
    expect(dialog.textContent).not.toContain('old.ts')
    const confirm = [...dialog.querySelectorAll('button')].find((button) => button.textContent?.includes('确认放弃'))
    await act(() => confirm!.click())
    expect(serverCall).toHaveBeenCalledWith('local', 'git.discard', {
      cwd: '/repo', paths: ['new.ts'], includeUntracked: false, source: 'index',
    })
  } finally {
    await act(() => root.unmount())
    host.remove()
    useGit.setState({ repos: {} })
    vi.unstubAllGlobals()
  }
})

let host: HTMLElement
let root: ReturnType<typeof createRoot>
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.clear()
  serverCall.mockReset()
  openDiff.mockReset()
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  useGit.setState({ repos: {} })
  vi.unstubAllGlobals()
})

async function renderPanel(files: GitFileStatus[], stats: { staged: GitDiffStat[]; unstaged: GitDiffStat[] }): Promise<void> {
  serverCall.mockImplementation(async (_target, method) => {
    if (method === 'git.status') return { root: '/repo', files, supportsDiscardUnstaged: true, supportsLiteralPaths: true }
    if (method === 'git.log') return { commits: [] }
    if (method === 'git.branches') return { current: 'main', local: [], remote: [] }
    if (method === 'git.diffStat') return stats
    return {}
  })
  await act(() => root.render(<TooltipProvider><GitPanel targetId="local" cwd="/repo" /></TooltipProvider>))
}

const modified = (path: string): GitFileStatus => ({ path, index: '.', worktree: 'M', conflict: false })
const section = (label: string) =>
  [...host.querySelectorAll('section')].find((item) => item.textContent?.startsWith(label))!
const row = (name: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('section button')].find((item) => item.textContent?.endsWith(name))
const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!

it('按目录分组显示文件名和行数，目录可折叠，切到平铺后记住选择', async () => {
  await renderPanel(
    [modified('apps/desktop/src/a.ts'), modified('apps/desktop/src/logo.png'), modified('README.md'),
      { path: 'apps/desktop/src/a.ts.bak', index: 'A', worktree: '.', conflict: false }],
    {
      staged: [{ path: 'apps/desktop/src/a.ts.bak', added: 7, removed: 0 }],
      unstaged: [
        { path: 'apps/desktop/src/a.ts', added: 12, removed: 3 },
        { path: 'apps/desktop/src/logo.png', added: null, removed: null },
        { path: 'README.md', added: 1, removed: 0 },
      ],
    },
  )
  const unstaged = section('未暂存')
  expect(unstaged.firstElementChild!.textContent).toBe('未暂存3+13−3')
  expect(section('已暂存').firstElementChild!.textContent).toBe('已暂存1+7')
  expect(row('a.ts')!.parentElement!.textContent).toBe('Ma.ts+12−3')
  // 透明行数与操作按钮叠放，不能截获鼠标点击。
  for (const path of ['a.ts', 'a.ts.bak']) {
    expect(row(path)!.parentElement!.querySelector('.tabular-nums')?.classList.contains('pointer-events-none')).toBe(true)
  }
  expect(row('logo.png')!.parentElement!.textContent).toBe('Mlogo.png')

  const dir = [...unstaged.querySelectorAll('button')].find((item) => item.textContent === 'apps/desktop/src')!
  expect(dir.getAttribute('aria-expanded')).toBe('true')
  await act(() => dir.click())
  expect(dir.getAttribute('aria-expanded')).toBe('false')
  expect(row('logo.png')).toBeUndefined()
  // 另一分组里的同名目录不受影响。
  expect(row('a.ts.bak')).toBeDefined()
  await act(() => button('全部暂存未暂存').click())
  expect(serverCall).toHaveBeenCalledWith('local', 'git.stage', {
    cwd: '/repo', paths: ['apps/desktop/src/a.ts', 'apps/desktop/src/logo.png', 'README.md'],
  })

  await act(() => button('平铺显示').click())
  expect(row('apps/desktop/src/a.ts')).toBeDefined()
  expect(host.querySelector('section [aria-expanded]')).toBeNull()
  expect(localStorage.getItem('qn-git-view')).toBe('flat')

  await act(() => root.unmount())
  root = createRoot(host)
  await act(() => root.render(<TooltipProvider><GitPanel targetId="local" cwd="/repo" /></TooltipProvider>))
  expect(row('apps/desktop/src/a.ts')).toBeDefined()
  await act(() => button('按目录分组').click())
  expect(row('apps/desktop/src/a.ts')).toBeUndefined()
})

it('按目录分组时仍可从行内暂存、放弃和打开右键菜单', async () => {
  await renderPanel([modified('src/lib/a.ts'), modified('src/b.ts')], { staged: [], unstaged: [] })
  const item = row('a.ts')!.parentElement!
  await act(() => item.querySelector<HTMLButtonElement>('[aria-label="暂存"]')!.click())
  expect(serverCall).toHaveBeenCalledWith('local', 'git.stage', { cwd: '/repo', paths: ['src/lib/a.ts'] })

  await act(() => item.querySelector<HTMLButtonElement>('[aria-label="放弃更改"]')!.click())
  expect(document.querySelector('[role="dialog"]')!.textContent).toContain('src/lib/a.ts')
  await act(() => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
    .find((item) => item.textContent === '取消')!.click())

  await act(() => item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
  const menu = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  await act(() => menu.find((item) => item.textContent?.includes('查看差异'))!.click())
  expect(openDiff).toHaveBeenCalledWith({ targetId: 'local', cwd: '/repo', path: '/repo/src/lib/a.ts', mode: 'unstaged' })
})

it('大量文件分批渲染，折叠目录后不渲染其文件', async () => {
  const files = Array.from({ length: 1_000 }, (_, index) => modified(`dist/${index}.js`))
  await renderPanel([...files, modified('z.ts')], { staged: [], unstaged: [] })
  const rows = () => host.querySelectorAll('section button[data-qn-tip$="查看差异"]').length
  expect(rows()).toBe(199)
  expect(section('未暂存').textContent).toContain('还有 802 个文件')
  await act(() => row('dist')!.click())
  expect(rows()).toBe(1)
  expect(section('未暂存').textContent).not.toContain('继续显示')
})
