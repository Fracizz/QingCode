// @vitest-environment jsdom
import type { ItemView } from '@qn/codex-client'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { useDock } from '../../store/dock'
import { useFiles } from '../files/filesStore'
import { useGit } from '../git/gitStore'
import { openReview, subscribeOpen, type ReviewFile } from '../workspace/openers'
import { serverCall } from '../workspace/serverCall'
import { TurnDeliveryCard } from './TurnDeliveryCard'
import { TurnReview } from './TurnReview'
import { turnDelivery, type DeliveryView } from './turnDeliveryModel'
import { useReviewSync } from './useReviewSync'

vi.mock('../../lib/shiki', () => ({ highlightTokens: async () => null }))
vi.mock('../workspace/serverCall', () => ({ onServerEvt: vi.fn(), serverCall: vi.fn() }))

const SECTION_HEIGHT = 100
let host: HTMLDivElement
let root: Root
let resize: () => void
const render = (node: ReactNode) => act(() => root.render(<TooltipProvider>{node}</TooltipProvider>))
const button = (label: string) => [...host.querySelectorAll('button')]
  .find((node) => (node.getAttribute('aria-label') ?? node.textContent) === label)!

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const updates = new Set<() => void>()
  resize = () => updates.forEach((update) => update())
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly update: () => void) {}
    observe() { updates.add(this.update) }
    disconnect() { updates.delete(this.update) }
  })
  vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
    return [...host.querySelectorAll('[data-review-file]')].indexOf(this) * SECTION_HEIGHT
  })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  useFiles.setState(useFiles.getInitialState(), true)
  useGit.setState(useGit.getInitialState(), true)
  useDock.setState(useDock.getInitialState(), true)
  vi.restoreAllMocks()
  vi.mocked(serverCall).mockReset()
  vi.unstubAllGlobals()
})

const patch = (text: string) => `@@ -1 +1 @@\n-old\n+${text}`
const section = (path: string) => host.querySelector<HTMLElement>(`[data-review-file="${path}"]`)!
const files: ReviewFile[] = ['a', 'b', 'c'].map((name) => ({ path: `/repo/${name}.ts`, kind: 'update', diff: patch(name) }))
const review = (props: Partial<Parameters<typeof TurnReview>[0]> = {}) =>
  render(<TurnReview targetId="ssh" cwd="/repo" files={files} revision={1} focusRequest="open" {...props} />)

it('打开时停在点击的文件，可前后翻看，高度变化后仍对齐，用户滚动后不再拉回', async () => {
  const scroller = () => section('/repo/b.ts').parentElement!.parentElement!
  const position = () => host.querySelector('.tabular-nums')!.textContent
  await review({ focusPath: '/repo/b.ts' })
  expect(position()).toBe('2/3')
  expect(scroller().scrollTop).toBe(SECTION_HEIGHT)

  // 本轮新改的文件排在最前面，正在看的文件被推下去。
  const more: ReviewFile[] = [{ path: '/repo/new.ts', kind: 'add', diff: '@@ -0,0 +1 @@\n+n' }, ...files]
  await review({ focusPath: '/repo/b.ts', files: more })
  await act(() => resize())
  expect(scroller().scrollTop).toBe(2 * SECTION_HEIGHT)
  expect(position()).toBe('3/4')

  await act(() => button('下一个文件').click())
  expect(position()).toBe('4/4')
  expect(button('下一个文件').disabled).toBe(true)
  await act(() => button('上一个文件').click())
  expect(position()).toBe('3/4')

  await act(() => { scroller().dispatchEvent(new WheelEvent('wheel', { bubbles: true })) })
  scroller().scrollTop = 0
  await act(() => resize())
  expect(scroller().scrollTop).toBe(0)

  await review({ files: more, focusPath: '/repo/c.ts', focusRequest: 'again' })
  expect(position()).toBe('4/4')
  await review({ files: files.slice(0, 2), focusPath: '/repo/c.ts', focusRequest: 'again' })
  expect(position()).toBe('2/2')
})

