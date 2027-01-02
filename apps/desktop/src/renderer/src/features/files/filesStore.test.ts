import { beforeEach, expect, it, vi } from 'vitest'
import { call } from '../../lib/backend'
import { useDock } from '../../store/dock'
import { openDiff, openFile } from '../workspace/openers'
import { onServerEvt, serverCall } from '../workspace/serverCall'
import { loadDiffSides } from './diffSides'
import { parseFileHref } from './fileLinks'
import { getFileWatchPaths, useFiles } from './filesStore'

vi.mock('../../lib/backend', async (original) => ({
  ...await original<typeof import('../../lib/backend')>(),
  call: vi.fn(),
}))

vi.mock('../workspace/serverCall', () => ({
  onServerEvt: vi.fn(),
  serverCall: vi.fn(),
}))

// 模块加载时登记一次，先取出回调，避免被后续清理 mock 影响。
const fileChanged = vi.mocked(onServerEvt).mock.calls.find(([event]) => event === 'fs.changed')![1] as (targetId: string, payload: unknown) => void

beforeEach(() => {
  useFiles.getState().closeAll()
  useFiles.getState().setOpen(false)
  useDock.getState().setView('files')
  vi.mocked(serverCall).mockResolvedValue({
    path: '/repo/README.md', content: 'abc', length: 3, size: 3, offset: 0,
    mtimeMs: 1, encoding: 'utf8', binary: false, truncated: false,
  })
})

it('聊天里的 ~/ 文件按目标主目录读取和监听，重开复用绝对路径标签和草稿', async () => {
  const targetId = 'ssh'
  const path = '/home/alice/.claude/CLAUDE.md'
  const link = parseFileHref('~/.claude/CLAUDE.md:8:3', '/repo')!
  vi.mocked(call).mockResolvedValue({ path: '/home/alice' })
  const rpc = vi.mocked(serverCall).mockClear()
  openFile({ targetId, ...link, searchWorktrees: true })
  expect(getFileWatchPaths(targetId)).toEqual([])
  expect(call).toHaveBeenCalledWith('server.req', { targetId, method: 'fs.home', params: {} })
  await vi.waitFor(() => expect(useFiles.getState().tabs[0]?.status).toBe('ready'))
  const tab = useFiles.getState().tabs[0]!
  expect(tab).toMatchObject({ path, cwd: '/home/alice/.claude', line: 8, column: 3, view: 'preview' })
  expect(tab.notice).toBeUndefined()
  expect(getFileWatchPaths(targetId)).toEqual([path])
  expect(rpc).toHaveBeenCalledWith(targetId, 'fs.read', { path })
  useFiles.getState().edit(tab.id, 'draft')
  openFile({ targetId, path })
  openFile({ targetId, ...link, line: 9 })
  await vi.waitFor(() => expect(useFiles.getState().tabs).toHaveLength(1))
  expect(useFiles.getState().tabs[0]).toMatchObject({ id: tab.id, line: 9, content: 'draft', dirty: true })
  expect(rpc).toHaveBeenCalledTimes(1)
})

it('主目录读取失败可以重试，关闭标签后忽略迟到的主目录', async () => {
  const rpc = vi.mocked(serverCall).mockClear()
  vi.mocked(call).mockResolvedValueOnce({ path: 'relative' }).mockResolvedValueOnce({ path: '/root' })
  openFile({ targetId: 'ssh', path: '~/.codex/AGENTS.md' })
  await vi.waitFor(() => expect(useFiles.getState().tabs[0]?.status).toBe('error'))
  const id = useFiles.getState().tabs[0]!.id
  useFiles.getState().refresh(id)
  useFiles.getState().close(id)
  await Promise.resolve()
  expect(useFiles.getState().tabs).toEqual([])
  expect(rpc).not.toHaveBeenCalled()
})

