// @vitest-environment jsdom
import { EditorView } from '@codemirror/view'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { repoKey } from '../git/gitModel'
import { useGit } from '../git/gitStore'
import { serverCall } from '../workspace/serverCall'
import { MergeEditor } from './editor/MergeEditor'
import { FilePane } from './FilePane'
import { createTab, type Tab } from './filesModel'
import { useFiles } from './filesStore'

vi.mock('../workspace/serverCall', () => ({ onServerEvt: vi.fn(), serverCall: vi.fn() }))

const initialGit = useGit.getState()
const path = '/repo/src/a.ts'
let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
let show: () => Promise<{ content: string; binary: boolean; exists: boolean }>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  Element.prototype.scrollIntoView = vi.fn()
  // jsdom 不做排版，CodeMirror 测量文字时需要 Range 的几何接口。
  Range.prototype.getClientRects = () => document.body.getClientRects()
  Range.prototype.getBoundingClientRect = () => new DOMRect()
  vi.mocked(serverCall).mockImplementation((async (_target: string, method: string) => {
    if (method === 'git.show') return show()
    if (method === 'git.diff') return { diff: '', truncated: false }
    throw new Error(method)
  }) as unknown as typeof serverCall)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  useFiles.getState().closeAll()
  useGit.setState(initialGit, true)
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  Reflect.deleteProperty(Range.prototype, 'getClientRects')
  Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const head = (content: string) => { show = async () => ({ content, binary: false, exists: true }) }
const marks = () => [...host.querySelectorAll<HTMLElement>('.cm-qn-change')].map((mark) => mark.dataset.qnTip)
const shows = () => vi.mocked(serverCall).mock.calls.filter(([, method]) => method === 'git.show').length
const editor = () => EditorView.findFromDOM(host.querySelector<HTMLElement>('.cm-editor')!)!
async function open(content: string, patch: Partial<Tab> = {}): Promise<void> {
  const tab = { ...createTab({ kind: 'file', targetId: 'local', path }, 'a'), content, savedText: content, status: 'ready' as const, ...patch }
  await act(async () => useFiles.setState({ tabs: [tab], activeId: tab.id, open: true }))
  await act(async () => root.render(<TooltipProvider><FilePane /></TooltipProvider>))
}

it('标出相对 HEAD 的新增、修改和删除，编辑停顿后重算，点击打开与 HEAD 的差异', async () => {
  head('\uFEFFfirst\r\nsecond\r\nthird\r\nfourth\r\nfifth\r\n')
  await open('first\n2\nthird\nfourth\nx\ny\n')
  expect(serverCall).toHaveBeenCalledWith('local', 'git.show', { cwd: '/repo/src', path })
  expect(marks()).toEqual(['修改 1 行，点击查看差异', ...Array(2).fill('修改 2 行，点击查看差异')])

  await act(() => editor().dispatch({ changes: { from: 0, insert: 'new\n' } }))
  expect(marks()).toHaveLength(3)
  await act(() => vi.advanceTimersByTime(300))
  expect(marks()[0]).toBe('新增 1 行，点击查看差异')
  expect(marks()).toHaveLength(4)
  await act(() => editor().dispatch({ changes: { from: 0, to: editor().state.doc.length, insert: 'first\nsecond\nfifth\n' } }))
  await act(() => vi.advanceTimersByTime(300))
  expect(marks()).toEqual(['删除 2 行，点击查看差异'])

  await act(async () => host.querySelector<HTMLElement>('.cm-qn-change')!.click())
  expect(useFiles.getState().tabs.at(-1)).toMatchObject({ kind: 'diff', mode: 'worktree', path, cwd: '/repo/src' })
})

it.each([
  ['新文件', async () => ({ content: '', binary: false, exists: false })],
  ['二进制', async () => ({ content: '', binary: true, exists: true })],
  ['LFS 文件', async () => ({ content: 'version https://git-lfs.github.com/spec/v1\noid sha256:0\nsize 2\n', binary: false, exists: true })],
  ['非 Git 仓库', async () => { throw Object.assign(new Error(), { code: 'not_repo' }) }],
  ['没有 git', async () => { throw Object.assign(new Error(), { code: 'git_missing' }) }],
  ['旧 daemon', async () => { throw Object.assign(new Error(), { code: 'unknown_method' }) }],
] as [string, typeof show][])('%s时没有标记，也不报错', async (_name, result) => {
  show = result
  await open('a\n')
  expect(shows()).toBe(1)
  expect(marks()).toEqual([])
  expect(host.querySelector('.cm-qn-change-gutter')).not.toBeNull()
  expect(useFiles.getState().tabs[0]).toMatchObject({ status: 'ready' })
  expect(useFiles.getState().tabs[0]?.error).toBeUndefined()
})

it('提交、回到前台和重新加载后刷新基准，未完整加载的文件不读取', async () => {
  const commit = (hash: string) => act(async () => useGit.setState({ repos: {
    [repoKey('local', '/repo')]: { status: { head: hash } } as never,
    [repoKey('local', '/other')]: { status: { head: hash } } as never,
  } }))
  head('a\n')
  await commit('1')
  await open('b\n')
  expect(marks()).toHaveLength(1)
  head('b\n')
  await commit('2')
  expect(marks()).toEqual([])

  head('c\n')
  await act(async () => window.dispatchEvent(new Event('focus')))
  expect(marks()).toHaveLength(1)
  head('b\n')
  await act(async () => useFiles.setState(({ tabs }) => ({ tabs: tabs.map((tab) => ({ ...tab, revision: tab.revision + 1 })) })))
  expect(marks()).toEqual([])

  const before = shows()
  await act(async () => useGit.setState(({ repos }) => ({ repos: {
    ...repos, [repoKey('local', '/other')]: { status: { head: '3' } } as never, [repoKey('ssh', '/repo')]: { status: { head: '3' } } as never,
  } })))
  expect(shows()).toBe(before)
  head('c\n')
  await open('b\n', { truncated: true })
  await act(async () => window.dispatchEvent(new Event('focus')))
  expect(shows()).toBe(before)
  expect(marks()).toEqual([])
})

it.each([
  ['项目仓库里的文件沿用项目目录', { path: 'src/a.ts' }, '/repo'],
  ['子模块里的文件按所在目录查找仓库', { path: 'src' }, '/repo/src'],
  ['未跟踪的嵌套仓库按所在目录查找仓库', { path: 'src/' }, '/repo/src'],
])('点击标记：%s', async (_name, file, cwd) => {
  useGit.setState({ repos: { [repoKey('local', '/repo')]: { status: { root: '/repo', head: '1', files: [file] } } as never } })
  head('a\n')
  await open('b\n')
  await act(async () => root.render(<TooltipProvider><FilePane scope={{ targetId: 'local', cwd: '/repo' }} /></TooltipProvider>))
  await act(async () => host.querySelector<HTMLElement>('.cm-qn-change')!.click())
  expect(useFiles.getState().tabs.at(-1)).toMatchObject({ kind: 'diff', mode: 'worktree', path, cwd })
})

it('合并视图没有改动标记列', async () => {
  await act(async () => root.render(<MergeEditor original="a" modified="b" path="/repo/a.txt" layout="side" />))
  expect(host.querySelectorAll('.cm-editor')).toHaveLength(2)
  expect(host.querySelector('.cm-qn-change-gutter')).toBeNull()
})