it('打开别的标签再切回来，位置和布局不变，重新打开时重新定位', async () => {
  const scroller = () => section('/repo/b.ts').parentElement!.parentElement!
  const leave = () => render(null)
  await review({ focusRequest: 'kept' })
  await act(() => button('并排').click())
  await act(() => { scroller().dispatchEvent(new WheelEvent('wheel', { bubbles: true })) })
  scroller().scrollTop = SECTION_HEIGHT + 30
  await leave()
  // 离开期间前面多了一个文件。
  await review({ focusRequest: 'kept', files: [{ path: '/repo/new.ts', diff: patch('n') }, ...files] })
  expect(scroller().scrollTop).toBe(2 * SECTION_HEIGHT + 30)
  expect(button('并排').getAttribute('aria-pressed')).toBe('true')
  await leave()
  await review({ focusRequest: 'kept', files: files.slice(0, 1), focusPath: '/repo/a.ts' })
  expect(section('/repo/a.ts').parentElement!.parentElement!.scrollTop).toBe(0)
  await leave()
  await review({ focusRequest: 'new', focusPath: '/repo/c.ts' })
  expect(scroller().scrollTop).toBe(2 * SECTION_HEIGHT)
})

it('可切换并排和统一布局，宽面板默认并排', async () => {
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600)
  await review()
  expect(host.querySelector('[data-side]')).toBeNull()
  width.mockReturnValue(1_200)
  await act(() => resize())
  expect(button('并排').getAttribute('aria-pressed')).toBe('true')
  expect(host.querySelector('[data-side]')).not.toBeNull()
  await act(() => button('统一').click())
  expect(host.querySelector('[data-side]')).toBeNull()
})

it('没有完整记录的文件读取与 HEAD 的差异，再次改动或刷新时重读，读取失败退回记录到的部分', async () => {
  let text = 'first'
  vi.mocked(serverCall).mockImplementation(async (_target, _method, params) => {
    if ((params as { path: string }).path === '/repo/bad.ts') throw Object.assign(new Error(), { code: 'not_repo' })
    return { diff: patch(text) } as never
  })
  const list = (changes: number): ReviewFile[] => [
    ...files.slice(1, 2), { path: '/repo/cmd.ts', changes }, { path: '/repo/bad.ts', kind: 'update', changes: 2, partialDiff: patch('part') },
  ]
  await review({ files: list(1) })
  expect(vi.mocked(serverCall).mock.calls).toEqual([
    ['ssh', 'git.diff', { cwd: '/repo', path: '/repo/cmd.ts', fromHead: true }],
    ['ssh', 'git.diff', { cwd: '/repo', path: '/repo/bad.ts', fromHead: true }],
  ])
  expect(section('/repo/cmd.ts').textContent).toContain('与 HEAD 对比')
  expect(section('/repo/cmd.ts').textContent).toContain('+first')
  expect(section('/repo/b.ts').textContent).not.toContain('与 HEAD 对比')
  expect(section('/repo/bad.ts').textContent).toContain('当前目录不是 Git 仓库，只显示记录到的部分改动')
  expect(section('/repo/bad.ts').textContent).toContain('+part')

  text = 'second'
  await review({ files: list(2) })
  expect(serverCall).toHaveBeenCalledTimes(3)
  expect(section('/repo/cmd.ts').textContent).toContain('+second')

  text = 'third'
  await review({ files: list(2), revision: 2 })
  expect(serverCall).toHaveBeenCalledTimes(5)
  expect(section('/repo/cmd.ts').textContent).toContain('+third')
})

it('读到差异之前不判断是否在附近，避免尚未撑开的文件一起渲染正文', async () => {
  const seen = new Map<Element, () => void>()
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private readonly update: (entries: { isIntersecting: boolean }[]) => void) {}
    observe(element: Element) { seen.set(element, () => this.update([{ isIntersecting: true }])) }
    disconnect() {}
  })
  const finish = new Map<string, () => void>()
  vi.mocked(serverCall).mockImplementation((_target, _method, params) => new Promise((resolve) => {
    const { path } = params as { path: string }
    finish.set(path, () => resolve({ diff: patch(path) } as never))
  }))
  await review({ files: [{ path: '/repo/one.ts' }, { path: '/repo/two.ts' }] })
  expect(seen.size).toBe(0)

  await act(async () => finish.get('/repo/one.ts')!())
  expect([...seen.keys()]).toEqual([section('/repo/one.ts')])
  expect(section('/repo/one.ts').querySelector('[data-diff-line]')).toBeNull()
  await act(() => seen.get(section('/repo/one.ts'))!())
  expect(section('/repo/one.ts').textContent).toContain('+/repo/one.ts')
})