it('未暂存与 HEAD 对比使用不同标签，批注和并排视图按相同基线读取', async () => {
  const location = { targetId: 'ssh', cwd: '/repo', path: '/repo/a.ts' }
  const { targetId, ...file } = location
  const rpc = vi.mocked(serverCall)
  for (const mode of ['unstaged', 'worktree'] as const) {
    rpc.mockResolvedValueOnce({ diff: 'patch', truncated: false })
    openDiff({ ...location, mode })
    expect(rpc).toHaveBeenLastCalledWith(targetId, 'git.diff', mode === 'worktree' ? { ...file, fromHead: true } : file)
    rpc.mockResolvedValueOnce({ exists: true, binary: false, content: 'old' })
    const sides = await loadDiffSides({ ...location, mode, diff: 'patch' })
    expect(rpc).toHaveBeenCalledWith(targetId, 'git.show', mode === 'unstaged' ? { ...file, ref: ':0' } : file)
    expect(sides).toMatchObject({ oldLabel: mode === 'unstaged' ? '暂存区' : 'HEAD', original: 'old', modified: 'abc' })
  }
  expect(useFiles.getState().tabs).toHaveLength(2)
})

it('两个视图共用标签和未保存文本，文件视图不会撑开对话停靠栏', async () => {
  const location = { targetId: 'ssh', path: '/repo/README.md' }
  openFile(location)
  await vi.waitFor(() => expect(useFiles.getState().tabs[0]?.status).toBe('ready'))
  const tab = useFiles.getState().tabs[0]!
  expect(tab.view).toBe('preview')
  useFiles.getState().setView(tab.id, 'source')
  useFiles.getState().edit(tab.id, 'draft')
  useFiles.getState().activate(tab.id)
  expect(useFiles.getState().open).toBe(false)
  expect(useFiles.getState().tabs[0]?.view).toBe('source')
  useDock.getState().setView('chat')
  openFile(location)
  const state = useFiles.getState()
  expect(state.open).toBe(true)
  expect(state.tabs).toHaveLength(1)
  expect(state.tabs[0]).toMatchObject({ id: tab.id, view: 'preview', content: 'draft', dirty: true })
})

it('文件视图收起后，快速打开同一文件会显示已有标签和未保存文本', async () => {
  const location = { targetId: 'ssh', path: '/repo/README.md' }
  openFile(location)
  await vi.waitFor(() => expect(useFiles.getState().tabs[0]?.status).toBe('ready'))
  const { id } = useFiles.getState().tabs[0]!
  useFiles.getState().edit(id, 'draft')
  useDock.getState().toggleView('files')
  expect(useDock.getState().view).toBeNull()
  expect(useFiles.getState().open).toBe(false)

  openFile(location)
  expect(useDock.getState().view).toBe('chat')
  expect(useFiles.getState()).toMatchObject({ activeId: id, open: true, tabs: [{ id, content: 'draft', dirty: true }] })
})

it('关闭当前项目全部标签不会一并关闭其他项目未保存的文件', async () => {
  openFile({ targetId: 'ssh', path: '/a/readme.md' })
  openFile({ targetId: 'local', path: '/b/src.ts' })
  await vi.waitFor(() => expect(useFiles.getState().tabs.every((tab) => tab.status === 'ready')).toBe(true))
  const [first, other] = useFiles.getState().tabs
  useFiles.getState().edit(first!.id, 'first')
  useFiles.getState().edit(other!.id, 'other')
  useFiles.getState().requestCloseAll([first!.id])
  expect(useFiles.getState().prompt).toEqual({ kind: 'close', ids: [first!.id] })
  useFiles.getState().confirmClose(false)
  expect(useFiles.getState().tabs.map((tab) => [tab.id, tab.content, tab.dirty])).toEqual([[other!.id, 'other', true]])
})

it('关闭最后一个标签时收起文件面板，重新打开文件时展开', () => {
  useDock.getState().setView('chat')
  const firstFile = { targetId: 'ssh', path: '/repo/first.ts' }
  openFile(firstFile)
  openFile({ targetId: 'ssh', path: '/repo/second.ts' })
  const [first, second] = useFiles.getState().tabs

  useFiles.getState().requestClose(second!.id)
  expect(useFiles.getState()).toMatchObject({ open: true, activeId: first!.id })
  useFiles.getState().requestClose(first!.id)
  expect(useFiles.getState()).toMatchObject({ open: false, activeId: null, tabs: [] })

  openFile(firstFile)
  expect(useFiles.getState().open).toBe(true)
})