it('有完整记录的文件又被命令改动时，读到新差异前保留原来的内容', async () => {
  let finish!: (diff: string) => void
  vi.mocked(serverCall).mockImplementation(() => new Promise((resolve) => { finish = (diff) => resolve({ diff } as never) }))
  await review()
  await review({ files: [{ path: '/repo/a.ts', changes: 2 }] })
  expect(section('/repo/a.ts').textContent).toContain('+a')
  expect(section('/repo/a.ts').textContent).not.toContain('与 HEAD 对比')
  await act(async () => finish(patch('head')))
  expect(section('/repo/a.ts').textContent).toContain('+head')
  expect(section('/repo/a.ts').textContent).toContain('与 HEAD 对比')
})

const edit = (id: string, path: string, diff: string, kind = 'update'): ItemView =>
  ({ id, kind: 'fileChange', status: 'completed', changes: [{ path, kind, diff }] })
const viewOf = (turns: ItemView[][]): DeliveryView => ({
  items: turns.flat(), status: 'idle', activeTurnId: null,
  turns: turns.map((items, index) => ({ id: `turn-${index}`, startedAtMs: null, durationMs: null, itemIds: items.map(({ id }) => id) })),
})
const chat = { targetId: 'local', agent: 'codex', threadId: 't' } as const

it('审阅打开后补进同一对话各轮的新改动，切到其他对话时保持不变', async () => {
  const Sync = ({ view, threadId = 't' }: { view: DeliveryView; threadId?: string }) => {
    useReviewSync({ ...chat, threadId }, view, '/repo')
    return null
  }
  const first = edit('one', 'a.ts', patch('a'))
  const second = edit('two', 'b.ts', patch('b'))
  const shown = () => useFiles.getState().tabs[0]?.review?.files.map(({ path, numbered }) => [path, numbered])
  await render(<Sync view={viewOf([[first]])} />)
  expect(useFiles.getState().tabs).toEqual([])

  await act(() => openReview({ targetId: 'local', cwd: '/repo', chat: JSON.stringify(['local', 'codex', 't']), files: [] }))
  expect(shown()).toEqual([['/repo/a.ts', true]])
  await render(<Sync view={viewOf([[first, second]])} />)
  expect(shown()).toEqual([['/repo/b.ts', true], ['/repo/a.ts', true]])

  const third = edit('three', 'c.ts', patch('c'))
  await render(<Sync view={viewOf([[first, second], [third]])} />)
  expect(shown()).toEqual([['/repo/c.ts', true], ['/repo/b.ts', true], ['/repo/a.ts', true]])
  const tab = useFiles.getState().tabs[0]
  await render(<Sync view={viewOf([[edit('one', 'other.ts', patch('x'))]])} threadId="other" />)
  // 内容相同的重复汇总也不产生更新。
  await render(<Sync view={viewOf([[first, { ...second }], [third]])} />)
  expect(useFiles.getState().tabs[0]).toBe(tab)
})

it('交付卡片显示改动类型和行数，有文件缺少记录时不显示合计，点文件打开审阅，点「审阅」进入源代码管理', async () => {
  const open = vi.fn()
  const unsubscribe = subscribeOpen(open)
  const show = (...items: ItemView[]) => {
    const view = viewOf([items])
    return render(<TurnDeliveryCard chat={chat} view={view} delivery={turnDelivery(view, '/repo')} attention={[]} cwd="/repo"
      onAttention={vi.fn()} onQuestion={vi.fn()} />)
  }
  const heading = () => [...host.querySelectorAll('h3')].find((node) => node.textContent?.startsWith('文件改动'))!.parentElement!.textContent
  await show(edit('one', 'a.ts', patch('a')), edit('two', 'b.ts', '@@ -0,0 +1,2 @@\n+1\n+2', 'add'))
  expect(heading()).toBe('文件改动 · 2+3−1审阅')
  expect(Array.from(host.querySelectorAll('li'), (item) => item.textContent)).toEqual(['b.ts新增+2', 'a.ts+1−1'])
  expect(button('审阅 /repo/b.ts 新增 +2')).toBeDefined()
  await act(() => button('审阅 /repo/a.ts 修改 +1 −1').click())
  vi.mocked(serverCall).mockResolvedValue({ root: '/repo', branch: 'main', upstream: null, ahead: 0, behind: 0 } as never)
  await act(async () => button('审阅').click())
  expect(serverCall).toHaveBeenCalledWith('local', 'git.branchStatus', { cwd: '/repo' })
  await vi.waitFor(() => expect(useDock.getState().tool).toBe('git'))
  expect(open).toHaveBeenCalledOnce()
  // 非 Git 目录没有源代码管理可看，仍打开本轮改动。
  vi.mocked(serverCall).mockRejectedValue({ code: 'not_repo', message: '' })
  await act(() => useGit.setState({ repos: {} }))
  await act(async () => button('审阅').click())
  await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2))
  unsubscribe()
  expect(open.mock.calls.map(([request]) => [request.kind, request.path, request.files.length])).toEqual([
    ['review', '/repo/a.ts', 2], ['review', undefined, 2]])

  await show(edit('one', 'a.ts', patch('a')),
    { id: 'cmd', kind: 'command', command: 'echo x > c.ts', output: '', status: 'completed', exitCode: 0 })
  expect(heading()).toBe('文件改动 · 2审阅')
})

it.each(['codex', 'claude', 'pi'] as const)('%s 清单与 Git 核对后补入改动，新增文件直接进入审阅，下一轮重新核对', async (agent) => {
  const address = { ...chat, agent }
  const text = '文件在 `docs/internal/reports/` 下：\n\n- `notes.md`\n- `notes.html`\n- `assets/cli-flow.svg`\n- `unchanged.md`'
  const reply: ItemView = { id: 'answer', kind: 'agent', text, streaming: false }
  const view = viewOf([[reply]])
  const Card = ({ view }: { view: DeliveryView }) => {
    const delivery = useReviewSync(address, view, '/repo', true)
    return <TurnDeliveryCard chat={address} view={view} delivery={delivery} attention={[]} cwd="/repo"
      onAttention={vi.fn()} onQuestion={vi.fn()} />
  }
  const folder = 'docs/internal/reports/'
  vi.mocked(serverCall).mockResolvedValue({ root: '/repo', files: [
    { path: folder + 'notes.md', index: '.', worktree: 'M', conflict: false },
    { path: folder + 'notes.html', index: 'M', worktree: '.', conflict: false },
    { path: folder + 'assets/cli-flow.svg', index: '?', worktree: '?', conflict: false },
    { path: 'unrelated.md', index: 'A', worktree: '.', conflict: false },
  ] } as never)
  const open = vi.fn()
  const stop = subscribeOpen(open)
  try {
    await render(<Card view={view} />)
    expect(serverCall).toHaveBeenCalledExactlyOnceWith('local', 'git.status', { cwd: '/repo' })
    expect(host.textContent).toContain('文件改动 · 3')
    const path = '/repo/' + folder + 'assets/cli-flow.svg'
    await act(() => button('审阅 ' + path + ' 新增').click())
    expect(open.mock.calls[0]![0]).toMatchObject({ kind: 'review', path, files: [
      { path: '/repo/' + folder + 'notes.md', kind: 'update' },
      { path: '/repo/' + folder + 'notes.html', kind: 'update' },
      { path, kind: 'add' },
    ] })
    await render(<Card view={viewOf([[reply], [{ kind: 'user', id: 'next', text }]])} />)
    expect(host.textContent).toContain('文件改动 · 3')
    expect(serverCall).toHaveBeenCalledTimes(2)
  } finally {
    stop()
  }
})