it('最后一个标签关闭后，旧的激活或展开操作无法重新撑开文件面板', () => {
  useDock.getState().setView('chat')
  openFile({ targetId: 'ssh', path: '/repo/README.md' })
  const { activeId, requestCloseAll, activate, setOpen } = useFiles.getState()
  expect(activeId).not.toBeNull()

  requestCloseAll()
  activate(activeId!)
  expect(useFiles.getState()).toMatchObject({ open: false, activeId: null })

  setOpen(true)
  expect(useFiles.getState()).toMatchObject({ open: false, tabs: [] })
})

it('有未保存改动时，确认关闭最后一个标签后才收起文件面板', async () => {
  useDock.getState().setView('chat')
  openFile({ targetId: 'ssh', path: '/repo/README.md' })
  await vi.waitFor(() => expect(useFiles.getState().tabs[0]?.status).toBe('ready'))
  const id = useFiles.getState().tabs[0]!.id
  useFiles.getState().edit(id, 'draft')

  useFiles.getState().requestClose(id)
  expect(useFiles.getState()).toMatchObject({ open: true, prompt: { kind: 'close', ids: [id] } })
  useFiles.getState().dismissPrompt()
  expect(useFiles.getState().open).toBe(true)

  useFiles.getState().requestClose(id)
  useFiles.getState().confirmClose(false)
  expect(useFiles.getState()).toMatchObject({ open: false, activeId: null, tabs: [], prompt: null })
})

it('对话链接指向的文件不存在时改开同仓库其他工作区的文件，已有标签则合并', async () => {
  const actual = '/repo-go/agent/view.go'
  const missing = Object.assign(new Error('missing'), { code: 'not_found' })
  vi.mocked(serverCall).mockImplementation((async (_target: string, method: string, params: { path: string }) => {
    if (method === 'git.worktree.locate') return { path: actual, root: '/repo-go' }
    if (params.path !== actual) throw missing
    return { path: actual, content: 'abc', length: 3, size: 3, offset: 0, mtimeMs: 1, encoding: 'utf8', binary: false, truncated: false }
  }) as never)
  const link = { targetId: 'ssh', path: '/repo/agent/view.go', line: 2 }
  openFile({ ...link, searchWorktrees: true })
  await vi.waitFor(() => expect(useFiles.getState().tabs[0]).toMatchObject({
    path: actual, title: 'view.go', status: 'ready', content: 'abc', line: 2, notice: expect.stringContaining(actual),
  }))
  const id = useFiles.getState().tabs[0]!.id
  openFile({ ...link, line: 3, searchWorktrees: true })
  await vi.waitFor(() => expect(useFiles.getState().tabs).toHaveLength(1))
  expect(useFiles.getState()).toMatchObject({ activeId: id, tabs: [{ id, line: 3, status: 'ready' }] })
  // 文件树等入口不查找其他工作区，照常报错。
  openFile(link)
  await vi.waitFor(() => expect(useFiles.getState().tabs[1]).toMatchObject({ path: link.path, status: 'error', errorCode: 'not_found' }))
})

it('已打开的文件被删除时说明显示的是旧内容，读取期间重建则再读一次并恢复', async () => {
  const path = '/repo/notes.txt'
  const file = (content: string) => ({
    path, content, length: content.length, size: content.length, offset: 0,
    mtimeMs: 1, encoding: 'utf8' as const, binary: false, truncated: false,
  })
  const missing = Object.assign(new Error('missing'), { code: 'not_found' })
  const tab = () => useFiles.getState().tabs[0]!
  const rpc = vi.mocked(serverCall).mockResolvedValue(file('old'))
  openFile({ targetId: 'ssh', path })
  await vi.waitFor(() => expect(tab().status).toBe('ready'))

  rpc.mockRejectedValue(missing)
  fileChanged('ssh', { paths: [path] })
  await vi.waitFor(() => expect(tab()).toMatchObject({
    status: 'error', errorCode: 'not_found', content: 'old', error: '文件已被删除或移动，下面是上次读取的内容',
  }))

  let fail!: (error: Error) => void
  rpc.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }) as never)
  fileChanged('ssh', { paths: [path] })
  rpc.mockResolvedValue(file('new'))
  fileChanged('ssh', { paths: [path] })
  fail(missing)
  await vi.waitFor(() => expect(tab()).toMatchObject({ status: 'ready', content: 'new', error: undefined }))
})
